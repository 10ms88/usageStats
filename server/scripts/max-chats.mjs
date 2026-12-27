// Помогает узнать MAX_CHAT_ID: npm run max:chats
// 1. Создайте бота на business.max.ru, токен впишите в .env.production: MAX_BOT_TOKEN=...
// 2. Напишите боту любое сообщение (или добавьте его в групповой чат и напишите там).
// 3. Запустите скрипт: он покажет чаты из последних событий бота. Нужный id впишите в MAX_CHAT_ID=...
// С аргументом --test отправит пробное сообщение в MAX_CHAT_ID (или MAX_USER_ID) из .env.production.

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { MAX_API, sendMax } from '../src/core/max.js';

const envFile = join(dirname(fileURLToPath(import.meta.url)), '..', '.env.production');
const env = {};
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2];
  }
}
const token = env.MAX_BOT_TOKEN;
if (!token) {
  console.error('В server/.env.production нет MAX_BOT_TOKEN');
  process.exit(1);
}
const get = async (path) => {
  const res = await fetch(`${MAX_API}${path}`, { headers: { Authorization: token } });
  if (!res.ok) throw new Error(`MAX ответил ${res.status}: ${await res.text()}`);
  return res.json();
};

const me = await get('/me');
console.log(`Бот: ${me.first_name || me.name || ''} @${me.username || ''} (user_id ${me.user_id})`);

if (process.argv.includes('--test')) {
  await sendMax(env, 'Проверка: бот Usage Stats будет присылать сюда вечерний отчёт.');
  console.log('Пробное сообщение отправлено');
  process.exit(0);
}

const { updates = [] } = await get('/updates?timeout=0&limit=100');
const chats = new Map();
for (const u of updates) {
  const m = u.message;
  const chatId = u.chat_id ?? m?.recipient?.chat_id;
  if (chatId == null) continue;
  const type = m?.recipient?.chat_type || (u.update_type === 'bot_started' ? 'dialog' : 'chat');
  const who = u.user || m?.sender;
  chats.set(String(chatId), { type, who: who ? `${who.first_name || who.name || ''} (user_id ${who.user_id})` : '', last: m?.body?.text || u.update_type });
}
if (!chats.size) {
  console.log('Событий нет. Напишите боту сообщение (или в чате, куда он добавлен) и запустите скрипт ещё раз.');
} else {
  console.log('\nЧаты (впишите нужный в .env.production как MAX_CHAT_ID=...):');
  for (const [id, c] of chats) console.log(`  MAX_CHAT_ID=${id}  ${c.type === 'dialog' ? 'личный диалог' : 'групповой чат'}  ${c.who}  «${String(c.last).slice(0, 40)}»`);
}
