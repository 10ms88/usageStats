// Точка входа Yandex Cloud Function (вызывается через API Gateway, payload_format_version "1.0").
// Собирается esbuild'ом в один CommonJS-файл dist/function/index.js (обработчик: index.handler).
// Основа — src/yandex/handler.js из проекта costs.
//
// Переменные окружения функции:
//   YDB_CONNECTION_STRING  grpcs://ydb.serverless.yandexcloud.net:2135/ru-central1/...
//   PARENT_PASSWORD, SESSION_SECRET
//   REPORT_TZ              часовой пояс отчётов (по умолчанию Europe/Moscow)
//   BACKUP_BUCKET          бакет Object Storage для ночных резервных копий (вызов по таймеру)
//                          и сборок агента (agent/usagestats-<версия>.exe)
//   AGENT_VERSION, AGENT_SHA256, AGENT_SIZE  последняя сборка агента для автообновления
//   MAX_BOT_TOKEN, MAX_CHAT_ID (или MAX_USER_ID)  бот MAX для вечернего отчёта (таймер с payload «evening»)

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CredentialsProvider } from '@ydbjs/auth';
import { createApp } from '../core/app.js';
import { createYdbStore } from '../store/ydb.js';
import { exportBackup, backupCounts } from '../core/backup.js';
import { toUtc, localDay } from '../core/time.js';
import { sendMax, eveningText, maxTarget } from '../core/max.js';
import { DEFAULT_TZ } from '../core/api.js';
import { CLIENT_IP_HEADER } from '../core/ratelimit.js';

// В CJS-сборке есть __dirname; в ESM (тесты) — import.meta.url.
const here = typeof __dirname !== 'undefined' ? __dirname : dirname(fileURLToPath(import.meta.url));

const SNAPSHOT_TTL_DAYS = 30;
/** Вкладки браузеров и поисковые запросы хранятся дольше снимков: они нужны в отчётах за прошлые дни. */
const PAGE_TTL_DAYS = 90;

/**
 * IAM-токен сервисного аккаунта функции. Платформа передаёт его в context.token
 * при каждом вызове; если его нет — берём из сервиса метаданных.
 */
class FunctionTokenProvider extends CredentialsProvider {
  token = null;
  expiresAt = 0;

  update(contextToken) {
    if (contextToken?.access_token) {
      this.token = contextToken.access_token;
      this.expiresAt = Date.now() + (contextToken.expires_in ?? 3600) * 1000;
    }
  }

  async getToken(force = false, signal) {
    if (!force && this.token && Date.now() < this.expiresAt - 60_000) return this.token;
    const res = await fetch('http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token', {
      headers: { 'Metadata-Flavor': 'Google' },
      signal,
    });
    if (!res.ok) throw new Error(`Не удалось получить IAM-токен: ${res.status}`);
    this.update(await res.json());
    return this.token;
  }
}

const tokens = new FunctionTokenProvider();

/** Кусок сборки агента из бакета (запрос Range). */
async function readAgentChunk(key, offset, length) {
  const res = await fetch(`https://storage.yandexcloud.net/${process.env.BACKUP_BUCKET}/${key}`, {
    headers: { 'X-YaCloud-SubjectToken': await tokens.getToken(), Range: `bytes=${offset}-${offset + length - 1}` },
  });
  if (!res.ok) throw new Error(`Object Storage ответил ${res.status}: ${await res.text()}`);
  return new Uint8Array(await res.arrayBuffer());
}
let appPromise = null;

function getApp() {
  appPromise ??= (async () => {
    // YDB_ANONYMOUS_CREDENTIALS=1 — только для локальной проверки бандла с локальной YDB
    const credentialsProvider = process.env.YDB_ANONYMOUS_CREDENTIALS === '1' ? undefined : tokens;
    const store = await createYdbStore({ connectionString: process.env.YDB_CONNECTION_STRING, credentialsProvider });
    return { store, app: createApp({ store, config: process.env, publicDir: join(here, 'public'), agentFile: readAgentChunk }) };
  })().catch((e) => {
    appPromise = null; // не кэшируем неудачную инициализацию
    throw e;
  });
  return appPromise;
}

const TEXT_TYPE = /^(text\/|application\/(json|javascript|manifest\+json)|image\/svg\+xml)/;

