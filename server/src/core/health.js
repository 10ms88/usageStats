// Здоровье агента: почему компьютер молчит и не останавливали ли программу учёта.
//
// Агент 0.4.0+ в каждом снимке сообщает время загрузки Windows (boot_at), сколько секунд
// компьютер провёл во сне с загрузки (suspended_seconds) и когда запущена служба
// (agent_started_at), а при остановке шлёт «до свидания» с причиной (POST /api/v1/goodbye).
// По этим данным пропуск в снимках делится на нормальный (выключение, сон, обновление)
// и подозрительный (служба остановлена или процесс завершён, а компьютер работал).

import { toUtc, fromUtc, localDay, localHHMM } from './time.js';

/** Сколько можно молчать без тревоги: два интервала агента и запас. */
export const SILENCE_MS = 15 * 60000;
/** Айфон молчит ночью и в школе, поэтому тревога только после суток без событий. */
export const PHONE_SILENCE_MS = 24 * 3600000;
export const BYE_REASONS = ['shutdown', 'sleep', 'stop', 'uninstall', 'update'];
/** Причины прощания, о которых родителю нужно знать сразу. */
const BYE_ALERTS = {
  stop: 'Службу Usage Stats остановили вручную',
  uninstall: 'Программу Usage Stats удалили с компьютера',
};

export function readHealth(device) {
  if (!device.health) return {};
  try {
    return JSON.parse(device.health) || {};
  } catch {
    return {};
  }
}
export const writeHealth = (device, h) => ({ ...device, health: JSON.stringify(h) });

/**
 * Объясняет пропуск между прошлым и текущим снимком. null — пропуска нет или он нормальный,
 * иначе { kind: 'stopped' | 'silent', message }.
 */
export function classifyGap({ prev, prevMs, snap, collectedMs, tz }) {
  if (prevMs == null || collectedMs - prevMs <= SILENCE_MS) return null;
  const cur = snap.health;
  if (!cur?.boot_at) return null; // старый агент: причину не узнать
  const bootMs = Date.parse(cur.boot_at);
  // компьютер загрузился во время пропуска: его выключали (или пропало питание)
  if (bootMs > prevMs - 60000) return null;
  // прощание с причиной в пропуске: выключение, сон и обновление — норма, остановка уже записана
  const byeMs = prev.bye_at ? fromUtc(prev.bye_at) : null;
  if (byeMs != null && byeMs >= prevMs - 60000 && byeMs <= collectedMs) return null;
  // та же загрузка Windows: вычитаем время сна
  const sameBoot = prev.boot_at && Math.abs(Date.parse(prev.boot_at) - bootMs) < 120000;
  const slept = sameBoot && prev.suspended_seconds != null ? (cur.suspended_seconds - prev.suspended_seconds) * 1000 : 0;
  if (collectedMs - prevMs - slept <= SILENCE_MS) return null;
  const span = `с ${localHHMM(prevMs, tz)} до ${localHHMM(collectedMs, tz)}`;
  const restarted = cur.agent_started_at && Date.parse(cur.agent_started_at) > prevMs;
  return restarted
    ? { kind: 'stopped', message: `Программа учёта не работала ${span}, хотя компьютер был включён` }
    : { kind: 'silent', message: `Нет данных ${span}, хотя компьютер был включён` };
}

/** Тревога о пропуске; rule_id — время начала пропуска, чтобы за день их могло быть несколько. */
export function gapAlert(deviceId, gap, prevMs, collectedMs, tz) {
  return { device_id: deviceId, rule_id: prevMs, day: localDay(collectedMs, tz), kind: gap.kind, created_at: toUtc(collectedMs), message: gap.message };
}

/** Прощание агента: запоминаем причину, об остановке и удалении сразу пишем тревогу. */
export async function recordGoodbye(store, device, reason, now, tz) {
  if (!BYE_REASONS.includes(reason)) return null;
  const h = readHealth(device);
  await store.upsertDevice(writeHealth(device, { ...h, bye_at: toUtc(now), bye_reason: reason }));
  if (!BYE_ALERTS[reason]) return null;
  const alert = { device_id: device.id, rule_id: now, day: localDay(now, tz), kind: reason, created_at: toUtc(now), message: BYE_ALERTS[reason] };
  await store.insertAlert(alert);
  return alert;
}

/**
 * Состояние компьютера для страницы родителя:
 *   online — на связи; off — выключен; sleep — спит; updating — обновляется;
 *   stopped — службу остановили; removed — программу удалили; silent — молчит без объяснений.
 *   Айфон: online — события приходят, quiet — давно не было событий, но это нормально, phone_silent — молчит больше суток.
 * alarm — стоит обратить внимание.
 */
export function deviceStatus(device, now) {
  if (!device.last_seen_at) return { state: 'new', alarm: false };
  const lastMs = fromUtc(device.last_seen_at);
  if (now - lastMs < SILENCE_MS) return { state: 'online', alarm: false };
  if (device.kind === 'phone') {
    const silent = now - lastMs >= PHONE_SILENCE_MS;
    return { state: silent ? 'phone_silent' : 'quiet', since: device.last_seen_at, alarm: silent };
  }
  const h = readHealth(device);
  const since = device.last_snapshot_at ?? device.last_seen_at;
  const byeMs = h.bye_at ? fromUtc(h.bye_at) : null;
  if (byeMs != null && byeMs >= fromUtc(since) - 60000) {
    const state = { shutdown: 'off', sleep: 'sleep', stop: 'stopped', uninstall: 'removed', update: 'updating' }[h.bye_reason] ?? 'silent';
    // обновление дольше получаса — что-то пошло не так
    const stuck = state === 'updating' && now - byeMs > 30 * 60000;
    return { state: stuck ? 'silent' : state, since: h.bye_at, alarm: stuck || state === 'stopped' || state === 'removed' };
  }
  return { state: 'silent', since: device.last_seen_at, alarm: true };
}
