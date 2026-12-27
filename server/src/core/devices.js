// Подключение компьютеров: одноразовый код из веб-страницы → постоянный токен агента.
// В базе хранятся только SHA-256 кода и токена.

import { HttpError } from './http.js';
import { toUtc } from './time.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // без 0/O и 1/I
const CODE_TTL_MS = 60 * 60000;

export async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
export const b64url = (bytes) => Buffer.from(bytes).toString('base64url');

/** «ABCD-2345» → «ABCD2345». */
export const normalizeCode = (code) => String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Создаёт код подключения для компьютера с именем name. */
export async function createPairCode(store, name, now = Date.now()) {
  const raw = [...randomBytes(8)].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  await store.deleteExpiredPairCodes(toUtc(now));
  await store.insertPairCode({ code_hash: await sha256(raw), name, created_at: toUtc(now), expires_at: toUtc(now + CODE_TTL_MS) });
  return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expires_at: toUtc(now + CODE_TTL_MS) };
}

/** Регистрация агента по коду. Возвращает { device_id, token, name }. */
export async function registerDevice(store, code, now = Date.now()) {
  const norm = normalizeCode(code);
  if (norm.length !== 8) throw new HttpError(400, 'Неверный код подключения');
  const pair = await store.takePairCode(await sha256(norm));
  if (!pair || pair.expires_at < toUtc(now)) throw new HttpError(403, 'Код подключения не найден или истёк');
  const token = b64url(randomBytes(32));
  const device = {
    id: crypto.randomUUID(),
    name: pair.name,
    token_hash: await sha256(token),
    created_at: toUtc(now),
    last_seen_at: null,
    last_snapshot_at: null,
    last_seq: 0,
    agent_version: null,
  };
  await store.upsertDevice(device);
  return { device_id: device.id, token, name: device.name };
}

/** Устройство по заголовку Authorization: Bearer <токен>. */
export async function deviceFromRequest(store, request) {
  const m = (request.headers.get('Authorization') || '').match(/^Bearer\s+([A-Za-z0-9_-]{20,100})$/);
  if (!m) throw new HttpError(401, 'Нужен токен устройства');
  const device = await store.getDeviceByTokenHash(await sha256(m[1]));
  if (!device) throw new HttpError(401, 'Устройство не найдено: подключите компьютер заново');
  return device;
}