/** Событие API Gateway → Web Request. */
export function toRequest(event) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(event.headers || {})) if (v != null) headers.set(k, String(v));
  for (const [k, vs] of Object.entries(event.multiValueHeaders || {})) {
    if (Array.isArray(vs) && !headers.has(k)) for (const v of vs) headers.append(k, v);
  }
  if (Array.isArray(event.cookies) && event.cookies.length && !headers.has('cookie')) headers.set('cookie', event.cookies.join('; '));
  // IP клиента берём только из контекста API Gateway: присланный клиентом заголовок затирается
  headers.set(CLIENT_IP_HEADER, event.requestContext?.identity?.sourceIp || '');

  const qs = new URLSearchParams();
  const multi = event.multiValueQueryStringParameters || {};
  for (const [k, v] of Object.entries(event.queryStringParameters || {})) {
    if (Array.isArray(multi[k])) for (const x of multi[k]) qs.append(k, x);
    else qs.append(k, v);
  }
  const rawPath = (event.version ? event.path : event.url || event.path) || '/';
  const [pathOnly, rawQuery] = rawPath.split('?');
  const query = qs.toString() || rawQuery || '';
  const host = headers.get('host') || 'localhost';
  const url = `https://${host}${pathOnly}${query ? `?${query}` : ''}`;

  const method = (event.httpMethod || event.requestContext?.http?.method || 'GET').toUpperCase();
  let body;
  if (event.body && method !== 'GET' && method !== 'HEAD') {
    body = event.isBase64Encoded ? Buffer.from(event.body, 'base64') : event.body;
  }
  return new Request(url, { method, headers, body });
}

/** Web Response → ответ функции. */
export async function fromResponse(response) {
  const headers = {};
  response.headers.forEach((v, k) => {
    if (k !== 'set-cookie') headers[k] = v;
  });
  const cookies = response.headers.getSetCookie();
  const type = response.headers.get('content-type') || '';
  const buf = Buffer.from(await response.arrayBuffer());
  const isText = !buf.length || TEXT_TYPE.test(type);
  return {
    statusCode: response.status,
    headers,
    multiValueHeaders: cookies.length ? { 'Set-Cookie': cookies } : {},
    body: isText ? buf.toString('utf8') : buf.toString('base64'),
    isBase64Encoded: !isText,
  };
}

const timerMessages = (event) =>
  Array.isArray(event?.messages) ? event.messages.filter((m) => /TimerMessage/.test(m?.event_metadata?.event_type || '')) : [];
const isTimerEvent = (event) => timerMessages(event).length > 0;
/** Таймер вечернего отчёта отличается от ночного полем payload. */
export const isEveningTimer = (event) => timerMessages(event).some((m) => m?.details?.payload === 'evening');

/** Ночная резервная копия: все таблицы → backups/ГГГГ-ММ-ДД.json в Object Storage. */
async function runBackup(store) {
  const bucket = process.env.BACKUP_BUCKET;
  if (!bucket) throw new Error('Не задан BACKUP_BUCKET');
  const data = await exportBackup(store);
  const key = `backups/${data.created_at.slice(0, 10)}.json`;
  const res = await fetch(`https://storage.yandexcloud.net/${bucket}/${key}`, {
    method: 'PUT',
    headers: { 'X-YaCloud-SubjectToken': await tokens.getToken(), 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(data),
  });
  if (!res.ok) throw new Error(`Object Storage ответил ${res.status}: ${await res.text()}`);
  console.log(`резервная копия ${key}`, JSON.stringify(backupCounts(data)));
  return key;
}

/** Ночной таймер: резервная копия, удаление сырых снимков старше 30 дней и вкладок старше 90. */
async function runNightly() {
  const { store } = await getApp();
  const key = await runBackup(store); // ошибка → платформа повторит вызов
  try {
    const n = await store.deleteSnapshotsBefore(toUtc(Date.now() - SNAPSHOT_TTL_DAYS * 24 * 3600000));
    await store.deleteExpiredPairCodes(toUtc(Date.now()));
    const pages = await store.deletePageTimesBefore(new Date(Date.now() - PAGE_TTL_DAYS * 24 * 3600000).toISOString().slice(0, 10));
    console.log(`удалено старых снимков: ${n}, вкладок: ${pages}`);
  } catch (e) {
    console.error('очистка старых снимков: ошибка', e);
  }
  return { statusCode: 200, body: key };
}

/** Вечерний таймер: отчёт за сегодня по всем компьютерам в чат MAX. */
async function runEvening() {
  if (!maxTarget(process.env)) {
    console.log('бот MAX не настроен, вечерний отчёт не отправлен');
    return { statusCode: 200, body: 'max not configured' };
  }
  const { store } = await getApp();
  const tz = process.env.REPORT_TZ || DEFAULT_TZ;
  const day = localDay(Date.now(), tz);
  const n = await sendMax(process.env, await eveningText(store, day, tz)); // ошибка → платформа повторит вызов
  console.log(`вечерний отчёт за ${day} отправлен в MAX: сообщений ${n}`);
  return { statusCode: 200, body: day };
}
export async function handler(event, context) {
  tokens.update(context?.token);
  if (isEveningTimer(event)) return runEvening();
  if (isTimerEvent(event)) return runNightly();
  try {
    const { app } = await getApp();
    return await fromResponse(await app(toRequest(event)));
  } catch (e) {
    console.error(e);
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ error: 'Внутренняя ошибка сервера' }),
      isBase64Encoded: false,
    };
  }
}
