// Деплой в Yandex Cloud: npm run deploy:yandex   (по образцу scripts/deploy-yandex.mjs из costs)
// Требуется: установленный и настроенный yc CLI (`yc init`), файл .env.production с секретами:
//   PARENT_PASSWORD=...  пароль родителя для веб-страницы
//   SESSION_SECRET=...   не короче 16 символов
//   REPORT_TZ=...        необязательно, по умолчанию Europe/Moscow
//   MAX_BOT_TOKEN=...    необязательно: бот MAX для вечернего отчёта
//   MAX_CHAT_ID=...      id чата для отчёта (узнать: npm run max:chats), или MAX_USER_ID=...
//   MAX_REPORT_TIME=...  время вечернего отчёта, по умолчанию 21:00 (по REPORT_TZ)
// Скрипт идемпотентный: создаёт недостающие ресурсы и обновляет существующие.
//   1. сервисный аккаунт parents-control-sa (ydb.editor, functions.functionInvoker, storage.uploader)
//   2. serverless YDB parents-control + схема таблиц
//   3. бакет parents-control-backup-<каталог> для резервных копий и сборок агента
//      (если есть Go, агент собирается заново и кладётся туда для автообновления)
//   4. Cloud Function usage-stats (новая версия кода)
//   5. таймер parents-control-nightly: копия данных и очистка старых снимков каждую ночь
//   5а. таймер parents-control-evening: отчёт за день в чат MAX (если задан MAX_BOT_TOKEN)
//   6. API Gateway parents-control (/ и /{proxy+} → функция)
//   Функция ограничена 2 экземплярами и 10 одновременными запросами на зону (потолок расходов при наплыве).

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { agentKey } from '../src/core/update.js';
import { yc, ycFind, NAME, SA_NAME, FUNCTION_NAME, LEGACY_FUNCTION_NAME, connectCloudYdb } from './yc.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const step = (s) => console.log(`\n▶ ${s}`);
const SCALING = { instances: 2, requests: 10 };

