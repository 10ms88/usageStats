// Отчёт за местный день: время работы компьютера, программы, правила и текст отчёта.
// Текст готовится так, чтобы позже его можно было без переделки отправить ботом MAX.

import { CATEGORIES } from './categories.js';
import {
  toUtc, fromUtc, dayBounds, localToMs, localHHMM, formatMinutes, formatDay, mergeIntervals, clip, totalMinutes,
} from './time.js';

export const SNAPSHOT_MINUTES = 5;

const appName = (app, id) => app?.product || id;

/** Интервалы вне разрешённого окна [from, to) местного дня (окно может переходить через полночь). */
function outsideWindow(day, rule, tz, bounds) {
  const { start, end } = bounds;
  const a = localToMs(day, rule.allowed_from, tz);
  const b = localToMs(day, rule.allowed_to, tz);
  if (rule.allowed_from === rule.allowed_to) return [];
  // обычное окно: запрещено до a и после b; через полночь (22:00–07:00): запрещено с b до a
  return a < b ? [[start, a], [b, end]] : [[b, a]];
}

export function ruleTarget(rule, appsById) {
  if (rule.app_id) return appName(appsById.get(rule.app_id), rule.app_id);
  if (rule.category) return CATEGORIES[rule.category] || rule.category;
  return 'Компьютер';
}

/**
 * Считает отчёт по уже загруженным данным (без обращений к базе).
 * sessions — сессии устройства, пересекающие день; snapshotTimes — время снимков за день.
 */
export function computeReport({ device, day, tz, sessions, apps, rules, snapshotTimes }) {
  const bounds = dayBounds(day, tz);
  const dayRange = [bounds.start, bounds.end];
  const appsById = new Map(apps.map((a) => [a.id, a]));

  // интервалы работы каждой программы в пределах дня
  const byApp = new Map();
  for (const s of sessions) {
    const iv = clip([fromUtc(s.started_at), fromUtc(s.last_seen_at)], dayRange);
    if (iv[1] <= iv[0]) continue;
    if (!byApp.has(s.app_id)) byApp.set(s.app_id, []);
    byApp.get(s.app_id).push(iv);
  }
  const category = (id) => appsById.get(id)?.category || 'other';
  const visibleIds = [...byApp.keys()].filter((id) => category(id) !== 'system');

  const intervalsFor = (rule) => {
    const ids = rule.app_id ? [rule.app_id] : rule.category ? visibleIds.filter((id) => category(id) === rule.category) : visibleIds;
    return mergeIntervals(ids.flatMap((id) => byApp.get(id) || []));
  };

  const ruleStatus = rules.map((rule) => {
    const ivs = intervalsFor(rule);
    const used = totalMinutes(ivs);
    const over = rule.limit_minutes != null && used > rule.limit_minutes;
    let outside = 0;
    if (rule.allowed_from && rule.allowed_to) {
      const forbidden = outsideWindow(day, rule, tz, bounds);
      outside = totalMinutes(ivs.flatMap((iv) => forbidden.map((f) => clip(iv, f))));
    }
    return {
      rule_id: rule.id,
      target: ruleTarget(rule, appsById),
      used_minutes: Math.round(used),
      limit_minutes: rule.limit_minutes,
      allowed_from: rule.allowed_from,
      allowed_to: rule.allowed_to,
      over,
      outside_minutes: Math.round(outside),
    };
  });

  const appLimit = new Map(rules.filter((r) => r.app_id && r.limit_minutes != null).map((r) => [r.app_id, r.limit_minutes]));
  const appRows = visibleIds
    .map((id) => {
      const minutes = Math.round(totalMinutes(byApp.get(id)));
      const limit = appLimit.get(id) ?? null;
      return { id, product: appName(appsById.get(id), id), category: category(id), minutes, limit_minutes: limit, over: limit != null && minutes > limit };
    })
    .filter((r) => r.minutes > 0)
    .sort((a, b) => b.minutes - a.minutes);

  const catMinutes = new Map();
  for (const id of visibleIds) {
    const c = category(id);
    if (!catMinutes.has(c)) catMinutes.set(c, []);
    catMinutes.get(c).push(...byApp.get(id));
  }
  const categories = [...catMinutes]
    .map(([c, ivs]) => ({ category: c, label: CATEGORIES[c] || c, minutes: Math.round(totalMinutes(ivs)) }))
    .filter((c) => c.minutes > 0)
    .sort((a, b) => b.minutes - a.minutes);

  // время работы компьютера: каждый снимок покрывает предыдущие 5 минут
  const times = snapshotTimes.map(fromUtc).sort((a, b) => a - b);
  const online = times.length
    ? {
        from: localHHMM(Math.max(times[0] - SNAPSHOT_MINUTES * 60000, bounds.start), tz),
        to: localHHMM(times[times.length - 1], tz),
        minutes: Math.round(totalMinutes(times.map((t) => clip([t - SNAPSHOT_MINUTES * 60000, t], dayRange)))),
      }
    : null;

  const newApps = apps
    .filter((a) => a.category !== 'system' && byApp.has(a.id) && fromUtc(a.first_seen_at) >= bounds.start && fromUtc(a.first_seen_at) < bounds.end)
    .map((a) => ({ id: a.id, product: appName(a, a.id), first_seen: localHHMM(fromUtc(a.first_seen_at), tz) }));

  const report = { device: { id: device.id, name: device.name }, day, online, apps: appRows, categories, new_apps: newApps, rules: ruleStatus };
  report.text = reportText(report);
  return report;
}

