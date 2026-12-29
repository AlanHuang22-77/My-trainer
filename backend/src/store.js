import { DurableObject } from 'cloudflare:workers';
import { analyze, addDays, monday } from './analysis.js';
import { askCoach } from './coach.js';
import { pullGarmin } from './garmin.js';

export const SESSION_MS = 90 * 24 * 3600e3;
const WINDOW_MS = 15 * 60e3, MAX_FAILS = 10, JOB_MS = 15 * 60e3, PLANS_PER_DAY = 5;

// 唯一的資料庫：登入狀態、登入失敗次數、騎乘紀錄。只有 Worker 能呼叫。
export class Store extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, password_hash TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS login_fails (ip TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS rides (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, summary TEXT NOT NULL, samples TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS rides_started ON rides (started_at);
      CREATE TABLE IF NOT EXISTS activities (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  // 失敗太多次時，密碼正確也拒絕，否則鎖定擋不住猜密碼
  login({ ip, correct, tokenHash, passwordHash }) {
    const now = Date.now();
    this.sql.exec('DELETE FROM login_fails WHERE reset_at <= ?', now);
    this.sql.exec('DELETE FROM sessions WHERE expires_at <= ?', now);
    const [row] = this.sql.exec('SELECT count FROM login_fails WHERE ip = ?', ip).toArray();
    if (row && row.count >= MAX_FAILS) return 'locked';
    if (!correct) {
      this.sql.exec('INSERT INTO login_fails VALUES (?, 1, ?) ON CONFLICT (ip) DO UPDATE SET count = count + 1', ip, now + WINDOW_MS);
      return 'wrong';
    }
    this.sql.exec('DELETE FROM login_fails WHERE ip = ?', ip);
    this.sql.exec('INSERT INTO sessions VALUES (?, ?, ?)', tokenHash, passwordHash, now + SESSION_MS);
    return 'ok';
  }

  // 比對 password_hash，所以更換密碼後，舊的登入全部失效
  checkSession(tokenHash, passwordHash) {
    return this.sql.exec('SELECT 1 FROM sessions WHERE token_hash = ? AND password_hash = ? AND expires_at > ?',
      tokenHash, passwordHash, Date.now()).toArray().length === 1;
  }

  logout(tokenHash) { this.sql.exec('DELETE FROM sessions WHERE token_hash = ?', tokenHash); }

  status() {
    return { rides: this.sql.exec('SELECT COUNT(*) AS n FROM rides').one().n, databaseBytes: this.sql.databaseSize };
  }

  putRide({ id, startedAt, summary, samples }) {
    this.sql.exec(`INSERT INTO rides VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET
      started_at = excluded.started_at, summary = excluded.summary, samples = excluded.samples, updated_at = excluded.updated_at`,
      id, startedAt, JSON.stringify(summary), JSON.stringify(samples), Date.now());
  }

  listRides(before, limit) {
    return this.sql.exec('SELECT id, started_at, summary FROM rides WHERE started_at < ? ORDER BY started_at DESC LIMIT ?', before, limit)
      .toArray().map(r => ({ id: r.id, startedAt: r.started_at, summary: JSON.parse(r.summary) }));
  }

  getRide(id) {
    const [r] = this.sql.exec('SELECT * FROM rides WHERE id = ?', id).toArray();
    return r ? { id: r.id, startedAt: r.started_at, summary: JSON.parse(r.summary), samples: JSON.parse(r.samples) } : null;
  }

  deleteRide(id) { return this.sql.exec('DELETE FROM rides WHERE id = ? RETURNING id', id).toArray().length === 1; }

  // ---- AI 教練 ----
  read(key) {
    const [row] = this.sql.exec('SELECT value FROM kv WHERE key = ?', key).toArray();
    return row ? JSON.parse(row.value) : null;
  }

  write(key, value) {
    this.sql.exec('INSERT INTO kv VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
  }

  analysis(today) {
    const synced = this.read('health');
    if (!synced) return null;
    const activities = this.sql.exec('SELECT data FROM activities').toArray().map(r => JSON.parse(r.data));
    return analyze({ activities, health: synced.health, today, ftp: this.read('profile')?.ftp });
  }

  job() {
    const job = this.read('job');
    return job && ['queued', 'running'].includes(job.state) && Date.now() - job.at > JOB_MS ? { ...job, state: 'failed', error: '作業中斷了，請再試一次。' } : job;
  }

  coach(today) {
    const synced = this.read('health');
    return {
      configured: { garmin: !!this.env.GARMIN_API_KEY, ai: !!this.env.ANTHROPIC_API_KEY },
      job: this.job(), syncedAt: synced?.at ?? null, warnings: synced?.warnings ?? [],
      profile: this.read('profile'), analysis: this.analysis(today), plan: this.read('plan')
    };
  }

  saveProfile(profile) { this.write('profile', profile); }

  // 同步和 AI 都可能要幾分鐘，所以交給 alarm 在背景跑；iPad 關掉頁面也不會中斷
  async startJob(kind, today) {
    if (['queued', 'running'].includes(this.job()?.state)) return 'busy';
    if (!this.env[kind === 'sync' ? 'GARMIN_API_KEY' : 'ANTHROPIC_API_KEY']) return 'no_key';
    if (kind === 'plan') {
      if (!this.read('profile')) return 'no_profile';
      if (!this.read('health')) return 'no_data';
      const day = new Date().toISOString().slice(0, 10), used = this.read('usage');
      const count = used?.day === day ? used.count : 0;
      if (count >= PLANS_PER_DAY) return 'daily_limit';
      this.write('usage', { day, count: count + 1 });
    }
    this.write('job', { kind, today, state: 'queued', at: Date.now() });
    await this.ctx.storage.setAlarm(Date.now());
    return 'ok';
  }

  async alarm() {
    const job = this.read('job');
    if (job?.state !== 'queued') {                       // 系統重跑中斷的作業時不再執行，避免 AI 重複計費
      if (job?.state === 'running') this.write('job', { ...job, state: 'failed', error: '作業中斷了，請再試一次。' });
      return;
    }
    this.write('job', { ...job, state: 'running' });
    try {
      await (job.kind === 'sync' ? this.sync() : this.makePlan(job.today));
      this.write('job', { ...job, state: 'done', finishedAt: Date.now() });
    } catch (e) {
      const error = e?.name === 'TimeoutError' ? '連線逾時，請再試一次。' : e?.message || '未知錯誤';
      this.write('job', { ...job, state: 'failed', error });
    }
  }

  async sync() {
    const { activities, health, warnings } = await pullGarmin({ base: this.env.GARMIN_BASE_URL, key: this.env.GARMIN_API_KEY.trim() });
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM activities');
      for (const a of activities) this.sql.exec('INSERT INTO activities VALUES (?, ?)', a.id, JSON.stringify(a));
      this.write('health', { at: Date.now(), health, warnings });
    });
  }

  async makePlan(today) {
    const startDate = monday(addDays(today, 6));         // 今天是週一就從今天開始，否則從下週一
    const plan = await askCoach({
      apiKey: this.env.ANTHROPIC_API_KEY.trim(), baseURL: this.env.ANTHROPIC_BASE_URL,
      analysis: this.analysis(today), profile: this.read('profile'), startDate
    });
    this.write('plan', { ...plan, createdAt: Date.now() });
  }
}
