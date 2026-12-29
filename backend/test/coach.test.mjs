// 用假的 Garmin 和 Claude 伺服器測試整個流程，不會用到真的金鑰，也不會產生費用
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, analyze, chooseFtp, monday } from '../src/analysis.js';
import { finishPlan } from '../src/coach.js';
import { slimActivity } from '../src/garmin.js';

const root = new URL('..', import.meta.url).pathname, state = mkdtempSync(join(tmpdir(), 'coach-'));
const PASSWORD = 'local-test-password-0123456789', today = new Date().toISOString().slice(0, 10);
const profile = { goal: '完成武嶺', note: '', eventDate: null, daysPerWeek: 4, hoursPerWeek: 8, longestHours: 3, ftp: null };
const raw = (id, date, more = {}) => ({
  activityId: id, activityName: '秘密路線', startLatitude: 25.01, ownerFullName: '某人', startTimeLocal: date + ' 08:00:00', startTimeGMT: date + ' 00:00:00',
  activityType: { typeKey: 'road_biking', parentTypeId: 2 }, movingDuration: 3600, distance: 30000, avgPower: 180, normPower: 200, trainingStressScore: 64,
  maxFtp: 250, maxAvgPower_300: 300, maxAvgPower_1200: 260, powerTimeInZone_1: 600, powerTimeInZone_2: 1800, powerTimeInZone_3: 600, powerTimeInZone_4: 300, powerTimeInZone_5: 300, ...more
});

// ---- 計算 ----
const empty = { sleep: [], hrv: [], resting: [], vo2: [], weight: [] };
test('精簡後不保留名稱、位置和姓名', () => {
  const a = slimActivity(raw(1, '2026-12-20'));
  assert.doesNotMatch(JSON.stringify(a), /秘密|25\.01|某人/);
  assert.equal(a.ride, true); assert.equal(a.best[1200], 260); assert.equal(a.tss, 64);
  assert.equal(slimActivity(raw(2, '2026-12-20', { activityType: { typeKey: 'running', parentTypeId: 17 } })).ride, false);
});
test('FTP 依序採用手動、Garmin、20 分鐘最佳的 95%', () => {
  const rides = [slimActivity(raw(1, '2026-12-20'))], noFtp = [slimActivity(raw(1, '2026-12-20', { maxFtp: 0, maxAvgPower_1200: 300 }))];
  assert.equal(chooseFtp(rides, '2026-12-29', 240).watts, 240);
  assert.equal(chooseFtp(rides, '2026-12-29', null).watts, 250);
  assert.equal(chooseFtp(noFtp, '2026-12-29', null).watts, 285);
  assert.equal(chooseFtp([], '2026-12-29', null).watts, null);
  assert.match(chooseFtp(noFtp, '2026-12-29', 200).warning, /太低/);
});
test('每週合計、強度分布和負荷', () => {
  const a = analyze({ activities: ['2026-12-21', '2026-12-23', '2026-12-28'].map((d, i) => slimActivity(raw(i, d))), health: empty, today: '2026-12-29' });
  assert.deepEqual(a.weeks.slice(-2).map(w => [w.start, w.rides, w.hours, w.tss]), [['2026-12-21', 2, 2, 128], ['2026-12-28', 1, 1, 64]]);
  assert.deepEqual([a.intensity.easy, a.intensity.moderate, a.intensity.hard], [67, 25, 8]);
  const steady = analyze({ activities: Array.from({ length: 365 }, (_, i) => slimActivity(raw(i, addDays('2026-12-29', -i)))), health: empty, today: '2026-12-29' });
  assert.equal(steady.load.fitness, 64); assert.equal(steady.load.form, 0);   // 每天 64 TSS，體能會收斂到 64
  assert.doesNotThrow(() => analyze({ activities: [], health: empty, today }));
});
const step = (minutes, low, high = low) => ({ name: '騎', minutes, low, high });
const makePlan = (start, sessions = 3) => ({
  direction: '先建立有氧基礎', priorities: [{ title: '耐力', evidence: '每週 2 小時', action: '增加長騎' }], phases: [{ name: '基礎', weeks: 4, focus: '有氧' }],
  weeks: [0, 1, 2, 3].map(w => ({ week: w + 1, focus: '有氧', sessions: Array.from({ length: sessions }, (_, i) => ({
    date: addDays(start, w * 7 + i * 2), title: '<img src=x onerror=alert(1)>', purpose: '測試', blocks: [{ repeat: 1, steps: [step(10, 50)] }, { repeat: 4, steps: [step(8, 95, 105), step(4, 50)] }]
  })) })), adjustments: ['睡不好就改輕鬆騎'], unknowns: ['沒有測試過 FTP']
});
test('程式計算瓦數和 TSS，並抓出違反限制的課表', () => {
  const opt = { startDate: '2027-01-04', profile, ftp: 250 }, good = finishPlan(makePlan('2027-01-04'), opt), s = good.weeks[0].sessions[0];
  assert.deepEqual(good.issues, []);
  assert.deepEqual(s.blocks[1].steps[0].watts, [238, 263]); assert.equal(s.minutes, 58); assert.equal(s.tss, 64);
  assert.ok(finishPlan(makePlan('2027-01-04'), { ...opt, profile: { ...profile, daysPerWeek: 2, hoursPerWeek: 1, longestHours: 0.5 } }).issues.length >= 3);
  assert.match(finishPlan(makePlan('2027-02-01'), opt).issues.join(), /不在該週/);
});
test('週一的計算', () => { assert.equal(monday('2026-12-29'), '2026-12-28'); assert.equal(monday('2027-01-03'), '2026-12-28'); assert.equal(monday('2026-12-28'), '2026-12-28'); });

