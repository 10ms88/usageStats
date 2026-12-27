// Настройка бота MAX: npm run max:chat
// Проверяет токен из .env.production и показывает ID чатов, в которых бот увидел событие.
//   npm run max:chat            узнать ID чата
//   npm run max:chat -- --test  отправить проверочное сообщение в MAX_CHAT_ID

import { join } from 'node:path';
import { createMaxClient, loadCerts, maxSender } from '../src/core/max.js';
import { readProductionEnv, root } from './env.mjs';

const WAIT_MS = 5 * 60000;
const env = readProductionEnv();
const certsDir = join(root, 'certs');

async function main() {
  if (!env.MAX_BOT_TOKEN) throw new Error('В .env.production не задан MAX_BOT_TOKEN');
  if (process.argv.includes('--test')) {
    const send = maxSender(env, certsDir);
    if (!send) throw new Error('В .env.production не задан MAX_CHAT_ID');
    await send('Usage Stats: проверка связи. Сюда будет приходить отчёт.');
    return console.log('✔ Проверочное сообщение отправлено');
  }

  const max = createMaxClient({ token: env.MAX_BOT_TOKEN, certs: loadCerts(certsDir) });
  const me = await max.me();
  console.log(`Бот: ${me.first_name || me.name || ''} ${me.username ? `@${me.username}` : ''}`);
  console.log('Добавьте бота в чат и сделайте администратором, затем напишите в чат любое сообщение. Жду 5 минут…');
  const seen = new Set();
  let marker;
  for (const end = Date.now() + WAIT_MS; Date.now() < end && !seen.size; ) {
    const res = await max.updates(marker);
    marker = res.marker ?? marker;
    for (const u of res.updates ?? []) {
      const id = u.chat_id ?? u.message?.recipient?.chat_id;
      if (id == null || u.update_type === 'bot_removed' || seen.has(id)) continue;
      seen.add(id);
      const type = u.message?.recipient?.chat_type ?? (u.update_type === 'bot_started' ? 'dialog' : 'chat');
      console.log(`MAX_CHAT_ID=${id}   (${type === 'dialog' ? 'личный диалог с ботом' : 'чат'})`);
    }
  }
  console.log(seen.size ? 'Впишите нужную строку в .env.production.' : 'Событий не было. Проверьте, что бот — администратор чата, и запустите ещё раз.');
}

main().then(() => process.exit(0), (e) => {
  console.error(e.message);
  process.exit(1);
});
