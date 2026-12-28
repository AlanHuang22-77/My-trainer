import { DurableObject } from 'cloudflare:workers';

export const SESSION_MS = 90 * 24 * 3600e3;
const WINDOW_MS = 15 * 60e3, MAX_FAILS = 10;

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
}
