// Общие помощники для скриптов, работающих с Yandex Cloud через CLI `yc`.

import { execFileSync } from 'node:child_process';
import { AccessTokenCredentialsProvider } from '@ydbjs/auth/access-token';
import { createYdbStore } from '../src/store/ydb.js';

export const NAME = 'parents-control';
export const SA_NAME = 'parents-control-sa';
// Функция названа по проекту. База, бакет, шлюз и таймер сохранили старые имена: переименование базы означало бы новую базу.
export const FUNCTION_NAME = 'usage-stats';
export const LEGACY_FUNCTION_NAME = 'parents-control';

/** Запускает yc и возвращает разобранный JSON (или текст при json: false). */
export function yc(args, { json = true } = {}) {
  try {
    const out = execFileSync('yc', json ? [...args, '--format', 'json'] : args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
    });
    return json ? JSON.parse(out || 'null') : out.trim();
  } catch (e) {
    if (e.code === 'ENOENT') {
      throw new Error('Не найден yc CLI. Установите его и выполните `yc init`: https://yandex.cloud/ru/docs/cli/quickstart');
    }
    const msg = (e.stderr || e.message || '').toString().trim();
    const err = new Error(`yc ${args.slice(0, 4).join(' ')}: ${msg}`);
    err.stderr = msg;
    throw err;
  }
}

/** Как yc(), но возвращает null, если ресурс не найден. */
export function ycFind(args) {
  try {
    return yc(args);
  } catch (e) {
    if (/not found|NotFound|NOT_FOUND|не найден/i.test(e.stderr || '')) return null;
    throw e;
  }
}

export function getYdbDatabase() {
  const db = ycFind(['ydb', 'database', 'get', '--name', NAME]);
  if (!db) throw new Error(`База YDB «${NAME}» не найдена. Сначала выполните деплой: npm run deploy:yandex`);
  return db;
}

/** Подключение к облачной YDB от имени текущего пользователя yc (IAM-токен). */
export async function connectCloudYdb(endpoint) {
  const token = yc(['iam', 'create-token'], { json: false });
  return createYdbStore({ connectionString: endpoint, credentialsProvider: new AccessTokenCredentialsProvider({ token }) });
}
