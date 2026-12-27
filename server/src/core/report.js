// Отчёт за местный день: время работы компьютера, программы, правила и текст отчёта.
// Этот же текст отправляет бот MAX (daily.js).

import { CATEGORIES } from './categories.js';
import { browsingReport } from './browsing.js';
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

export function ruleTarget(rule, appsById, device) {
  if (rule.app_id) return appName(appsById.get(rule.app_id), rule.app_id);
  if (rule.category) return CATEGORIES[rule.category] || rule.category;
  return device?.kind === 'phone' ? 'Айфон' : 'Компьютер';
}

/**
 * Считает отчёт по уже загруженным данным (без обращений к базе).
 * sessions — сессии устройства, пересекающие день; snapshotTimes — время снимков за день.
 */
export function computeReport({ device, day, tz, sessions, apps, rules, snapshotTimes, pageTimes = [] }) {
  const bounds = dayBounds(day, tz);
  const dayRange = [bounds.start, bounds.end];
  const appsById = new Map(apps.map((a) => [a.id, a]));

  // интервалы работы каждой программы в пределах дня и активное время (окно на переднем плане)
  const byApp = new Map();
  const activeByApp = new Map();
  const titleByApp = new Map();
  let hasActivity = false;
  for (const s of [...sessions].sort((a, b) => a.last_seen_at.localeCompare(b.last_seen_at))) {
    const full = [fromUtc(s.started_at), fromUtc(s.last_seen_at)];
    const iv = clip(full, dayRange);
    if (iv[1] <= iv[0]) continue;
    if (!byApp.has(s.app_id)) byApp.set(s.app_id, []);
    byApp.get(s.app_id).push(iv);
    if (s.active_seconds > 0) {
      hasActivity = true;
      // сессия через полночь: активное время делим пропорционально
      const share = (iv[1] - iv[0]) / (full[1] - full[0]);
      activeByApp.set(s.app_id, (activeByApp.get(s.app_id) ?? 0) + (s.active_seconds * share) / 60);
    }
    if (s.last_title) titleByApp.set(s.app_id, s.last_title);
  }
  // помощник присылает активное окно в этот день (даже если минут ещё нет — первый снимок после запуска)
  if (device.activity_at && fromUtc(device.activity_at) >= bounds.start && fromUtc(device.activity_at) < bounds.end) hasActivity = true;
  const category = (id) => appsById.get(id)?.category || 'other';
  const visibleIds = [...byApp.keys()].filter((id) => category(id) !== 'system');

  const idsFor = (rule) => (rule.app_id ? [rule.app_id] : rule.category ? visibleIds.filter((id) => category(id) === rule.category) : visibleIds);
  // активное время разных программ не пересекается (активно одно окно), поэтому его можно складывать
  const intervalsFor = (rule) => mergeIntervals(idsFor(rule).flatMap((id) => byApp.get(id) || []));
  const activeFor = (rule) => idsFor(rule).reduce((sum, id) => sum + (activeByApp.get(id) ?? 0), 0);

  const ruleStatus = rules.map((rule) => {
    const ivs = intervalsFor(rule);
    // если помощник присылает активное окно — лимит считается по реальному использованию
    const used = hasActivity ? activeFor(rule) : totalMinutes(ivs);
    const over = rule.limit_minutes != null && used > rule.limit_minutes;
    let outside = 0;
    if (rule.allowed_from && rule.allowed_to) {
      const forbidden = outsideWindow(day, rule, tz, bounds);
      outside = totalMinutes(ivs.flatMap((iv) => forbidden.map((f) => clip(iv, f))));
    }
    return {
      rule_id: rule.id,
      target: ruleTarget(rule, appsById, device),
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
      const open = Math.round(totalMinutes(byApp.get(id)));
      const active = hasActivity ? Math.round(activeByApp.get(id) ?? 0) : null;
      const minutes = active ?? open; // главное число: активное время, если оно известно
      const limit = appLimit.get(id) ?? null;
      return {
        id, product: appName(appsById.get(id), id), category: category(id), minutes, open_minutes: open, active_minutes: active,
        title: titleByApp.get(id) ?? null, limit_minutes: limit, over: limit != null && minutes > limit,
      };
    })
    .filter((r) => r.open_minutes > 0 || r.minutes > 0)
    .sort((a, b) => b.minutes - a.minutes || b.open_minutes - a.open_minutes);

  const catIds = new Map();
  for (const id of visibleIds) {
    const c = category(id);
    if (!catIds.has(c)) catIds.set(c, []);
    catIds.get(c).push(id);
  }
  const categories = [...catIds]
    .map(([c, ids]) => ({
      category: c,
      label: CATEGORIES[c] || c,
      minutes: Math.round(hasActivity ? ids.reduce((sum, id) => sum + (activeByApp.get(id) ?? 0), 0) : totalMinutes(ids.flatMap((id) => byApp.get(id)))),
    }))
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

  const activeTotal = hasActivity ? Math.round(visibleIds.reduce((sum, id) => sum + (activeByApp.get(id) ?? 0), 0)) : null;
  const report = {
    device: { id: device.id, name: device.name, kind: device.kind ?? 'computer' }, day, online, has_activity: hasActivity, active_minutes: activeTotal,
    apps: appRows, categories, new_apps: newApps, rules: ruleStatus,
    browsing: browsingReport(pageTimes, (id) => appName(appsById.get(id), id), (utc) => localHHMM(fromUtc(utc), tz)),
  };
  report.text = reportText(report);
  return report;
}

/** Текст отчёта (для страницы и для бота MAX). */
export function reportText(r) {
  const lines = [`${r.device.name}, ${formatDay(r.day)}`];
  const phone = r.device.kind === 'phone';
  if (phone) {
    lines.push(r.has_activity ? `Время в приложениях: примерно ${formatMinutes(r.active_minutes)}` : 'Данных с айфона не было. Если им пользовались, проверьте автоматизации в «Быстрых командах»');
  } else lines.push(r.online ? `Включён: ${r.online.from}–${r.online.to} (${formatMinutes(r.online.minutes)})` : 'Компьютер не включался');
  if (!phone && r.has_activity) lines.push(`Активно за компьютером: ${formatMinutes(r.active_minutes)}`);
  // с данными об активном окне — только программы, которыми пользовались
  const top = r.has_activity ? r.apps.filter((a) => a.minutes >= 1) : r.apps;
  if (top.length) {
    lines.push('', phone ? 'Топ приложений:' : 'Топ программ:');
    for (const a of top.slice(0, 7)) {
      const limit = a.limit_minutes != null ? ` (лимит ${formatMinutes(a.limit_minutes)}${a.over ? ', превышен' : ''})` : '';
      lines.push(`• ${a.product} — ${formatMinutes(a.minutes)}${limit}`);
    }
  }
  if (r.new_apps.length) {
    lines.push('', `${phone ? 'Новые приложения' : 'Новые программы'}: ${r.new_apps.map((a) => `${a.product} (впервые в ${a.first_seen})`).join(', ')}`);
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
  const [sessions, apps, rules, snapshotTimes, pageTimes] = await Promise.all([
    store.listSessions(device.id, toUtc(start), toUtc(end)),
    store.listApps(),
    store.listRules(device.id),
    store.listSnapshotTimes(device.id, toUtc(start), toUtc(end)),
    store.listPageTimes(device.id, day),
  ]);
  return computeReport({ device, day, tz, sessions, apps, rules, snapshotTimes, pageTimes });
}
