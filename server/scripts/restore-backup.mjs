// Восстановление данных из резервной копии: npm run restore -- <файл.json> [--local]
//   файл — копия из бакета parents-control-backup-<каталог> (backups/ГГГГ-ММ-ДД.json)
//          или скачанная кнопкой «Скачать копию» на странице родителя.
//   --local — в локальную YDB (Docker, grpc://localhost:2136/local) вместо облачной.
// Пишет только в пустую базу: если данные уже есть, скрипт откажется работать.

import { readFileSync } from 'node:fs';
import { getYdbDatabase, connectCloudYdb } from './yc.mjs';
import { createYdbStore } from '../src/store/ydb.js';
import { importBackup, validateBackup, backupCounts } from '../src/core/backup.js';

const args = process.argv.slice(2);
const LOCAL = args.includes('--local');
const file = args.find((a) => !a.startsWith('--'));
if (!file) {
  console.error('Укажите файл копии: npm run restore -- backups/2026-11-28.json [--local]');
  process.exit(1);
}

const data = validateBackup(JSON.parse(readFileSync(file, 'utf8')));
const expected = backupCounts(data);
console.log(`Копия от ${data.created_at} UTC:`, expected);

let store;
if (LOCAL) store = await createYdbStore({ connectionString: 'grpc://localhost:2136/local' });
else {
  const ep = new URL(getYdbDatabase().endpoint);
  store = await connectCloudYdb(`${ep.protocol}//${ep.host}${ep.searchParams.get('database') || ep.pathname}`);
}

try {
  await store.ensureSchema();
  const got = await importBackup(store, data);
  let ok = true;
  for (const [t, n] of Object.entries(got)) {
    const same = n === expected[t];
    ok &&= same;
    console.log(`  ${same ? 'OK  ' : 'FAIL'} ${t}: ${expected[t]} → ${n}`);
  }
  console.log(ok ? '\n✔ Данные восстановлены' : '\n✖ Расхождение в количестве строк');
  process.exitCode = ok ? 0 : 1;
} catch (e) {
  console.error(`Отказ: ${e.message}`);
  process.exitCode = 1;
} finally {
  await store.close();
}
process.exit();
