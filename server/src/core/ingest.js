// Приём снимка от агента: проверка формата, дедупликация по seq, обновление
// справочника программ и сессий, запись тревог по правилам.

import { HttpError } from './http.js';
import { defaultCategory } from './categories.js';
import { buildReport, alertMessage } from './report.js';
import { toUtc, fromUtc, localDay } from './time.js';
import { pageTimes, mergePageTimes } from './browsing.js';
import { classifyGap, gapAlert, readHealth, writeHealth } from './health.js';

export const PROTOCOL = 1;
/** Программа считается закрытой, если её нет в двух снимках подряд (10 минут + запас). */
export const SESSION_GAP_MS = 11 * 60000;
/** Первый снимок устройства покрывает один интервал агента. */
const FIRST_SNAPSHOT_MS = 5 * 60000;
const MAX_AGE_MS = 8 * 24 * 3600000; // буфер агента хранит снимки до 7 дней
const MAX_FUTURE_MS = 10 * 60000;

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const str = (v, max) => typeof v === 'string' && v.length <= max;
const optStr = (v, max) => v === undefined || v === null || str(v, max);
const int = (v) => Number.isSafeInteger(v) && v >= 0;
const time = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(v) && !isNaN(Date.parse(v));

/** Проверяет и нормализует тело снимка (docs/protocol.md). */
export function parseSnapshot(body, deviceId, nowMs) {
  const bad = (msg) => {
    throw new HttpError(400, `Некорректный снимок: ${msg}`);
  };
  if (!isObj(body)) bad('ожидается объект');
  if (body.protocol !== PROTOCOL) bad(`поддерживается protocol ${PROTOCOL}`);
  if (body.device_id !== deviceId) bad('device_id не совпадает с токеном');
  if (!str(body.agent_version, 32)) bad('agent_version');
  if (!int(body.seq) || body.seq === 0) bad('seq');
  if (!time(body.collected_at)) bad('collected_at');
  const collected = Date.parse(body.collected_at);
  if (collected > nowMs + MAX_FUTURE_MS) bad('collected_at в будущем — проверьте часы компьютера');
  if (collected < nowMs - MAX_AGE_MS) bad('снимок старше 8 дней');
  if (!Array.isArray(body.sessions) || body.sessions.length > 64) bad('sessions');
  if (!Array.isArray(body.processes) || body.processes.length > 5000) bad('processes');

  const sessions = body.sessions.map((s) => {
    if (!isObj(s) || !int(s.session_id) || !optStr(s.user, 256) || !optStr(s.state, 32)) bad('sessions[]');
    return { session_id: s.session_id, user: s.user || null, state: s.state || null, locked: s.locked === true };
  });
  const processes = body.processes.map((p) => {
    if (!isObj(p) || !int(p.pid) || !str(p.name, 260) || !p.name || !int(p.session_id)) bad('processes[]');
    if (!optStr(p.path, 1024) || !optStr(p.product, 256) || !optStr(p.window_title, 512)) bad('processes[]');
    if (p.started_at != null && !time(p.started_at)) bad('processes[].started_at');
    if (p.foreground_seconds != null && (!int(p.foreground_seconds) || p.foreground_seconds > 3600)) bad('processes[].foreground_seconds');
    if (p.titles != null && (!Array.isArray(p.titles) || p.titles.length > 50)) bad('processes[].titles');
    const out = { pid: p.pid, name: p.name, path: p.path || null, session_id: p.session_id, started_at: p.started_at || null, product: p.product?.trim() || null };
    if (p.foreground === true) out.foreground = true;
    if (p.foreground_seconds > 0) out.foreground_seconds = p.foreground_seconds;
    if (p.window_title) out.window_title = p.window_title;
    if (p.titles?.length) {
      out.titles = p.titles.map((t) => {
        if (!isObj(t) || !str(t.title, 512) || !int(t.seconds) || t.seconds > 3600) bad('processes[].titles[]');
        return { title: t.title, seconds: t.seconds };
      });
    }
    return out;
  });
  // здоровье агента (0.4.0+): загрузка Windows, время во сне, запуск службы
  let health = null;
  if (body.boot_at != null) {
    const suspended = body.suspended_seconds ?? 0;
    if (!time(body.boot_at) || !time(body.agent_started_at) || !int(suspended)) bad('boot_at / agent_started_at / suspended_seconds');
    health = { boot_at: body.boot_at, agent_started_at: body.agent_started_at, suspended_seconds: suspended };
  }
  const out = { protocol: PROTOCOL, device_id: deviceId, agent_version: body.agent_version, collected_at: body.collected_at, collectedMs: collected, seq: body.seq, sessions, processes };
  if (health) Object.assign(out, health);
  return out;
}

