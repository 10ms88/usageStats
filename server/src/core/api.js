// API Usage Stats, не зависит от платформы и базы данных (как src/core/api.js в costs).
//   /api/v1/*  — для агента (токен устройства в Authorization)
//   /api/*     — для веб-страницы родителя (cookie после входа по паролю)

import { HttpError, json, readBody } from './http.js';
import { checkPassword, createSessionCookie, clearSessionCookie, isParent } from './auth.js';
import { createPairCode, registerDevice, deviceFromRequest } from './devices.js';
import { ingestSnapshot } from './ingest.js';
import { buildReport } from './report.js';
import { buildStats, STATS_PERIODS } from './stats.js';
import { CATEGORIES, isCategory } from './categories.js';
import { exportBackup } from './backup.js';
import { toUtc, fromUtc, localDay, dayBounds, isDay, isHHMM } from './time.js';
import { RateLimiter, clientIp } from './ratelimit.js';
import { deviceStatus, recordGoodbye } from './health.js';
import { createPhone, renewPhone, phoneFromToken, ingestPhoneEvent, isPhone } from './phone.js';
import { agentRelease, updateFor, CHUNK } from './update.js';

export const DEFAULT_TZ = 'Europe/Moscow';
export const newId = () => Date.now() * 1000 + Math.floor(Math.random() * 1000);
const ONLINE_MS = 15 * 60000;

// Лимиты на IP: неудачные входы, неверные коды подключения и неверные токены агентов.
export function createLimits() {
  return {
    login: new RateLimiter({ limit: 10, windowMs: 15 * 60000 }),
    register: new RateLimiter({ limit: 20, windowMs: 60 * 60000 }),
    token: new RateLimiter({ limit: 30, windowMs: 10 * 60000 }),
    // все события одного айфона: адрес лежит в «Быстрых командах» ребёнка, им можно засыпать базу
    phone: new RateLimiter({ limit: 200, windowMs: 10 * 60000 }),
  };
}

function guard(limiter, key) {
  if (limiter.blocked(key)) {
    throw new HttpError(429, `Слишком много неудачных попыток, повторите через ${Math.ceil(limiter.retryAfter(key) / 60)} мин`);
  }
}

/** Выполняет fn; при ошибке 401/403/400 засчитывает неудачную попытку для key. */
async function counted(limiter, key, fn) {
  guard(limiter, key);
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpError && [400, 401, 403].includes(e.status)) limiter.hit(key);
    throw e;
  }
}

function text(value, field, { required = false, max = 100 } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new HttpError(400, `Поле «${field}» обязательно`);
    return null;
  }
  if (typeof value !== 'string') throw new HttpError(400, `Поле «${field}» должно быть строкой`);
  const v = value.trim();
  if (required && !v) throw new HttpError(400, `Поле «${field}» обязательно`);
  if (v.length > max) throw new HttpError(400, `Поле «${field}» слишком длинное`);
  return v || null;
}

function deviceView(d, now, appsById = new Map()) {
  const online = !!d.last_seen_at && now - fromUtc(d.last_seen_at) < ONLINE_MS;
  return {
    id: d.id,
    kind: d.kind ?? 'computer',
    name: d.name,
    created_at: d.created_at,
    last_seen_at: d.last_seen_at,
    last_snapshot_at: d.last_snapshot_at,
    agent_version: d.agent_version,
    online,
    // окно на переднем плане в последнем снимке (только пока компьютер на связи)
    active_app: online && d.active_app ? appsById.get(d.active_app)?.product || d.active_app : null,
    active_title: online ? d.active_title ?? null : null,
    has_helper: !!d.activity_at,
    status: deviceStatus(d, now),
  };
}

async function getDeviceOr404(store, id) {
  const d = typeof id === 'string' ? await store.getDevice(id) : null;
  if (!d) throw new HttpError(404, 'Компьютер не найден');
  return d;
}

