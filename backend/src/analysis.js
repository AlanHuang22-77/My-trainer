// 純計算，不呼叫外部服務。所有數字都能從 Garmin 資料重算。
const DAY = 86400e3, r1 = x => Math.round(x * 10) / 10;
const ms = date => Date.parse(date + 'T00:00:00Z');
export const addDays = (date, n) => new Date(ms(date) + n * DAY).toISOString().slice(0, 10);
export const monday = date => addDays(date, -((new Date(ms(date)).getUTCDay() + 6) % 7));
const avg = list => list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;
const byDate = (a, b) => a.date < b.date ? 1 : -1;

export function chooseFtp(rides, today, manual) {
  const recent = rides.filter(r => r.date > addDays(today, -90) && r.date <= today);
  const garmin = recent.filter(r => r.ftp).sort((a, b) => b.start - a.start)[0];
  const best = recent.filter(r => r.best[1200]).sort((a, b) => b.best[1200] - a.best[1200])[0];
  const options = {
    manual: manual || null,
    garmin: garmin ? { watts: Math.round(garmin.ftp), date: garmin.date } : null,
    best20: best ? { watts: Math.round(best.best[1200] * 0.95), date: best.date, best: best.best[1200] } : null   // 常用慣例：20 分鐘最佳 × 95%
  };
  const pick = options.manual ? { watts: options.manual, source: '你輸入的 FTP' }
    : options.garmin ? { watts: options.garmin.watts, source: `Garmin ${options.garmin.date} 活動的 FTP` }
    : options.best20 ? { watts: options.best20.watts, source: `90 天內 20 分鐘最佳功率 ${options.best20.best} W 的 95%` }
    : { watts: null, source: '沒有功率資料，無法估算' };
  const gap = pick.watts && options.best20 ? options.best20.watts / pick.watts - 1 : 0;
  return { ...pick, options, warning: gap > 0.05 ? '近 90 天的 20 分鐘功率顯示 FTP 可能設得太低，建議重新測試。' : null };
}

export function analyze({ activities, health, today, ftp: manual }) {
  const past = activities.filter(a => a.date <= today), rides = past.filter(a => a.ride);
  const ftp = chooseFtp(rides, today, manual);
  const tss = r => r.tss ?? (ftp.watts && r.np ? r.seconds / 3600 * (r.np / ftp.watts) ** 2 * 100 : null);

  // 體能 42 天、疲勞 7 天的指數加權平均（訓練負荷管理圖的慣用參數）
  const daily = {};
  for (const r of rides) daily[r.date] = (daily[r.date] ?? 0) + (tss(r) ?? 0);
  let fitness = 0, fatigue = 0;
  const first = rides.reduce((d, r) => r.date < d ? r.date : d, today);
  for (let d = first; d <= today; d = addDays(d, 1)) {
    fitness += ((daily[d] ?? 0) - fitness) / 42;
    fatigue += ((daily[d] ?? 0) - fatigue) / 7;
  }

  const thisWeek = monday(today);
  const weeks = Array.from({ length: 12 }, (_, i) => {
    const start = addDays(thisWeek, (i - 11) * 7), end = addDays(start, 7);
    const inWeek = a => a.date >= start && a.date < end, list = rides.filter(inWeek);
    return {
      start, rides: list.length, hours: r1(list.reduce((s, r) => s + r.seconds, 0) / 3600), tss: Math.round(list.reduce((s, r) => s + (tss(r) ?? 0), 0)),
      longest: r1(Math.max(0, ...list.map(r => r.seconds)) / 3600), otherSports: past.filter(a => !a.ride && inWeek(a)).length
    };
  });

  const recent = rides.filter(r => r.date > addDays(today, -56));
  const usePower = recent.filter(r => r.powerZones).length >= recent.length / 2;
  const zoneRides = recent.filter(r => usePower ? r.powerZones : r.hrZones);
  const sum = (from, to) => zoneRides.reduce((s, r) => s + (usePower ? r.powerZones : r.hrZones).slice(from, to).reduce((a, b) => a + b, 0), 0);
  const parts = usePower ? [sum(0, 2), sum(2, 4), sum(4, 7)] : [sum(0, 2), sum(2, 3), sum(3, 5)], total = parts.reduce((a, b) => a + b, 0);
  const intensity = total ? { basis: usePower ? '功率區間' : '心率區間', rides: zoneRides.length, easy: Math.round(parts[0] / total * 100), moderate: Math.round(parts[1] / total * 100), hard: Math.round(parts[2] / total * 100) } : null;

  const weight = [...health.weight].sort(byDate)[0] ?? null;
  const curve = [5, 60, 300, 1200, 3600].map(seconds => {
    const top = days => rides.filter(r => r.date > addDays(today, -days) && r.best[seconds]).sort((a, b) => b.best[seconds] - a.best[seconds])[0];
    const near = top(90), year = top(365);
    return year ? {
      seconds, recent: near?.best[seconds] ?? null, recentDate: near?.date ?? null, year: year.best[seconds], yearDate: year.date,
      wkg: near && weight ? r1(near.best[seconds] / weight.kg) : null, ofFtp: near && ftp.watts ? Math.round(near.best[seconds] / ftp.watts * 100) : null
    } : null;
  }).filter(Boolean);

  const compare = (list, field) => {
    const have = list.filter(x => x[field]), last = avg(have.filter(x => x.date > addDays(today, -7)).map(x => x[field])), all = avg(have.map(x => x[field]));
    return all ? { week: last && r1(last), month: r1(all) } : null;
  };
  return {
    today, ftp, weight, weeks, intensity, curve,
    load: { fitness: Math.round(fitness), fatigue: Math.round(fatigue), form: Math.round(fitness - fatigue) + 0 },
    counts: { rides: rides.length, withPower: rides.filter(r => r.power).length, withoutLoad: rides.filter(r => tss(r) === null).length, first: rides.length ? first : null },
    recovery: {
      sleepHours: compare(health.sleep, 'hours'), hrv: compare(health.hrv, 'night'), restingHr: compare(health.resting, 'bpm'),
      hrvStatus: [...health.hrv].sort(byDate)[0]?.status ?? null, vo2max: [...health.vo2].sort(byDate)[0] ?? null
    }
  };
}
