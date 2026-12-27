// Статистика компьютера за несколько дней для дашборда: время по дням и категориям,
// карта «день недели × час», топ программ за период и сравнение с предыдущим периодом.
// Каждый день считается тем же computeReport, что и дневной отчёт, поэтому числа совпадают.

import { CATEGORIES } from './categories.js';
import { computeReport, SNAPSHOT_MINUTES } from './report.js';
import { toUtc, fromUtc, dayBounds, localToMs, clip, totalMinutes } from './time.js';

export const STATS_PERIODS = [7, 14, 30];

const pad = (n) => String(n).padStart(2, '0');

/** День «ГГГГ-ММ-ДД» со сдвигом на delta дней. */
export function shiftDay(day, delta) {
  const d = new Date(day + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

/** День недели местного дня: 0 — понедельник … 6 — воскресенье. */
const weekday = (day) => (new Date(day + 'T12:00:00Z').getUTCDay() + 6) % 7;

/** Добавляет минуты отрезка [a, b) в часовые ячейки дня (hourStarts — 25 границ часов в мс). */
function addToHours(cells, hourStarts, [a, b], minutes) {
  if (b <= a || minutes <= 0) return;
  const len = b - a;
  for (let h = 0; h < 24; h++) {
    const [x, y] = clip([a, b], [hourStarts[h], hourStarts[h + 1]]);
    if (y > x) cells[h] += (minutes * (y - x)) / len;
  }
}

function summarize(days) {
  const used = days.filter((d) => d.minutes > 0);
  const total = used.reduce((s, d) => s + d.minutes, 0);
  return {
    total_minutes: Math.round(total),
    days_used: used.length,
    avg_minutes: used.length ? Math.round(total / used.length) : 0,
    violation_days: days.filter((d) => d.violations > 0).length,
  };
}

/**
 * Считает статистику по уже загруженным данным.
 * days — дни периода по возрастанию; prevDays — столько же дней перед ним (для сравнения).
 */
export function computeStats({ device, days, prevDays = [], tz, sessions, apps, rules, snapshotTimes, alerts }) {
  const appsById = new Map(apps.map((a) => [a.id, a]));
  const category = (id) => appsById.get(id)?.category || 'other';
  const parsed = sessions.map((s) => ({ s, iv: [fromUtc(s.started_at), fromUtc(s.last_seen_at)] }));
  const times = snapshotTimes.map(fromUtc);

  const dayRow = (day) => {
    const b = dayBounds(day, tz);
    const daySessions = parsed.filter(({ iv }) => iv[1] >= b.start && iv[0] < b.end).map(({ s }) => s);
    const dayTimes = snapshotTimes.filter((_, i) => times[i] >= b.start && times[i] < b.end);
    const r = computeReport({ device, day, tz, sessions: daySessions, apps, rules, snapshotTimes: dayTimes });
    // без данных об активном окне главное число — сколько были открыты программы (объединение отрезков)
    const minutes = r.has_activity ? r.active_minutes : r.apps.length ? Math.round(unionMinutes(daySessions, b, category)) : 0;
    const dayAlerts = alerts.filter((a) => a.day === day);
    return {
      report: r,
      bounds: b,
      sessions: daySessions,
      row: {
        day,
        weekday: weekday(day),
        minutes,
        has_activity: r.has_activity,
        online_minutes: r.online?.minutes ?? 0,
        online_from: r.online?.from ?? null,
        online_to: r.online?.to ?? null,
        categories: Object.fromEntries(r.categories.map((c) => [c.category, c.minutes])),
        violations: dayAlerts.filter((a) => a.kind === 'limit' || a.kind === 'time').length,
        health_alerts: dayAlerts.filter((a) => a.kind !== 'limit' && a.kind !== 'time').length,
        top_app: r.apps.find((a) => a.minutes >= 1)?.product ?? null,
      },
    };
  };

  const current = days.map(dayRow);
  const prev = prevDays.map(dayRow);

  // карта «день недели × час»: средние минуты за час; активное время делится по отрезку сессии пропорционально
  const heat = Array.from({ length: 7 }, () => Array(24).fill(0));
  const weekdayCount = Array(7).fill(0);
  for (const { row, bounds, sessions: daySessions, report } of current) {
    weekdayCount[row.weekday]++;
    const hourStarts = Array.from({ length: 25 }, (_, h) => (h < 24 ? localToMs(row.day, `${pad(h)}:00`, tz) : bounds.end));
    const cells = heat[row.weekday];
    if (report.has_activity) {
      for (const s of daySessions) {
        if (!(s.active_seconds > 0) || category(s.app_id) === 'system') continue;
        const full = [fromUtc(s.started_at), fromUtc(s.last_seen_at)];
        // равномерно по всей сессии: так сессия через полночь делится так же, как в отчёте
        if (full[1] <= full[0]) continue;
        const inDay = clip(full, [bounds.start, bounds.end]);
        const share = (inDay[1] - inDay[0]) / (full[1] - full[0]);
        addToHours(cells, hourStarts, inDay, (s.active_seconds / 60) * share);
      }
    } else {
      // без помощника — когда компьютер был включён: каждый снимок покрывает 5 минут до себя
      for (const t of times) {
        if (t < bounds.start || t >= bounds.end) continue;
        addToHours(cells, hourStarts, clip([t - SNAPSHOT_MINUTES * 60000, t], [bounds.start, bounds.end]), SNAPSHOT_MINUTES);
      }
    }
  }
  const heatmap = heat.map((row, wd) => row.map((m) => (weekdayCount[wd] ? Math.min(60, Math.round(m / weekdayCount[wd])) : 0)));

  // программы за период: сумма дневных минут, по дням — для мини-графика
  const appTotals = new Map();
  current.forEach(({ report }, i) => {
    for (const a of report.apps) {
      if (a.minutes < 1) continue;
      let t = appTotals.get(a.id);
      if (!t) appTotals.set(a.id, (t = { id: a.id, product: a.product, category: a.category, minutes: 0, days: 0, daily: Array(days.length).fill(0) }));
      t.minutes += a.minutes;
      t.days++;
      t.daily[i] = a.minutes;
    }
  });
  const topApps = [...appTotals.values()].sort((a, b) => b.minutes - a.minutes).slice(0, 12);

  const catTotals = {};
  for (const { row } of current) for (const [c, m] of Object.entries(row.categories)) catTotals[c] = (catTotals[c] ?? 0) + m;
  const categories = Object.entries(catTotals)
    .map(([c, minutes]) => ({ category: c, label: CATEGORIES[c] || c, minutes }))
    .filter((c) => c.minutes > 0)
    .sort((a, b) => b.minutes - a.minutes);

  const rows = current.map((d) => d.row);
  const peak = rows.reduce((best, d) => (d.minutes > (best?.minutes ?? 0) ? d : best), null);
  const deviceLimit = rules.find((r) => !r.app_id && !r.category && r.limit_minutes != null)?.limit_minutes ?? null;

  return {
    device: { id: device.id, name: device.name, kind: device.kind ?? 'computer' },
    from: days[0],
    to: days[days.length - 1],
    days: rows,
    summary: { ...summarize(rows), peak_day: peak ? { day: peak.day, minutes: peak.minutes } : null },
    previous: prevDays.length ? summarize(prev.map((d) => d.row)) : null,
    categories,
    top_apps: topApps,
    heatmap,
    device_limit_minutes: deviceLimit,
  };
}

/** Минуты, когда была открыта хотя бы одна несистемная программа (объединение отрезков в пределах дня). */
const unionMinutes = (daySessions, b, category) =>
  totalMinutes(daySessions.filter((s) => category(s.app_id) !== 'system').map((s) => clip([fromUtc(s.started_at), fromUtc(s.last_seen_at)], [b.start, b.end])));

/** Загружает данные за период и предыдущий период такой же длины и считает статистику. */
export async function buildStats(store, device, to, periodDays, tz) {
  const days = Array.from({ length: periodDays }, (_, i) => shiftDay(to, i - periodDays + 1));
  const prevDays = Array.from({ length: periodDays }, (_, i) => shiftDay(days[0], i - periodDays));
  const from = toUtc(dayBounds(prevDays[0], tz).start);
  const end = toUtc(dayBounds(to, tz).end);
  const [sessions, apps, rules, snapshotTimes, alerts] = await Promise.all([
    store.listSessions(device.id, from, end),
    store.listApps(),
    store.listRules(device.id),
    store.listSnapshotTimes(device.id, from, end),
    store.listAlerts(device.id),
  ]);
  const inRange = new Set([...prevDays, ...days]);
  return computeStats({ device, days, prevDays, tz, sessions, apps, rules, snapshotTimes, alerts: alerts.filter((a) => inRange.has(a.day)) });
}
