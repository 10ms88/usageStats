// Сборка Cloud Function: node scripts/build-yandex.mjs
// Результат: dist/function/index.js (CommonJS, все зависимости внутри) + dist/function/public/ + certs/ (сертификат для MAX, если есть)
// Обработчик функции: index.handler, рантайм nodejs22. Скрипт взят из проекта costs.

import { build } from 'esbuild';
import { cpSync, existsSync, rmSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'dist', 'function');

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  entryPoints: [join(root, 'src', 'yandex', 'handler.js')],
  outfile: join(out, 'index.js'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  minify: true,
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'warning',
  logOverride: { 'empty-import-meta': 'silent' }, // в CJS используем __dirname, import.meta не нужен
});

cpSync(join(root, 'public'), join(out, 'public'), { recursive: true });
if (existsSync(join(root, 'certs'))) cpSync(join(root, 'certs'), join(out, 'certs'), { recursive: true });
// Локально корневой package.json объявляет "type": "module"; этот файл (вне архива функции)
// говорит Node, что бандл в dist/ — CommonJS. В облаке архив содержит только dist/function/.
writeFileSync(join(root, 'dist', 'package.json'), '{ "type": "commonjs" }\n');

const kb = (f) => Math.round(statSync(f).size / 1024);
console.log(`Собрано: dist/function/index.js (${kb(join(out, 'index.js'))} КБ) + public/`);