// ---------- секреты ----------
const envFile = join(root, '.env.production');
if (!existsSync(envFile)) {
  console.error('Нет файла .env.production. Создайте его с PARENT_PASSWORD и SESSION_SECRET.');
  process.exit(1);
}
const secrets = {};
for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
  if (m) secrets[m[1]] = m[2];
}
for (const k of ['PARENT_PASSWORD', 'SESSION_SECRET']) {
  if (!secrets[k]) throw new Error(`В .env.production не задан ${k}`);
  // yc передаёт переменные списком key=value через запятую
  if (/[,"'\s]/.test(secrets[k])) throw new Error(`${k}: не используйте запятые, кавычки и пробелы`);
}
if (secrets.SESSION_SECRET.length < 16) throw new Error('SESSION_SECRET должен быть не короче 16 символов');
if (secrets.PARENT_PASSWORD.length < 8) throw new Error('PARENT_PASSWORD должен быть не короче 8 символов');
const reportTz = secrets.REPORT_TZ || 'Europe/Moscow';
try {
  new Intl.DateTimeFormat('ru', { timeZone: reportTz });
} catch {
  throw new Error(`REPORT_TZ: неизвестный часовой пояс ${reportTz}`);
}

// ---------- бот MAX ----------
const maxEnv = {};
let eveningCron = null;
if (secrets.MAX_BOT_TOKEN) {
  if (/[,"'\s]/.test(secrets.MAX_BOT_TOKEN)) throw new Error('MAX_BOT_TOKEN: не используйте запятые, кавычки и пробелы');
  const id = (k) => secrets[k] && (/^-?\d{1,19}$/.test(secrets[k]) ? secrets[k] : (() => { throw new Error(`${k}: нужен числовой id`); })());
  const chat = id('MAX_CHAT_ID');
  const user = id('MAX_USER_ID');
  if (!chat && !user) throw new Error('Задан MAX_BOT_TOKEN, но нет MAX_CHAT_ID (или MAX_USER_ID). Узнать id: npm run max:chats');
  Object.assign(maxEnv, { MAX_BOT_TOKEN: secrets.MAX_BOT_TOKEN }, chat ? { MAX_CHAT_ID: chat } : { MAX_USER_ID: user });
  const m = (secrets.MAX_REPORT_TIME || '21:00').match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!m) throw new Error('MAX_REPORT_TIME в формате ЧЧ:ММ');
  // таймер работает по UTC: переводим местное время по текущему сдвигу пояса
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: reportTz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date('2026-01-15T12:00:00Z')).map((p) => [p.type, Number(p.value)]));
  const offset = parts.hour * 60 + parts.minute - 12 * 60;
  const utc = (((Number(m[1]) * 60 + Number(m[2]) - offset) % 1440) + 1440) % 1440;
  eveningCron = `${utc % 60} ${Math.floor(utc / 60)} ? * * *`;
}

// ---------- каталог ----------
step('Каталог Yandex Cloud');
const folderId = process.env.YC_FOLDER_ID || yc(['config', 'get', 'folder-id'], { json: false });
if (!folderId) throw new Error('Не задан каталог: выполните `yc init` или задайте YC_FOLDER_ID');
console.log('folder-id:', folderId);

// ---------- сервисный аккаунт ----------
step(`Сервисный аккаунт ${SA_NAME}`);
let sa = ycFind(['iam', 'service-account', 'get', '--name', SA_NAME]);
if (!sa) sa = yc(['iam', 'service-account', 'create', '--name', SA_NAME, '--description', 'parents-control: функция и API Gateway']);
console.log('id:', sa.id);
for (const role of ['ydb.editor', 'functions.functionInvoker', 'storage.uploader', 'storage.viewer']) {
  try {
    yc(['resource-manager', 'folder', 'add-access-binding', folderId, '--role', role, '--subject', `serviceAccount:${sa.id}`], { json: false });
    console.log('роль выдана:', role);
  } catch (e) {
    if (!/already|exists/i.test(e.stderr || '')) throw e;
    console.log('роль уже есть:', role);
  }
}

// ---------- YDB ----------
step(`Serverless YDB ${NAME}`);
let db = ycFind(['ydb', 'database', 'get', '--name', NAME]);
if (!db) {
  console.log('создаю (1–2 минуты)...');
  db = yc(['ydb', 'database', 'create', '--name', NAME, '--serverless']);
}
// endpoint вида grpcs://host:2135/?database=/ru-central1/... → путь вместо параметра,
// чтобы в переменной окружения не было «=» (yc разбирает список key=value)
const ep = new URL(db.endpoint);
const connectionString = `${ep.protocol}//${ep.host}${ep.searchParams.get('database') || ep.pathname}`;
console.log('connection:', connectionString);

step('Схема таблиц');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// только что созданная база несколько минут отвечает UNAVAILABLE — ждём и повторяем
for (let attempt = 1; ; attempt++) {
  let store;
  try {
    while (yc(['ydb', 'database', 'get', '--id', db.id]).status !== 'RUNNING') await sleep(5000);
    store = await connectCloudYdb(connectionString);
    await store.ensureSchema();
    await store.close();
    break;
  } catch (e) {
    await store?.close().catch(() => {});
    if (attempt >= 20 || !/UNAVAILABLE|Unavailable|OVERLOADED/.test(String(e))) throw e;
    console.log(`база ещё не готова, жду... (${attempt})`);
    await sleep(15000);
  }
}
console.log('таблицы на месте');

// ---------- бакет для резервных копий ----------
const backupBucket = `${NAME}-backup-${folderId}`;
step(`Бакет резервных копий ${backupBucket}`);
if (ycFind(['storage', 'bucket', 'get', '--name', backupBucket])) console.log('уже есть');
else {
  yc(['storage', 'bucket', 'create', '--name', backupBucket, '--default-storage-class', 'standard']);
  console.log('создан (закрытый, доступ только по IAM)');
}

// ---------- сборка агента для автообновления ----------
step('Сборка агента для автообновления');
const agentDir = join(root, '..', 'agent');
const agentExe = join(agentDir, 'bin', 'usagestats.exe');
const agentEnv = {};
try {
  execFileSync('go', ['version'], { stdio: 'ignore' });
  execFileSync('cmd', ['/c', join(agentDir, 'build.cmd')], { cwd: agentDir, stdio: 'inherit' });
} catch {
  console.log('Go не найден или сборка не удалась: беру готовый agent\\bin\\usagestats.exe, если он есть');
}
let agentVersion = null;
try {
  agentVersion = execFileSync(agentExe, ['version'], { encoding: 'utf8' }).trim();
} catch {
  console.log('нет сборки агента 0.4.0+ — автообновление агента не включено');
}
if (/^\d+\.\d+\.\d+$/.test(agentVersion || '')) {
  const bytes = readFileSync(agentExe);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const key = agentKey(agentVersion);
  const res = await fetch(`https://storage.yandexcloud.net/${backupBucket}/${key}`, {
    method: 'PUT',
    headers: { 'X-YaCloud-SubjectToken': yc(['iam', 'create-token'], { json: false }), 'Content-Type': 'application/octet-stream' },
    body: bytes,
  });
  if (!res.ok) throw new Error(`загрузка агента в Object Storage: ${res.status} ${await res.text()}`);
  Object.assign(agentEnv, { AGENT_VERSION: agentVersion, AGENT_SHA256: sha256, AGENT_SIZE: String(bytes.length) });
  console.log(`агент ${agentVersion}: ${key}, ${bytes.length} байт, sha256 ${sha256}`);
}

// ---------- сборка и функция ----------
step('Сборка функции');
execFileSync(process.execPath, [join(root, 'scripts', 'build-yandex.mjs')], { stdio: 'inherit' });

step(`Cloud Function ${FUNCTION_NAME}`);
let fn = ycFind(['serverless', 'function', 'get', '--name', FUNCTION_NAME]);
if (!fn) fn = yc(['serverless', 'function', 'create', '--name', FUNCTION_NAME]);
console.log('id:', fn.id);
const env = {
  YDB_CONNECTION_STRING: connectionString,
  PARENT_PASSWORD: secrets.PARENT_PASSWORD,
  SESSION_SECRET: secrets.SESSION_SECRET,
  REPORT_TZ: reportTz,
  BACKUP_BUCKET: backupBucket,
  ...agentEnv,
  ...maxEnv,
};
const version = yc([
  'serverless', 'function', 'version', 'create',
  '--function-id', fn.id,
  '--runtime', 'nodejs22',
  '--entrypoint', 'index.handler',
  '--memory', '256m',
  '--execution-timeout', '30s',
  '--service-account-id', sa.id,
  '--source-path', join(root, 'dist', 'function'),
  '--environment', Object.entries(env).map(([k, v]) => `${k}=${v}`).join(','),
]);
console.log('версия:', version.id);

// Потолок расходов при наплыве запросов: не больше 2 экземпляров функции и 10 одновременных
// запросов на зону. Лишние запросы получают 429 и не выполняются. Одному компьютеру нужен
// 1 запрос в 5 минут, странице родителя — несколько одновременных.
step('Ограничение масштабирования функции');
yc([
  'serverless', 'function', 'set-scaling-policy',
  '--id', fn.id,
  '--tag', '$latest',
  '--zone-instances-limit', String(SCALING.instances),
  '--zone-requests-limit', String(SCALING.requests),
]);
console.log(`экземпляров на зону: ${SCALING.instances}, одновременных запросов на зону: ${SCALING.requests}`);

// ---------- ночной таймер ----------
const TRIGGER = `${NAME}-nightly`;
step(`Таймер ${TRIGGER} (каждый день в 03:00 по Москве)`);
const trigger = ycFind(['serverless', 'trigger', 'get', '--name', TRIGGER]);
const triggerFn = trigger?.rule?.timer?.invoke_function_with_retry?.function_id ?? trigger?.rule?.timer?.invoke_function?.function_id;
if (trigger && triggerFn === fn.id) console.log('уже есть');
else {
  if (trigger) {
    console.log(`вызывает другую функцию (${triggerFn}), пересоздаю`);
    yc(['serverless', 'trigger', 'delete', '--name', TRIGGER]);
  }
  yc([
    'serverless', 'trigger', 'create', 'timer',
    '--name', TRIGGER,
    '--cron-expression', '0 0 ? * * *', // 00:00 UTC
    '--invoke-function-id', fn.id,
    '--invoke-function-service-account-id', sa.id,
    '--retry-attempts', '3',
    '--retry-interval', '60s',
  ]);
  console.log('создан');
}

// ---------- вечерний отчёт в MAX ----------
const EVENING = `${NAME}-evening`;
const evening = ycFind(['serverless', 'trigger', 'get', '--name', EVENING]);
if (eveningCron) {
  step(`Таймер ${EVENING}: отчёт в MAX в ${secrets.MAX_REPORT_TIME || '21:00'} (${reportTz})`);
  const t = evening?.rule?.timer;
  const tFn = t?.invoke_function_with_retry?.function_id ?? t?.invoke_function?.function_id;
  if (evening && tFn === fn.id && t?.cron_expression === eveningCron && t?.payload === 'evening') console.log('уже есть');
  else {
    if (evening) yc(['serverless', 'trigger', 'delete', '--name', EVENING]);
    yc([
      'serverless', 'trigger', 'create', 'timer',
      '--name', EVENING,
      '--cron-expression', eveningCron,
      '--payload', 'evening',
      '--invoke-function-id', fn.id,
      '--invoke-function-service-account-id', sa.id,
      '--retry-attempts', '2',
      '--retry-interval', '60s',
    ]);
    console.log(evening ? 'пересоздан' : 'создан', `(cron UTC: ${eveningCron})`);
  }
} else if (evening) {
  step(`Таймер ${EVENING}`);
  yc(['serverless', 'trigger', 'delete', '--name', EVENING]);
  console.log('удалён: в .env.production нет MAX_BOT_TOKEN');
}

// ---------- API Gateway ----------
step(`API Gateway ${NAME}`);
const integration = `      x-yc-apigateway-integration:
        type: cloud_functions
        function_id: ${fn.id}
        service_account_id: ${sa.id}
        payload_format_version: "1.0"`;
const spec = `openapi: 3.0.0
info:
  title: ${NAME}
  version: 1.0.0
paths:
  /:
    x-yc-apigateway-any-method:
${integration}
  /{proxy+}:
    x-yc-apigateway-any-method:
      parameters:
        - name: proxy
          in: path
          required: false
          schema:
            type: string
${integration}
`;
mkdirSync(join(root, 'dist'), { recursive: true });
const specPath = join(root, 'dist', 'api-gateway.yaml');
writeFileSync(specPath, spec);
let gw = ycFind(['serverless', 'api-gateway', 'get', '--name', NAME]);
gw = gw
  ? yc(['serverless', 'api-gateway', 'update', '--id', gw.id, '--spec', specPath])
  : yc(['serverless', 'api-gateway', 'create', '--name', NAME, '--spec', specPath]);

// Лишняя функция со старым именем: шлюз и таймер уже смотрят на новую, поэтому удаляем.
const legacy = ycFind(['serverless', 'function', 'get', '--name', LEGACY_FUNCTION_NAME]);
if (legacy && legacy.id !== fn.id) {
  step(`Удаляю лишнюю функцию ${LEGACY_FUNCTION_NAME}`);
  yc(['serverless', 'function', 'delete', '--id', legacy.id]);
  console.log('удалена:', legacy.id);
}

console.log(`\n✔ Готово: https://${gw.domain}`);
console.log('Этот адрес укажите агенту при установке: usagestats.exe install -server https://' + gw.domain + ' -code <код>');
process.exit(0);
