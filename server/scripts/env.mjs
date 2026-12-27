// Настройки деплоя из .env.production.

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export function readProductionEnv() {
  const file = join(root, '.env.production');
  if (!existsSync(file)) {
    console.error('Нет файла .env.production. Создайте его с PARENT_PASSWORD и SESSION_SECRET.');
    process.exit(1);
  }
  const env = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}