/** Группирует процессы по программе (имя exe в нижнем регистре). */
export function groupApps(snap) {
  const users = new Map(snap.sessions.map((s) => [s.session_id, s.user]));
  const apps = new Map();
  for (const p of snap.processes) {
    const id = p.name.toLowerCase();
    const started = p.started_at ? Date.parse(p.started_at) : null;
    let a = apps.get(id);
    if (!a) {
      a = { id, product: p.product, path: p.path, started, user: users.get(p.session_id) ?? null, foreground: false, activeSeconds: 0, title: null };
      apps.set(id, a);
    } else {
      if (started != null && (a.started == null || started < a.started)) a.started = started;
      a.product ||= p.product;
      a.path ||= p.path;
    }
    a.activeSeconds += p.foreground_seconds ?? 0;
    // заголовок активного сейчас окна важнее заголовка окна, которое было активно раньше
    if (p.window_title && (p.foreground || !a.foreground)) a.title = p.window_title;
    a.foreground ||= !!p.foreground;
  }
  return [...apps.values()];
}

/**
 * Обновляет сессии программ по снимку. Возвращает изменённые сессии.
 * open — сессии устройства, у которых last_seen_at не старше SESSION_GAP_MS.
 */
export function updateSessions({ deviceId, collectedMs, prevMs, groups, open }) {
  const latest = new Map();
  for (const s of open) {
    if (fromUtc(s.last_seen_at) < collectedMs - SESSION_GAP_MS) continue;
    const cur = latest.get(s.app_id);
    if (!cur || s.started_at > cur.started_at) latest.set(s.app_id, s);
  }
  const changed = [];
  for (const g of groups) {
    const s = latest.get(g.id);
    if (s) {
      const active = (s.active_seconds ?? 0) + g.activeSeconds;
      changed.push({
        ...s,
        last_seen_at: toUtc(collectedMs),
        active_seconds: active,
        foreground_minutes: Math.round(active / 60),
        last_title: g.title ?? s.last_title ?? null,
        win_user: s.win_user ?? g.user,
      });
      continue;
    }
    // Программы не было в прошлом снимке — значит, запущена после него. Если прошлого снимка
    // нет (первый снимок после установки агента), считаем не дальше одного интервала назад:
    // время запуска процесса не говорит, сколько им пользовались до появления агента.
    const floor = prevMs ?? collectedMs - FIRST_SNAPSHOT_MS;
    const start = Math.min(Math.max(g.started ?? collectedMs, floor), collectedMs);
    changed.push({
      device_id: deviceId,
      app_id: g.id,
      started_at: toUtc(start),
      last_seen_at: toUtc(collectedMs),
      win_user: g.user,
      active_seconds: g.activeSeconds,
      foreground_minutes: Math.round(g.activeSeconds / 60),
      last_title: g.title,
    });
  }
  return changed;
}