function parseRule(body, devices) {
  const device_id = text(body.device_id, 'Компьютер', { required: true });
  if (!devices.some((d) => d.id === device_id)) throw new HttpError(400, 'Компьютер не найден');
  const app_id = text(body.app_id, 'Программа', { max: 260 })?.toLowerCase() ?? null;
  const category = text(body.category, 'Категория');
  if (app_id && category) throw new HttpError(400, 'Укажите программу или категорию, не обе сразу');
  if (category && !isCategory(category)) throw new HttpError(400, 'Неизвестная категория');
  let limit = body.limit_minutes;
  if (limit === '' || limit === undefined) limit = null;
  if (limit !== null && (!Number.isInteger(limit) || limit < 0 || limit > 1440)) throw new HttpError(400, 'Лимит — целое число минут от 0 до 1440');
  const from = text(body.allowed_from, 'Разрешено с');
  const to = text(body.allowed_to, 'Разрешено до');
  if ((from && !isHHMM(from)) || (to && !isHHMM(to))) throw new HttpError(400, 'Время в формате ЧЧ:ММ');
  if (!from !== !to) throw new HttpError(400, 'Укажите оба края разрешённого времени');
  if (limit === null && !from) throw new HttpError(400, 'Задайте лимит или разрешённое время');
  return { device_id, app_id, category, limit_minutes: limit, allowed_from: from, allowed_to: to };
}

function match(pattern, path) {
  const p = pattern.split('/');
  const s = path.split('/');
  if (p.length !== s.length) return null;
  const params = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(':')) params[p[i].slice(1)] = decodeURIComponent(s[i]);
    else if (p[i] !== s[i]) return null;
  }
  return params;
}

