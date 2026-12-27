// Локальный сервер разработки: node src/server.js
// Хранилище: YDB, если задан YDB_CONNECTION_STRING (например, локальная YDB в Docker),
// иначе — в памяти (данные пропадают при перезапуске).
//
// Пароль и секрет берутся из переменных окружения или файла .env.local:
//   PARENT_PASSWORD, SESSION_SECRET, REPORT_TZ, PORT (по умолчанию 8788),
//   MAX_BOT_TOKEN и MAX_CHAT_ID — для кнопки «Отправить в MAX»

import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { createApp } from './core/app.js';
import { maxSender } from './core/max.js';
import { createMemoryStore } from './store/memory.js';
import { CLIENT_IP_HEADER } from './core/ratelimit.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const envFile = join(root, '.env.local');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

let store;
if (process.env.YDB_CONNECTION_STRING) {
  const { createYdbStore } = await import('./store/ydb.js');
  store = await createYdbStore({ connectionString: process.env.YDB_CONNECTION_STRING });
  await store.ensureSchema();
  console.log('Хранилище: YDB', process.env.YDB_CONNECTION_STRING);
} else {
  store = createMemoryStore();
  console.log('Хранилище: в памяти');
}

// AGENT_FILE — путь к сборке агента для проверки автообновления локально
const agentFile = process.env.AGENT_FILE
  ? async (key, offset, length) => readFileSync(process.env.AGENT_FILE).subarray(offset, offset + length)
  : undefined;
const app = createApp({ store, config: process.env, publicDir: join(root, 'public'), agentFile, sendToMax: maxSender(process.env, join(root, 'certs')) });
const port = Number(process.env.PORT || 8788);

createServer(async (req, res) => {
  try {
    const url = `http://${req.headers.host || `localhost:${port}`}${req.url}`;
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const headers = new Headers(Object.entries(req.headers).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]])));
    headers.set(CLIENT_IP_HEADER, req.socket.remoteAddress || '');
    const request = new Request(url, {
      method: req.method,
      headers,
      body: hasBody ? Readable.toWeb(req) : undefined,
      duplex: hasBody ? 'half' : undefined,
    });
    const response = await app(request);
    const out = Object.fromEntries(response.headers);
    const cookies = response.headers.getSetCookie();
    if (cookies.length) out['set-cookie'] = cookies;
    res.writeHead(response.status, out);
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e) {
    console.error(e);
    res.writeHead(500).end('Internal error');
  }
}).listen(port, () => console.log(`Usage Stats: http://localhost:${port}`));
