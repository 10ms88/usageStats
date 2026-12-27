// Отправка отчётов в мессенджер MAX через Bot API (https://dev.max.ru/docs-api).
//   MAX_BOT_TOKEN  токен бота (business.max.ru → Чат-боты → ⋮ → Настройки)
//   MAX_CHAT_ID    куда слать: id чата (группа или диалог с ботом)
//   MAX_USER_ID    или id пользователя, если MAX_CHAT_ID не задан
// Токен передаётся только заголовком Authorization (в query-параметре больше не принимается).

import { buildReport } from './report.js';

export const MAX_API = 'https://platform-api2.max.ru';
/** Предел длины одного сообщения в MAX. */
export const MAX_TEXT = 4000;
const PAUSE_MS = 600; // не больше двух сообщений в секунду в один чат

const ID = /^-?\d{1,19}$/;

/** Куда слать отчёт: { chat_id } или { user_id }; null — бот не настроен. */
export function maxTarget(config) {
  if (!config.MAX_BOT_TOKEN) return null;
  if (ID.test(config.MAX_CHAT_ID || '')) return { chat_id: config.MAX_CHAT_ID };
  if (ID.test(config.MAX_USER_ID || '')) return { user_id: config.MAX_USER_ID };
  return null;
}

/** Делит текст на куски не длиннее limit, по возможности по пустым строкам, затем по строкам. */
export function splitText(text, limit = MAX_TEXT) {
  const parts = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const head = rest.slice(0, limit);
    let cut = head.lastIndexOf('\n\n');
    if (cut < limit / 2) cut = head.lastIndexOf('\n');
    if (cut < limit / 2) cut = limit;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

/** Отправляет текст ботом MAX (длинный — несколькими сообщениями). Ошибка API → исключение с понятным текстом. */
export async function sendMax(config, text, { fetchImpl = fetch, pauseMs = PAUSE_MS } = {}) {
  const target = maxTarget(config);
  if (!target) throw new Error('Бот MAX не настроен: задайте MAX_BOT_TOKEN и MAX_CHAT_ID');
  const qs = new URLSearchParams(target);
  const parts = splitText(text);
  for (const [i, part] of parts.entries()) {
    if (i) await new Promise((r) => setTimeout(r, pauseMs));
    const res = await fetchImpl(`${MAX_API}/messages?${qs}`, {
      method: 'POST',
      headers: { Authorization: config.MAX_BOT_TOKEN, 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ text: part }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      const why = { 401: 'неверный токен бота', 403: 'у бота нет доступа к чату (бота удалили из чата или остановили)', 429: 'слишком много сообщений' }[res.status];
      throw new Error(`MAX ответил ${res.status}${why ? `: ${why}` : ''}${body.message ? ` (${body.message})` : ''}`);
    }
  }
  return parts.length;
}

/** Вечерний отчёт: тексты по всем компьютерам за день одним сообщением (или несколькими, если длинный). */
export async function eveningText(store, day, tz) {
  const devices = (await store.listDevices()).sort((a, b) => a.created_at.localeCompare(b.created_at));
  const texts = [];
  for (const d of devices) texts.push((await buildReport(store, d, day, tz)).text);
  return texts.join('\n\n');
}