async function handleApi(request, { store, config, limits, agentFile, sendToMax }) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const method = request.method;
  const tz = config.REPORT_TZ || DEFAULT_TZ;
  const now = Date.now();
  const ip = clientIp(request);

  // ---------- агент ----------
  if (path === '/api/v1/devices/register' && method === 'POST') {
    return counted(limits.register, ip, async () => json(await registerDevice(store, (await readBody(request)).code), 201));
  }
  if (path === '/api/v1/snapshots' && method === 'POST') {
    const device = await counted(limits.token, ip, () => deviceFromRequest(store, request));
    const body = await readBody(request);
    const result = await ingestSnapshot(store, device, body, { now, tz });
    const update = typeof body.agent_version === 'string' ? updateFor(config, body.agent_version) : null;
    return json(update ? { ...result, update } : result, 202);
  }
  if (path === '/api/v1/goodbye' && method === 'POST') {
    const device = await counted(limits.token, ip, () => deviceFromRequest(store, request));
    const body = await readBody(request);
    await recordGoodbye(store, device, body.reason, now, tz);
    return json({ ok: true });
  }
  if (path === '/api/v1/agent/download' && method === 'GET') {
    await counted(limits.token, ip, () => deviceFromRequest(store, request));
    const release = agentRelease(config);
    if (!release || !agentFile || url.searchParams.get('version') !== release.version) throw new HttpError(404, 'Такой версии агента нет');
    const offset = Number(url.searchParams.get('offset') ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= release.size) throw new HttpError(400, 'Неверное смещение');
    const length = Math.min(CHUNK, release.size - offset);
    const bytes = await agentFile(release.key, offset, length);
    if (!bytes || bytes.length !== length) throw new HttpError(502, 'Не удалось прочитать файл агента');
    return new Response(bytes, { status: 200, headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' } });
  }

  // ---------- айфон («Быстрые команды») ----------
  let ph;
  if ((ph = match('/api/v1/phone/:token/:event', path)) && ['open', 'close'].includes(ph.event)) {
    // закрытие можно слать и обычным GET: так в «Быстрых командах» нечего настраивать, кроме адреса
    if (method !== 'POST' && !(ph.event === 'close' && method === 'GET')) throw new HttpError(405, 'Для открытия выберите метод POST');
    const device = await counted(limits.token, ip, () => phoneFromToken(store, ph.token));
    guard(limits.phone, device.id);
    limits.phone.hit(device.id);
    const { app } = ph.event === 'open' ? await readBody(request) : {};
    return json(await ingestPhoneEvent(store, device, ph.event, app, { id: newId(), now, tz }), 202);
  }

  // ---------- вход ----------
  if (path === '/api/login' && method === 'POST') {
    return counted(limits.login, ip, async () => {
      const body = await readBody(request);
      if (!(await checkPassword(config, body.password))) {
        await new Promise((r) => setTimeout(r, 500)); // замедляем перебор
        throw new HttpError(401, 'Неверный пароль');
      }
      return json({ ok: true }, 200, { 'Set-Cookie': await createSessionCookie(config) });
    });
  }
  if (path === '/api/logout' && method === 'POST') return json({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie() });
  if (path === '/api/me' && method === 'GET') {
    const authenticated = await isParent(request, config);
    return json({ authenticated, tz, today: localDay(now, tz), categories: CATEGORIES, max: authenticated && !!sendToMax });
  }

  if (!(await isParent(request, config))) throw new HttpError(401, 'Войдите по паролю');

  // ---------- компьютеры ----------
  if (path === '/api/devices' && method === 'GET') {
    const list = (await store.listDevices()).sort((a, b) => a.created_at.localeCompare(b.created_at));
    const appsById = new Map((await store.listApps()).map((a) => [a.id, a]));
    return json(list.map((d) => deviceView(d, now, appsById)));
  }
  if (path === '/api/devices/pair-code' && method === 'POST') {
    const body = await readBody(request);
    const name = text(body.name, 'Название компьютера', { required: true, max: 60 });
    return json(await createPairCode(store, name, now), 201);
  }
  if (path === '/api/devices/phone' && method === 'POST') {
    const body = await readBody(request);
    return json(await createPhone(store, text(body.name, 'Название айфона', { required: true, max: 60 }), now), 201);
  }
  let p;
  if ((p = match('/api/devices/:id/phone-urls', path)) && method === 'POST') {
    const d = await getDeviceOr404(store, p.id);
    if (!isPhone(d)) throw new HttpError(400, 'Это не айфон');
    return json(await renewPhone(store, d));
  }
  if ((p = match('/api/devices/:id', path))) {
    const d = await getDeviceOr404(store, p.id);
    if (method === 'PATCH') {
      const body = await readBody(request);
      d.name = text(body.name, 'Название компьютера', { required: true, max: 60 });
      await store.upsertDevice(d);
      return json(deviceView(d, now));
    }
    if (method === 'DELETE') {
      await store.deleteDevice(d.id);
      return json({ ok: true });
    }
  }

  // ---------- отчёт ----------
  if ((p = match('/api/devices/:id/report', path)) && method === 'GET') {
    const d = await getDeviceOr404(store, p.id);
    const day = url.searchParams.get('day') || localDay(now, tz);
    if (!isDay(day)) throw new HttpError(400, 'День в формате ГГГГ-ММ-ДД');
    const [report, alerts] = await Promise.all([buildReport(store, d, day, tz), store.listAlerts(d.id, day)]);
    alerts.sort((a, b) => a.created_at.localeCompare(b.created_at));
    return json({ ...report, alerts });
  }
  if ((p = match('/api/devices/:id/report/send', path)) && method === 'POST') {
    const d = await getDeviceOr404(store, p.id);
    if (!sendToMax) throw new HttpError(400, 'Бот MAX не настроен');
    const { day } = await readBody(request);
    if (!isDay(day)) throw new HttpError(400, 'День в формате ГГГГ-ММ-ДД');
    const { text: message } = await buildReport(store, d, day, tz);
    try {
      await sendToMax(message);
    } catch (e) {
      console.error('отправка в MAX: ошибка', e);
      throw new HttpError(502, e.message);
    }
    return json({ ok: true });
  }
  if ((p = match('/api/devices/:id/stats', path)) && method === 'GET') {
    const d = await getDeviceOr404(store, p.id);
    const to = url.searchParams.get('to') || localDay(now, tz);
    if (!isDay(to)) throw new HttpError(400, 'День в формате ГГГГ-ММ-ДД');
    const days = Number(url.searchParams.get('days') || 7);
    if (!STATS_PERIODS.includes(days)) throw new HttpError(400, `Период: ${STATS_PERIODS.join(', ')} дней`);
    return json(await buildStats(store, d, to, days, tz));
  }
  if ((p = match('/api/devices/:id/sessions', path)) && method === 'GET') {
    const d = await getDeviceOr404(store, p.id);
    const day = url.searchParams.get('day') || localDay(now, tz);
    if (!isDay(day)) throw new HttpError(400, 'День в формате ГГГГ-ММ-ДД');
    const b = dayBounds(day, tz);
    const list = await store.listSessions(d.id, toUtc(b.start), toUtc(b.end));
    return json(list.sort((a, b2) => a.started_at.localeCompare(b2.started_at)));
  }

  // ---------- программы ----------
  if (path === '/api/apps' && method === 'GET') {
    return json((await store.listApps()).sort((a, b) => (a.product || a.id).localeCompare(b.product || b.id, 'ru')));
  }
  if ((p = match('/api/apps/:id', path)) && method === 'PATCH') {
    const app = (await store.listApps()).find((a) => a.id === p.id);
    if (!app) throw new HttpError(404, 'Программа не найдена');
    const body = await readBody(request);
    if (body.category !== undefined) {
      if (!isCategory(body.category)) throw new HttpError(400, 'Неизвестная категория');
      app.category = body.category;
    }
    if (body.product !== undefined) app.product = text(body.product, 'Название', { max: 100 });
    await store.upsertApp(app);
    return json(app);
  }

  // ---------- правила ----------
  if (path === '/api/rules' && method === 'GET') {
    const deviceId = url.searchParams.get('device_id') || undefined;
    return json((await store.listRules(deviceId)).sort((a, b) => a.id - b.id));
  }
  if (path === '/api/rules' && method === 'POST') {
    const rule = { id: newId(), ...parseRule(await readBody(request), await store.listDevices()), created_at: toUtc(now) };
    await store.upsertRule(rule);
    return json(rule, 201);
  }
  if ((p = match('/api/rules/:id', path))) {
    const id = Number(p.id);
    const rule = (await store.listRules()).find((r) => r.id === id);
    if (!rule) throw new HttpError(404, 'Правило не найдено');
    if (method === 'PUT') {
      const updated = { ...rule, ...parseRule(await readBody(request), await store.listDevices()) };
      await store.upsertRule(updated);
      return json(updated);
    }
    if (method === 'DELETE') {
      await store.deleteRule(id);
      return json({ ok: true });
    }
  }

  // ---------- резервная копия ----------
  if (path === '/api/backup' && method === 'GET') {
    const data = await exportBackup(store);
    return json(data, 200, { 'Content-Disposition': `attachment; filename="parents-control-${data.created_at.slice(0, 10)}.json"` });
  }

  throw new HttpError(404, 'Не найдено');
}

/**
 * agentFile(key, offset, length) — кусок сборки агента из хранилища файлов (для автообновления).
 * sendToMax(text) — отправка в чат MAX; нет, если бот не настроен.
 */
export function createApi({ store, config, limits = createLimits(), agentFile, sendToMax }) {
  return async (request) => {
    try {
      return await handleApi(request, { store, config, limits, agentFile, sendToMax });
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error(err);
      return json({ error: 'Внутренняя ошибка сервера' }, 500);
    }
  };
}