// ---- 整體流程 ----
let server, base, cookie, garminDown = false, badStop = false;
const seen = { garmin: [], claude: [] };
const mock = createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const url = new URL(req.url, 'http://x'), send = (v, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(v)); };
  if (url.pathname === '/v1/messages') {
    const input = JSON.parse(body); seen.claude.push({ headers: req.headers, input });
    const text = JSON.stringify(makePlan(JSON.parse(input.messages[0].content).startDate));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: input.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 3000, output_tokens: 1 } } });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    for (let i = 0; i < text.length; i += 50) event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: text.slice(i, i + 50) } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: badStop ? 'refusal' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 5000 } });
    event('message_stop', {}); return res.end();
  }
  seen.garmin.push(req.method + ' ' + req.url);
  if (garminDown) return send({}, 401);
  if (url.pathname.endsWith('/personal-api-key/token')) return req.headers.authorization === 'ApiKey garmin-test-key' ? send({ access_token: 'token-12345678' }) : send({}, 401);
  if (req.headers.authorization !== 'Bearer token-12345678') return send({}, 401);
  if (url.pathname.endsWith('/search/activities')) {
    const start = Number(url.searchParams.get('start'));
    return send(Array.from({ length: start ? 1 : 99 }, (_, i) => raw(start + i + 1, addDays(today, -(start + i)))));
  }
  if (url.pathname.includes('/hrv/')) { res.writeHead(204); return res.end(); }
  if (url.pathname.includes('/sleep/')) return send({}, 500);
  if (url.pathname.includes('/dailysummaries')) return send({ data: [{ calendarDate: today, heartRate: { restingValue: 48 } }] });
  if (url.pathname.includes('/maxmet/')) return send([{ cycling: { calendarDate: today, vo2MaxValue: 52 } }, { generic: {} }]);
  if (url.pathname.includes('/weight/')) return send({ dailyWeightSummaries: [{ summaryDate: today, latestWeight: { weight: 70000 } }] });
  send({}, 404);
});
const listen = s => new Promise(done => s.listen(0, '127.0.0.1', () => done(s.address().port)));
const freePort = async () => { const s = createServer(), port = await listen(s); await new Promise(r => s.close(r)); return port; };
const call = (path, init = {}) => fetch(`${base}${path}${path.startsWith('/api') ? '?today=' + today : ''}`, { redirect: 'manual', ...init, headers: { Origin: base, ...(cookie && { Cookie: cookie }) } });
const post = path => call(path, { method: 'POST' }), put = body => call('/api/coach/profile', { method: 'PUT', body: JSON.stringify(body) });
const coach = async () => (await call('/api/coach')).json();
async function finished() {
  for (let i = 0; i < 100; i++) { const d = await coach(); if (['done', 'failed'].includes(d.job.state)) return d; await new Promise(r => setTimeout(r, 100)); }
  throw new Error('作業沒有結束');
}