/** Полный приём снимка. Возвращает { status: 'accepted' | 'duplicate' | 'stale' }. */
export async function ingestSnapshot(store, device, body, { now = Date.now(), tz }) {
  const snap = parseSnapshot(body, device.id, now);
  if (await store.hasSnapshot(device.id, snap.seq)) return { status: 'duplicate' };

  const collected = toUtc(snap.collectedMs);
  const { collectedMs, ...payload } = snap;
  snap.health = snap.boot_at ? { boot_at: snap.boot_at, agent_started_at: snap.agent_started_at, suspended_seconds: snap.suspended_seconds } : null;
  await store.insertSnapshot({ device_id: device.id, seq: snap.seq, collected_at: collected, received_at: toUtc(now), payload: JSON.stringify(payload) });

  const prevMs = device.last_snapshot_at ? fromUtc(device.last_snapshot_at) : null;
  const updated = { ...device, last_seen_at: toUtc(now), agent_version: snap.agent_version, last_seq: Math.max(device.last_seq ?? 0, snap.seq) };
  // снимок старее уже учтённого (пришёл не по порядку) — храним, но сессии не трогаем
  if (prevMs != null && collectedMs <= prevMs) {
    await store.upsertDevice(updated);
    return { status: 'stale' };
  }
  updated.last_snapshot_at = collected;

  // пропуск в снимках: выключение и сон — норма, остановка службы при работающем компьютере — тревога
  const prevHealth = readHealth(device);
  const gap = classifyGap({ prev: prevHealth, prevMs, snap, collectedMs, tz });
  if (gap) await store.insertAlert(gapAlert(device.id, gap, prevMs, collectedMs, tz));
  if (snap.health) Object.assign(updated, writeHealth(updated, { ...prevHealth, ...snap.health }));

  const groups = groupApps(snap);
  // активное окно прямо сейчас (есть, только если работает помощник в сеансе пользователя)
  const current = groups.find((g) => g.foreground);
  updated.active_app = current?.id ?? null;
  updated.active_title = current?.title ?? null;
  if (groups.some((g) => g.activeSeconds > 0 || g.foreground)) updated.activity_at = collected;
  const known = new Map((await store.listApps()).map((a) => [a.id, a]));
  const categoryOf = new Map();
  for (const g of groups) {
    const a = known.get(g.id);
    if (!a) {
      const category = defaultCategory(g.id, g.path, g.product);
      categoryOf.set(g.id, category);
      await store.upsertApp({ id: g.id, product: g.product, category, path: g.path, first_seen_at: collected });
    } else {
      const product = a.product || g.product;
      const path = a.path || g.path;
      // «Другое» — категория по умолчанию: если список системных пополнился, программа уходит туда
      const category = a.category === 'other' && defaultCategory(g.id, path, product) === 'system' ? 'system' : a.category;
      categoryOf.set(g.id, category);
      if (product !== a.product || path !== a.path || category !== a.category) await store.upsertApp({ ...a, product, path, category });
    }
  }

  // вкладки браузеров: время по заголовкам за местный день
  const pages = pageTimes(snap, (id) => categoryOf.get(id) === 'browsers');
  if (pages.length) {
    const day = localDay(collectedMs, tz);
    const existing = await store.listPageTimes(device.id, day);
    await store.upsertPageTimes(mergePageTimes({ deviceId: device.id, day, at: collected, existing, entries: pages }));
  }

  const open = await store.listSessions(device.id, toUtc(collectedMs - SESSION_GAP_MS), toUtc(collectedMs + 1000));
  await store.upsertSessions(updateSessions({ deviceId: device.id, collectedMs, prevMs, groups, open }));
  await store.upsertDevice(updated);

  await recordAlerts(store, updated, collectedMs, tz);
  return { status: 'accepted' };
}

/** Проверяет правила за текущий день и записывает новые тревоги. */
export async function recordAlerts(store, device, atMs, tz) {
  const rules = await store.listRules(device.id);
  if (!rules.length) return [];
  const day = localDay(atMs, tz);
  const report = await buildReport(store, device, day, tz);
  const created = [];
  for (const s of report.rules) {
    for (const kind of ['limit', 'time']) {
      const hit = kind === 'limit' ? s.over : s.outside_minutes > 0;
      if (!hit) continue;
      const alert = { device_id: device.id, rule_id: s.rule_id, day, kind, created_at: toUtc(atMs), message: alertMessage(s, kind) };
      if (await store.insertAlert(alert)) created.push(alert);
    }
  }
  return created;
}
