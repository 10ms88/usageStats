// Айфоны: приложение «Быстрые команды» сообщает об открытии и закрытии приложений, сервер считает по этим событиям время.
// Своего агента на айфоне нет: Apple не отдаёт «Экранное время» наружу, поэтому время приблизительное.
//
// События пишутся в журнал phone_events, а сессии каждый раз пересчитываются по его хвосту. Так они не портятся,
// когда два события (закрылось одно, открылось другое) приходят одновременно в разные экземпляры функции.

import { HttpError } from './http.js';
import { b64url, randomBytes, sha256 } from './devices.js';
import { defaultPhoneCategory } from './categories.js';
import { recordAlerts } from './ingest.js';
import { toUtc } from './time.js';

export const PHONE = 'phone';
export const isPhone = (device) => device.kind === PHONE;
/** Приложения айфона лежат в общем справочнике; префикс отделяет их от программ компьютера. */
export const PHONE_APP_PREFIX = 'ios:';
export const UNKNOWN_APP = 'Неизвестное приложение';

/** Если закрытие не пришло (айфон заблокировали, не было сети), засчитываем не больше этого. */
export const UNCLOSED_MS = 15 * 60000;
/** Закрытие позже этого срока относится уже к другому использованию: между ними телефон лежал заблокированным. */
export const MAX_SESSION_MS = 3 * 3600000;
/** При переходе из приложения в приложение «закрыто» может прийти чуть позже «открыто». */
export const RACE_MS = 3000;

const TAIL = 40; // сколько последних событий читать
const REWRITE = 10; // сколько последних сессий перезаписывать

/** Адреса для «Быстрых команд»: показываются один раз, в базе только SHA-256 токена. */
const urls = (token) => ({ open_path: `/api/v1/phone/${token}/open`, close_path: `/api/v1/phone/${token}/close` });

export async function createPhone(store, name, now = Date.now()) {
  const token = b64url(randomBytes(32));
  const device = {
    id: crypto.randomUUID(), kind: PHONE, name, token_hash: await sha256(token), created_at: toUtc(now),
    last_seen_at: null, last_snapshot_at: null, last_seq: 0, agent_version: null,
  };
  await store.upsertDevice(device);
  return { device_id: device.id, name, ...urls(token) };
}

/** Новые адреса вместо потерянных; старые перестают работать. */
export async function renewPhone(store, device) {
  const token = b64url(randomBytes(32));
  await store.upsertDevice({ ...device, token_hash: await sha256(token) });
  return { device_id: device.id, name: device.name, ...urls(token) };
}

export async function phoneFromToken(store, token) {
  const device = /^[A-Za-z0-9_-]{43}$/.test(token) ? await store.getDeviceByTokenHash(await sha256(token)) : null;
  if (!device || !isPhone(device)) throw new HttpError(401, 'Айфон не найден: скопируйте адрес заново на странице родителя');
  return device;
}

/**
 * События по возрастанию времени [{ at (мс), event: 'open' | 'close', app_id }] → сессии приложений.
 * Закрытие приходит без названия приложения: на экране одновременно только одно.
 */
export function phoneSessions(events) {
  const list = [];
  let cur = null;
  let prev = null; // приложение, из которого только что перешли, если его закрытие ещё не пришло
  for (const e of events) {
    if (e.event === 'open') {
      if (cur && cur.app_id === e.app_id && e.at - cur.start < RACE_MS) continue; // повтор
      if (cur) cur.end = e.at;
      prev = cur;
      cur = { app_id: e.app_id, start: e.at, end: null, closed: false };
      list.push(cur);
    } else if (cur && prev && e.at - cur.start < RACE_MS) {
      prev.closed = true; // опоздавшее закрытие прошлого приложения
      prev = null;
    } else if (cur) {
      cur.end = e.at;
      cur.closed = true;
      cur = prev = null;
    }
  }
  const sessions = list
    .filter((s) => s.end != null)
    .map((s) => {
      const gap = s.end - s.start;
      const ms = s.closed && gap <= MAX_SESSION_MS ? gap : Math.min(gap, UNCLOSED_MS);
      return { app_id: s.app_id, start: s.start, end: s.start + Math.max(ms, 1000) };
    });
  return { sessions, current: cur };
}

/** Приём события. id — время в микросекундах (newId), задаёт порядок событий. */
export async function ingestPhoneEvent(store, device, event, appName, { id, now, tz }) {
  let app_id = null;
  if (event === 'open') {
    const name = (typeof appName === 'string' && appName.replace(/\s+/g, ' ').trim().slice(0, 100)) || UNKNOWN_APP;
    app_id = PHONE_APP_PREFIX + name.toLowerCase();
    if (!(await store.listApps()).some((a) => a.id === app_id)) {
      await store.upsertApp({ id: app_id, product: name, category: defaultPhoneCategory(name), path: null, first_seen_at: toUtc(now) });
    }
  }
  await store.insertPhoneEvent({ device_id: device.id, id, event, app_id });

  const tail = (await store.listPhoneEvents(device.id, TAIL)).sort((a, b) => a.id - b.id);
  const { sessions, current } = phoneSessions(tail.map((e) => ({ at: Math.floor(e.id / 1000), event: e.event, app_id: e.app_id })));
  await store.upsertSessions(
    sessions.slice(-REWRITE).map((s) => {
      const started_at = toUtc(s.start);
      const seconds = Math.max(1, Math.round((s.end - s.start) / 1000));
      return {
        device_id: device.id, app_id: s.app_id, started_at, last_seen_at: toUtc(Date.parse(started_at.replace(' ', 'T') + 'Z') + seconds * 1000),
        win_user: null, active_seconds: seconds, foreground_minutes: Math.round(seconds / 60), last_title: null,
      };
    }),
  );
  const updated = { ...device, last_seen_at: toUtc(now), active_app: current?.app_id ?? null };
  await store.upsertDevice(updated);
  if (sessions.length) await recordAlerts(store, updated, now, tz);
  return { ok: true };
}
