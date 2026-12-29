// Garmin Connect 個人 API（唯讀）。文件：https://developer.garmin.com/gc-developer-program/personal/swagger-docs/
const PAGE = 99, MAX_PAGES = 15;                         // 免費方案每次執行最多 50 個對外請求
const CURVE = [1, 5, 10, 30, 60, 120, 300, 600, 1200, 1800, 3600, 7200, 18000];
const DAY = 86400e3;
const iso = ms => new Date(ms).toISOString().slice(0, 10);
const num = v => typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;

function explain(status) {
  if (status === 401 || status === 403) return 'Garmin 拒絕了金鑰。可能已過期、被刪除，或貼上時少了字元，請重新建立並更新 GARMIN_API_KEY。';
  if (status === 429) return 'Garmin 暫時限制請求次數，請過一陣子再同步。';
  return `Garmin 回傳錯誤（HTTP ${status}），請稍後再試。`;
}

async function getToken(base, key) {
  const r = await fetch(base + '/personalapitoken-service/personal-api/personal-api-key/token',
    { method: 'POST', headers: { Authorization: 'ApiKey ' + key }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(explain(r.status));
  // 官方文件沒有寫明回應格式，所以接受常見的幾種
  const text = (await r.text()).trim();
  let body = text;
  try { body = JSON.parse(text); } catch { /* 純文字的 token */ }
  const token = typeof body === 'string' ? body : body?.access_token ?? body?.accessToken ?? body?.token;
  if (typeof token !== 'string' || !/^[\w.~+/=-]{8,}$/.test(token)) {
    const shape = body && typeof body === 'object' ? '欄位：' + Object.keys(body).join('、') : '不是 JSON';
    throw new Error(`看不懂 Garmin 的 token 回應（${shape}）。`);
  }
  return token;
}

// 只留訓練分析需要的欄位；名稱、GPS 位置和個人資料都不存
export function slimActivity(a) {
  const start = Date.parse(String(a.startTimeGMT).replace(' ', 'T') + 'Z');
  if (!Number.isFinite(start) || a.activityId == null) return null;
  const type = a.activityType?.typeKey ?? 'unknown';
  const zones = (key, n) => {
    const z = Array.from({ length: n }, (_, i) => num(a[`${key}_${i + 1}`]) ?? 0);
    return z.some(Boolean) ? z : null;
  };
  const best = {};
  for (const s of CURVE) if (num(a['maxAvgPower_' + s])) best[s] = Math.round(a['maxAvgPower_' + s]);
  if (!best[1200] && num(a.max20MinPower)) best[1200] = Math.round(a.max20MinPower);
  return {
    id: String(a.activityId), start, date: String(a.startTimeLocal ?? a.startTimeGMT).slice(0, 10), type,
    ride: a.activityType?.parentTypeId === 2 || /cycling|biking|_ride|bmx|cyclocross/.test(type),
    race: a.eventType?.typeKey === 'race',
    seconds: num(a.movingDuration) ?? num(a.duration) ?? 0, km: (num(a.distance) ?? 0) / 1000, climb: num(a.elevationGain),
    power: num(a.avgPower), np: num(a.normPower), tss: num(a.trainingStressScore), ftp: num(a.maxFtp),
    load: num(a.activityTrainingLoad), hr: num(a.averageHR), maxHr: num(a.maxHR), cadence: num(a.averageBikingCadenceInRevPerMinute),
    best: a.excludeFromPowerCurveReports === true ? {} : best, powerZones: zones('powerTimeInZone', 7), hrZones: zones('hrTimeInZone', 5)
  };
}

export async function pullGarmin({ base = 'https://personal.connectapi.garmin.com', key, now = Date.now() }) {
  const token = await getToken(base, key);
  const get = async path => {
    const r = await fetch(base + path, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
    if (r.status === 204) return null;
    if (!r.ok) throw new Error(explain(r.status));
    return r.json();
  };

  const activities = new Map(), since = iso(now - 365 * DAY);
  let complete = false;
  for (let page = 0; page < MAX_PAGES && !complete; page++) {
    const list = await get(`/activitylist-service/activities/search/activities?start=${page * PAGE}&limit=${PAGE}&startDate=${since}`) ?? [];
    if (!Array.isArray(list)) throw new Error('Garmin 的活動清單格式和文件不同。');
    for (const a of list.map(slimActivity)) if (a) activities.set(a.id, a);
    complete = list.length < PAGE;
  }

  const warnings = complete ? [] : [`一年內的活動超過 ${PAGE * MAX_PAGES} 筆，較早的沒有讀取。`];
  // 健康資料缺一項不影響其他分析，記下來就好
  const optional = async (name, path, pick) => {
    try { return pick(await get(path)) ?? []; } catch (e) { warnings.push(`${name}讀取失敗：${e.message}`); return []; }
  };
  const end = iso(now + DAY), from = d => iso(now - d * DAY);
  const health = {
    sleep: await optional('睡眠', `/sleep-service/sleep/dailySleepSummariesByDate?startDate=${from(27)}&endDate=${iso(now)}`,
      l => l?.map(s => ({ date: s.calendarDate, hours: num(s.sleepTimeSeconds) && s.sleepTimeSeconds / 3600, score: num(s.sleepScores?.overall?.value) }))),
    hrv: await optional('HRV', `/hrv-service/hrv/daily/${from(27)}/${iso(now)}`,
      d => d?.hrvSummaries?.map(h => ({ date: h.calendarDate, night: num(h.lastNightAvg), week: num(h.weeklyAvg), status: h.status }))),
    resting: await optional('安靜心率', `/usersummary-service/v2/dailysummaries?startDate=${from(27)}&endDate=${iso(now)}`,
      d => d?.data?.map(s => ({ date: s.calendarDate, bpm: num(s.heartRate?.restingValue) }))),
    vo2: await optional('最大攝氧量', `/metrics-service/metrics/maxmet/daily/${from(90)}/${end}`,
      l => l?.filter(m => m.cycling).map(m => ({ date: m.cycling.calendarDate, value: num(m.cycling.vo2MaxPreciseValue) ?? num(m.cycling.vo2MaxValue) }))),
    weight: await optional('體重', `/weight-service/weight/range/${from(90)}/${end}`,
      d => d?.dailyWeightSummaries?.map(w => ({ date: w.summaryDate, value: num(w.latestWeight?.weight) }))
        .filter(w => w.value).map(w => ({ date: w.date, kg: w.value > 1000 ? w.value / 1000 : w.value })))   // 文件沒寫單位，大於 1000 視為公克
  };
  return { activities: [...activities.values()], health, warnings };
}
