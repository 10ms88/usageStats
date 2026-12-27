// Отправка сообщений в мессенджер MAX через бота (https://dev.max.ru/docs-api).
//
// Настройки: MAX_BOT_TOKEN — токен бота, MAX_CHAT_ID — чат, куда слать отчёт.
// Серверы MAX используют сертификат Минцифры, которого нет в списке доверенных Node.js. Файл сертификата
// с Госуслуг кладётся в папку certs/. Доверие действует только для запросов к MAX: сертификат передаётся
// в сам запрос, остальные соединения сервера (база, хранилище) его не принимают.

import { request as httpsRequest } from 'node:https';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { X509Certificate } from 'node:crypto';

export const MAX_API = 'https://platform-api2.max.ru';
/** Наибольшая длина текста одного сообщения. */
export const MAX_TEXT = 4000;
const TIMEOUT_MS = 10_000;
const PAUSE_MS = 600; // MAX принимает не больше двух сообщений в секунду в один чат

/** Сертификаты из папки (.crt, .cer, .pem; PEM или DER) в виде PEM. Нет папки или файлов — пустой список. */
export function loadCerts(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /\.(crt|cer|pem)$/i.test(name))
    .map((name) => {
      const raw = readFileSync(join(dir, name));
      if (raw.includes('-----BEGIN CERTIFICATE-----')) return raw.toString('utf8');
      try {
        return new X509Certificate(raw).toString();
      } catch {
        throw new Error(`certs/${name}: это не сертификат`);
      }
    });
}

/** Делит длинный текст на сообщения по границам строк. */
export function splitText(text, max = MAX_TEXT) {
  const parts = [];
  let rest = text.trim();
  while (rest.length > max) {
    const nl = rest.lastIndexOf('\n', max);
    const cut = nl > 0 ? nl : max;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

const TLS_ERRORS = /^(UNABLE_TO_|SELF_SIGNED_|DEPTH_ZERO_|CERT_)/;
const HINTS = {
  401: 'неверный токен бота (MAX_BOT_TOKEN)',
  403: 'у бота нет доступа к чату: добавьте его в чат и сделайте администратором',
  404: 'чат не найден, проверьте MAX_CHAT_ID',
};

/** Клиент API бота. certs — дополнительные доверенные сертификаты (PEM). */
export function createMaxClient({ token, certs = [], baseUrl = MAX_API, timeoutMs = TIMEOUT_MS }) {
  function call(method, path, { params = {}, body, timeout = timeoutMs } = {}) {
    const url = new URL(path, baseUrl);
    for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, String(v));
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    return new Promise((resolve, reject) => {
      const fail = (e) =>
        reject(new Error(TLS_ERRORS.test(e.code || '')
          ? 'MAX: сертификату сервера нет доверия, положите сертификат Минцифры в server/certs/'
          : `MAX не отвечает: ${e.message || e.code}`));
      const req = httpsRequest(url, {
        method,
        ca: [...rootCertificates, ...certs],
        signal: AbortSignal.timeout(timeout),
        headers: { Authorization: token, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) },
      }, (res) => {
        const chunks = [];
        res.on('error', fail);
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch { /* не JSON: ниже покажем код ответа */ }
          if (res.statusCode === 200 && json) return resolve(json);
          const detail = HINTS[res.statusCode] ?? json?.message ?? json?.code ?? raw.slice(0, 200);
          reject(new Error(`MAX ответил ${res.statusCode}: ${detail}`));
        });
      });
      req.on('error', fail);
      req.end(data);
    });
  }

  return {
    me: () => call('GET', '/me'),
    /** Новые события бота; timeoutSec — сколько сервер ждёт событие. */
    updates: (marker, timeoutSec = 30) =>
      call('GET', '/updates', { params: { marker, timeout: timeoutSec }, timeout: (timeoutSec + 10) * 1000 }),
    async send(chatId, text) {
      for (const [i, part] of splitText(text).entries()) {
        if (i) await new Promise((r) => setTimeout(r, PAUSE_MS));
        await call('POST', '/messages', { params: { chat_id: chatId }, body: { text: part } });
      }
    },
  };
}

/** Функция отправки текста в чат из настроек; null, если MAX не настроен. */
export function maxSender(config, certsDir) {
  if (!config.MAX_BOT_TOKEN || !config.MAX_CHAT_ID) return null;
  const client = createMaxClient({ token: config.MAX_BOT_TOKEN, certs: loadCerts(certsDir) });
  return (text) => client.send(config.MAX_CHAT_ID, text);
}
