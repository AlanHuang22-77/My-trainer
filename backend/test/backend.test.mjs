// 執行：npm test（會在本機啟動一個暫時的後端，不會碰到正式資料）
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

const root = new URL('..', import.meta.url).pathname, state = mkdtempSync(join(tmpdir(), 'trainer-'));
const PASSWORD = 'local-test-password-0123456789';
let server, base;

const freePort = () => new Promise(done => {
  const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); });
});
async function start(password) {
  const envFile = join(state, 'env'), port = await freePort();
  writeFileSync(envFile, `APP_PASSWORD=${password}\n`);
  server = spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'dev', '--port', port, '--ip', '127.0.0.1', '--inspector-port', await freePort(), '--persist-to', state, '--env-file', envFile],
    { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } });
  let output = '';
  await new Promise((ready, fail) => {
    const timer = setTimeout(() => fail(new Error('後端沒有啟動\n' + output)), 60000);
    const read = d => { output += d; if (/Ready on/.test(output)) { clearTimeout(timer); ready(); } };
    server.stdout.on('data', read); server.stderr.on('data', read);
    server.on('exit', () => { clearTimeout(timer); fail(new Error(output)); });
  });
  base = `http://127.0.0.1:${port}`;
}
async function stop() {
  if (server.exitCode !== null) return;
  const gone = new Promise(r => server.once('exit', r)); server.kill('SIGTERM'); await gone;
}
const call = (path, { cookie, origin = base, ip = '203.0.113.1', headers, ...init } = {}) => fetch(base + path, {
  redirect: 'manual', ...init,
  headers: { 'CF-Connecting-IP': ip, ...(origin && { Origin: origin }), ...(cookie && { Cookie: cookie }), ...headers }
});
const login = (password, opt = {}) => call('/login', { method: 'POST', body: new URLSearchParams({ password }), ...opt });
const session = async () => (await login(PASSWORD)).headers.get('set-cookie').split(';')[0];
const put = (id, body, opt) => call('/api/rides/' + id, { method: 'PUT', body: typeof body === 'string' ? body : JSON.stringify(body), ...opt });
const ride = { startedAt: 1798427600000, summary: { avgPower: 180 }, samples: [[0, 175, 88], [1, 185, 90]] };

before(() => start(PASSWORD));
after(async () => { await stop(); rmSync(state, { recursive: true, force: true }); });

test('沒登入時，頁面、狀態和資料都看不到', async () => {
  for (const p of ['/', '/index.html', '/status']) {
    const r = await call(p), body = await r.text();
    assert.equal(r.status, 401); assert.match(body, /action="\/login"/); assert.doesNotMatch(body, /id="protocol"/);
  }
  assert.equal((await call('/api/rides')).status, 401);
  assert.equal((await put('a', ride)).status, 401);
  assert.equal((await call('/api/rides', { cookie: '__Host-session=' + 'a'.repeat(64) })).status, 401);
});

test('登入後拿到的頁面和 repo 的 index.html 相同', async () => {
  const r = await login(PASSWORD);
  assert.equal(r.status, 303);
  assert.match(r.headers.get('set-cookie'), /^__Host-session=[0-9a-f]{64}; Path=\/; Max-Age=7776000; HttpOnly; Secure; SameSite=Lax$/);
  const page = await call('/', { cookie: r.headers.get('set-cookie').split(';')[0] });
  assert.equal(page.status, 200); assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(await page.text(), readFileSync(join(root, '../index.html'), 'utf8'));
});

test('騎乘紀錄可以新增、覆寫、列出、讀取、刪除', async () => {
  const cookie = await session();
  assert.equal((await put('r1', ride, { cookie })).status, 200);
  assert.equal((await put('r1', { ...ride, summary: { avgPower: 200 } }, { cookie })).status, 200);
  assert.equal((await put('r2', { ...ride, startedAt: ride.startedAt + 1000 }, { cookie })).status, 200);
  const list = async (q = '') => (await (await call('/api/rides' + q, { cookie })).json()).rides;
  assert.deepEqual((await list()).map(r => r.id), ['r2', 'r1']);
  assert.deepEqual((await list('?before=' + (ride.startedAt + 1000))).map(r => r.id), ['r1']);
  assert.deepEqual(await (await call('/api/rides/r1', { cookie })).json(), { id: 'r1', ...ride, summary: { avgPower: 200 } });
  assert.match(await (await call('/status', { cookie })).text(), /2 筆/);
  assert.equal((await call('/api/rides/r2', { method: 'DELETE', cookie })).status, 200);
  assert.equal((await call('/api/rides/r2', { cookie })).status, 404);
});

test('4 小時、每秒一筆的紀錄存得下', async () => {
  const cookie = await session(), samples = Array.from({ length: 14400 }, (_, i) => [i, 200 + i % 50, 90, 145, 35.2, 1.5]);
  assert.equal((await put('long', { ...ride, samples }, { cookie })).status, 200);
  assert.equal((await (await call('/api/rides/long', { cookie })).json()).samples.length, 14400);
});

test('拒絕格式錯誤和過大的紀錄', async () => {
  const cookie = await session();
  for (const bad of ['{', 'null', { ...ride, startedAt: 'x' }, { ...ride, summary: [] }, { ...ride, samples: {} }]) assert.equal((await put('bad', bad, { cookie })).status, 400);
  assert.equal((await put('a.b', ride, { cookie })).status, 400);
  assert.equal((await put('big', 'x'.repeat(1.95e6), { cookie })).status, 413);
});

test('其他網站不能冒用登入狀態', async () => {
  const cookie = await session();
  assert.equal((await put('x', ride, { cookie, origin: 'https://evil.example' })).status, 403);
  assert.equal((await put('x', ride, { cookie, origin: null })).status, 403);
  assert.equal((await login(PASSWORD, { origin: 'https://evil.example' })).status, 403);
});

test('登出後，原本的登入失效', async () => {
  const cookie = await session();
  assert.equal((await call('/logout', { method: 'POST', cookie })).status, 303);
  assert.equal((await call('/api/rides', { cookie })).status, 401);
});

test('同一個來源猜錯 10 次就鎖定，不影響其他來源', async () => {
  const ip = '198.51.100.9';
  for (let i = 0; i < 10; i++) assert.equal((await login('wrong', { ip })).status, 401);
  assert.equal((await login(PASSWORD, { ip })).status, 429);
  assert.equal((await login(PASSWORD)).status, 303);
});

test('重啟後紀錄還在；換密碼後舊登入失效；密碼太短就全部鎖住', async () => {
  const cookie = await session();
  await stop(); await start(PASSWORD);
  assert.equal((await call('/api/rides/r1', { cookie })).status, 200);
  await stop(); await start(PASSWORD + '-new');
  assert.equal((await call('/api/rides', { cookie })).status, 401);
  await stop(); await start('short');
  assert.equal((await call('/')).status, 503);
  assert.equal((await login('short')).status, 503);
  assert.equal((await call('/api/rides', { cookie })).status, 503);
});