/** Текст отчёта (для страницы сейчас и для бота MAX потом). */
export function reportText(r) {
  const lines = [`${r.device.name}, ${formatDay(r.day)}`];
  lines.push(r.online ? `Включён: ${r.online.from}–${r.online.to} (${formatMinutes(r.online.minutes)})` : 'Компьютер не включался');
  if (r.apps.length) {
    lines.push('', 'Топ программ:');
    for (const a of r.apps.slice(0, 7)) {
      const limit = a.limit_minutes != null ? ` (лимит ${formatMinutes(a.limit_minutes)}${a.over ? ', превышен' : ''})` : '';
      lines.push(`• ${a.product} — ${formatMinutes(a.minutes)}${limit}`);
    }
  }
  if (r.new_apps.length) {
    lines.push('', `Новые программы: ${r.new_apps.map((a) => `${a.product} (впервые в ${a.first_seen})`).join(', ')}`);
  }
  const broken = r.rules.filter((s) => (s.over && !r.apps.some((a) => a.over && a.product === s.target)) || s.outside_minutes > 0);
  if (broken.length) {
    lines.push('', 'Нарушения:');
    for (const s of broken) lines.push(`• ${alertMessage(s)}`);
  }
  return lines.join('\n');
}

/**
 * Текст нарушения. Без kind — полный (для отчёта), с kind — для записи тревоги в момент,
 * когда нарушение впервые замечено (поэтому у «time» нет минут: они ещё растут).
 */
export function alertMessage(s, kind) {
  const parts = [];
  if ((kind ?? 'limit') === 'limit' && s.over) parts.push(`${s.target}: ${formatMinutes(s.used_minutes)} при лимите ${formatMinutes(s.limit_minutes)}`);
  if ((kind ?? 'time') === 'time' && s.outside_minutes > 0) {
    const window = `вне разрешённого времени (${s.allowed_from}–${s.allowed_to})`;
    parts.push(kind ? `${s.target}: запуск ${window}` : `${s.target} ${window}: ${formatMinutes(s.outside_minutes)}`);
  }
  return parts.join('; ');
}

/** Загружает данные из хранилища и строит отчёт. */
export async function buildReport(store, device, day, tz) {
  const { start, end } = dayBounds(day, tz);
  const [sessions, apps, rules, snapshotTimes] = await Promise.all([
    store.listSessions(device.id, toUtc(start), toUtc(end)),
    store.listApps(),
    store.listRules(device.id),
    store.listSnapshotTimes(device.id, toUtc(start), toUtc(end)),
  ]);
  return computeReport({ device, day, tz, sessions, apps, rules, snapshotTimes });
}