before(async () => {
  const mockUrl = 'http://127.0.0.1:' + await listen(mock), envFile = join(state, 'env'), port = await freePort();
  writeFileSync(envFile, `APP_PASSWORD=${PASSWORD}\nGARMIN_API_KEY=garmin-test-key\nANTHROPIC_API_KEY=claude-test-key\nGARMIN_BASE_URL=${mockUrl}\nANTHROPIC_BASE_URL=${mockUrl}\n`);
  server = spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'dev', '--port', port, '--ip', '127.0.0.1', '--inspector-port', await freePort(), '--persist-to', state, '--env-file', envFile],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } });
  let output = '';
  await new Promise((ready, fail) => {
    const timer = setTimeout(() => fail(new Error(output)), 60000), read = d => { output += d; if (/Ready on/.test(output)) { clearTimeout(timer); ready(); } };
    server.stdout.on('data', read); server.stderr.on('data', read);
  });
  base = 'http://127.0.0.1:' + port;
  assert.equal((await call('/coach')).status, 401); assert.equal((await call('/api/coach')).status, 401);
  const r = await call('/login', { method: 'POST', body: new URLSearchParams({ password: PASSWORD }) });
  assert.equal(r.headers.get('location'), '/coach');
  cookie = r.headers.get('set-cookie').split(';')[0];
});
after(async () => { const gone = new Promise(r => server.once('exit', r)); server.kill('SIGTERM'); await gone; mock.closeAllConnections(); mock.close(); rmSync(state, { recursive: true, force: true }); });

test('先檢查順序和輸入', async () => {
  assert.equal((await (await post('/api/coach/plan')).json()).error, 'no_profile');
  for (const bad of [{}, { ...profile, daysPerWeek: 9 }, { ...profile, goal: ' ' }, { ...profile, eventDate: '2027-02-30' }, { ...profile, ftp: '250' }]) assert.equal((await put(bad)).status, 400);
  assert.equal((await put(profile)).status, 200);
  assert.equal((await (await post('/api/coach/plan')).json()).error, 'no_data');
});
test('同步 Garmin：分頁、缺一項健康資料仍可完成、金鑰不外流', async () => {
  assert.equal((await post('/api/coach/sync')).status, 202);
  const d = await finished();
  assert.equal(d.job.state, 'done', d.job.error);
  assert.equal(d.analysis.counts.rides, 100); assert.equal(d.analysis.weight.kg, 70); assert.equal(d.analysis.recovery.restingHr.week, 48); assert.equal(d.analysis.recovery.vo2max.value, 52);
  assert.equal(d.warnings.length, 1); assert.match(d.warnings[0], /睡眠/);
  assert.ok(seen.garmin.some(u => u.includes('start=99')));
  assert.ok(seen.garmin.slice(1).every(u => u.startsWith('GET ')));
  assert.doesNotMatch(JSON.stringify(d), /garmin-test-key|claude-test-key|token-12345678|秘密路線/);
});
test('產生菜單：送出的資料、設定和計算結果', async () => {
  assert.equal((await post('/api/coach/plan')).status, 202);
  const d = await finished(), [{ headers, input }] = seen.claude;
  assert.equal(d.job.state, 'done', d.job.error);
  assert.equal(headers.authorization, 'Bearer claude-test-key'); assert.equal(input.model, 'claude-opus-5-6'); assert.equal(input.fallbacks, 'default');
  assert.equal(input.output_config.format.type, 'json_schema');
  assert.doesNotMatch(input.messages[0].content, /秘密路線|某人|25\.01/);
  assert.deepEqual(d.plan.issues, []); assert.equal(d.plan.weeks.length, 4); assert.equal(d.plan.ftp, 250); assert.equal(d.plan.usd, 0.112);
});
test('失敗時保留舊資料並說明原因；每天最多 5 次', async () => {
  garminDown = true; await post('/api/coach/sync');
  let d = await finished();
  assert.equal(d.job.state, 'failed'); assert.match(d.job.error, /金鑰/); assert.equal(d.analysis.counts.rides, 100);
  badStop = true;
  for (let i = 0; i < 4; i++) { assert.equal((await post('/api/coach/plan')).status, 202); d = await finished(); }
  assert.equal(d.job.state, 'failed'); assert.match(d.job.error, /refusal/); assert.equal(d.plan.weeks.length, 4);
  assert.equal((await (await post('/api/coach/plan')).json()).error, 'daily_limit');
});

if (process.env.SCREENSHOT) test('畫面', async () => {
  const { createRequire } = await import('node:module'), { execSync } = await import('node:child_process');
  const { chromium } = createRequire(execSync('npm root -g').toString().trim() + '/')('playwright');
  const browser = await chromium.launch(), page = await browser.newPage({ viewport: { width: 820, height: 1180 } }), errors = [];
  page.on('pageerror', e => errors.push(e.message)); page.on('dialog', d => { errors.push('dialog'); d.dismiss(); });
  await page.setExtraHTTPHeaders({ Cookie: cookie });
  await page.goto(base + '/coach'); await page.waitForSelector('#plan details'); await page.locator('#plan summary').first().click();
  await page.screenshot({ path: process.env.SCREENSHOT, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await browser.close(); assert.deepEqual(errors, []);
});
