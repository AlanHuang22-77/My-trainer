import app from '../../index.html';
import coachApp from './coach.html';
import { Store, SESSION_MS } from './store.js';
import { loginPage, setupPage, statusPage } from './pages.js';
export { Store };

const COOKIE = '__Host-session';
const MIN_PASSWORD = 20;
const MAX_BODY = 1.9e6;                                  // 資料庫單列上限約 2 MB

const HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'Referrer-Policy': 'same-origin',                      // no-referrer 會讓表單的 Origin 變成 null
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex'
};
const html = (body, status = 200) => new Response(body, { status, headers: { ...HEADERS, 'Content-Type': 'text/html; charset=utf-8' } });
const json = (body, status = 200) => Response.json(body, { status, headers: HEADERS });
const redirect = (to, headers = {}) => new Response(null, { status: 303, headers: { ...HEADERS, Location: to, ...headers } });
const cookie = (value, seconds) => ({ 'Set-Cookie': `${COOKIE}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Lax` });

const sha256 = async text => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
const hex = bytes => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');

function readToken(request) {
  const found = (request.headers.get('Cookie') || '').split(/;\s*/).find(c => c.startsWith(COOKIE + '='));
  const token = found?.slice(COOKIE.length + 1);
  return /^[0-9a-f]{64}$/.test(token) ? token : null;
}

// 邊讀邊計算大小，超過上限就停，不依賴對方宣告的長度
async function readBody(request, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return new Blob(chunks).text();
}

async function login(request, store, password, passwordHash) {
  const body = await readBody(request, 4096);
  if (body === null) return html(loginPage('內容太長'), 413);
  const given = new URLSearchParams(body).get('password') ?? '';
  const correct = crypto.subtle.timingSafeEqual(await sha256(given), await sha256(password));
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  const result = await store.login({
    ip: request.headers.get('CF-Connecting-IP') || 'unknown', correct, tokenHash: hex(await sha256(token)), passwordHash
  });
  if (result === 'locked') return html(loginPage('失敗次數太多，請 15 分鐘後再試'), 429);
  if (result === 'wrong') return html(loginPage('密碼不正確'), 401);
  return redirect('/coach', cookie(token, SESSION_MS / 1000));
}

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

async function rides(request, store, url) {
  const id = url.pathname.slice('/api/rides'.length).replace(/^\//, '');
  if (!id) {
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
    const before = Number(url.searchParams.get('before') ?? Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(before)) return json({ error: 'invalid_before' }, 400);
    return json({ rides: await store.listRides(before, 50) });
  }
  if (!/^[\w-]{1,64}$/.test(id)) return json({ error: 'invalid_id' }, 400);
  if (request.method === 'GET') {
    const ride = await store.getRide(id);
    return ride ? json(ride) : json({ error: 'not_found' }, 404);
  }
  if (request.method === 'DELETE') return await store.deleteRide(id) ? json({ ok: true }) : json({ error: 'not_found' }, 404);
  if (request.method !== 'PUT') return json({ error: 'method_not_allowed' }, 405);

  const body = await readBody(request, MAX_BODY);
  if (body === null) return json({ error: 'too_large' }, 413);
  let ride;
  try { ride = JSON.parse(body); } catch { return json({ error: 'invalid_json' }, 400); }
  if (!isObject(ride) || !Number.isSafeInteger(ride.startedAt) || ride.startedAt <= 0 || !isObject(ride.summary) || !Array.isArray(ride.samples)) {
    return json({ error: 'invalid_ride' }, 400);
  }
  await store.putRide({ id, startedAt: ride.startedAt, summary: ride.summary, samples: ride.samples });
  return json({ ok: true, id });
}

const isDate = v => typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);
const between = (v, min, max) => typeof v === 'number' && v >= min && v <= max;

function readProfile(p) {
  if (!isObject(p) || typeof p.goal !== 'string' || !p.goal.trim() || p.goal.length > 500) return null;
  if (typeof p.note !== 'string' || p.note.length > 500 || !(p.eventDate === null || isDate(p.eventDate))) return null;
  if (!Number.isInteger(p.daysPerWeek) || !between(p.daysPerWeek, 1, 7) || !between(p.hoursPerWeek, 1, 30) || !between(p.longestHours, 0.5, 10)) return null;
  if (!(p.ftp === null || (Number.isInteger(p.ftp) && between(p.ftp, 50, 600)))) return null;
  const { goal, note, eventDate, daysPerWeek, hoursPerWeek, longestHours, ftp } = p;
  return { goal: goal.trim(), note: note.trim(), eventDate, daysPerWeek, hoursPerWeek, longestHours, ftp };
}

async function coach(request, store, url) {
  const today = url.searchParams.get('today');           // 用使用者所在地的日期，不用伺服器的 UTC
  if (!isDate(today) || Math.abs(Date.parse(today) - Date.now()) > 2 * 86400e3) return json({ error: 'invalid_today' }, 400);
  const action = url.pathname.slice('/api/coach'.length);
  if (action === '' && request.method === 'GET') return json(await store.coach(today));
  if (action === '/profile' && request.method === 'PUT') {
    let profile = null;
    try { profile = readProfile(JSON.parse(await readBody(request, 8192))); } catch { /* 下面回 400 */ }
    if (!profile) return json({ error: 'invalid_profile' }, 400);
    await store.saveProfile(profile);
    return json({ ok: true });
  }
  if (['/sync', '/plan'].includes(action) && request.method === 'POST') {
    const result = await store.startJob(action.slice(1), today);
    return result === 'ok' ? json({ ok: true }, 202) : json({ error: result }, 409);
  }
  return json({ error: 'not_found' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url), path = url.pathname, isApi = path.startsWith('/api/');
    const password = env.APP_PASSWORD;
    if (typeof password !== 'string' || password.length < MIN_PASSWORD) {   // 沒設好密碼就全部鎖住
      return isApi ? json({ error: 'not_configured' }, 503) : html(setupPage(), 503);
    }
    // 擋掉其他網站冒用登入狀態送出的請求
    if (!['GET', 'HEAD'].includes(request.method) && request.headers.get('Origin') !== url.origin) return json({ error: 'bad_origin' }, 403);

    const store = env.STORE.getByName('main');
    const passwordHash = hex(await sha256('session:' + password));
    if (path === '/login' && request.method === 'POST') return login(request, store, password, passwordHash);

    const token = readToken(request), tokenHash = token && hex(await sha256(token));
    if (!token || !await store.checkSession(tokenHash, passwordHash)) return isApi ? json({ error: 'unauthorized' }, 401) : html(loginPage(), 401);

    if (path === '/logout' && request.method === 'POST') { await store.logout(tokenHash); return redirect('/', cookie('', 0)); }
    if (path === '/api/rides' || path.startsWith('/api/rides/')) return rides(request, store, url);
    if (path === '/api/coach' || path.startsWith('/api/coach/')) return coach(request, store, url);
    if (path === '/coach' && request.method === 'GET') return html(coachApp);
    if (path === '/' && request.method === 'GET') return html(app);
    if (path === '/status' && request.method === 'GET') return html(statusPage(await store.status()));
    return isApi || request.method !== 'GET' ? json({ error: 'not_found' }, 404) : redirect('/');
  }
};
