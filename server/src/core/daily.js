// Ежедневный отчёт в чат MAX: текст отчёта по каждому компьютеру одним сообщением.

import { buildReport } from './report.js';
import { localDay, tzOffsetMinutes, isHHMM } from './time.js';

export const DEFAULT_REPORT_TIME = '22:00';
/** Содержимое таймера вечернего отчёта: по нему функция отличает его от ночного. */
export const REPORT_PAYLOAD = 'daily-report';

/** За какой день отчёт: после полудня — за сегодня, до полудня — за вчера (уже полный). */
export const reportDay = (now, tz) => localDay(now - 12 * 3600000, tz);

/** Отправляет отчёт. false — компьютеров нет, отправлять нечего. */
export async function sendDailyReport(store, send, now, tz) {
  const day = reportDay(now, tz);
  const devices = (await store.listDevices()).sort((a, b) => a.created_at.localeCompare(b.created_at));
  if (!devices.length) return false;
  const reports = await Promise.all(devices.map((d) => buildReport(store, d, day, tz)));
  await send(reports.map((r) => r.text).join('\n\n'));
  return true;
}

/** Местное «ЧЧ:ММ» → cron таймера Yandex Cloud (время в нём всегда UTC). */
export function reportCron(hhmm, tz, now = Date.now()) {
  if (!isHHMM(hhmm)) throw new Error('MAX_REPORT_TIME: время в формате ЧЧ:ММ');
  const [h, m] = hhmm.split(':').map(Number);
  const utc = (((h * 60 + m - tzOffsetMinutes(now, tz)) % 1440) + 1440) % 1440;
  return `${utc % 60} ${Math.floor(utc / 60)} ? * * *`;
}
