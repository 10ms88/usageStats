// Приложение целиком: API (/api/*) + статика фронтенда (public/) с SPA-фолбэком.
// Используется и в Cloud Function (src/yandex/handler.js), и в локальном сервере (src/server.js).

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { createApi } from './api.js';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

/** Читает все файлы публичной папки в память (их мало и они маленькие). */
function loadStatic(dir) {
  const files = new Map();
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else {
        const body = readFileSync(full);
        const ext = name.slice(name.lastIndexOf('.'));
        files.set('/' + relative(dir, full).split(sep).join('/'), {
          body,
          type: TYPES[ext] || 'application/octet-stream',
          etag: `"${createHash('sha1').update(body).digest('base64url').slice(0, 20)}"`,
        });
      }
    }
  };
  walk(dir);
  return files;
}

function serveStatic(files, request) {
  const url = new URL(request.url);
  let path = decodeURIComponent(url.pathname);
  if (path === '/') path = '/index.html';
  // SPA: неизвестные пути без расширения отдаём как index.html
  const file = files.get(path) || (!/\.[a-z0-9]+$/i.test(path) ? files.get('/index.html') : null);
  if (!file || (request.method !== 'GET' && request.method !== 'HEAD')) {
    return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  // Браузер всегда перепроверяет файлы (по ETag), чтобы после деплоя не работать со старой версией.
  const headers = { 'Content-Type': file.type, ETag: file.etag, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' };
  if (request.headers.get('If-None-Match') === file.etag) return new Response(null, { status: 304, headers });
  return new Response(request.method === 'HEAD' ? null : file.body, { status: 200, headers });
}

/** Возвращает обработчик (Request) => Promise<Response>. */
export function createApp({ store, config, publicDir }) {
  const api = createApi({ store, config });
  const files = loadStatic(publicDir);
  return async (request) => {
    const { pathname } = new URL(request.url);
    if (pathname === '/api' || pathname.startsWith('/api/')) return api(request);
    return serveStatic(files, request);
  };
}
