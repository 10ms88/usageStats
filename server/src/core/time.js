// Время: в базе — строки «ГГГГ-ММ-ДД ЧЧ:ММ:СС» в UTC (как в costs), отчёты — по местному дню родителя.

const pad = (n) => String(n).padStart(2, '0');

/** Date → «ГГГГ-ММ-ДД ЧЧ:ММ:СС» (UTC). */
export const toUtc = (d) => new Date(d).toISOString().slice(0, 19).replace('T', ' ');

/** «ГГГГ-ММ-ДД ЧЧ:ММ:СС» (UTC) → миллисекунды. */
export const fromUtc = (s) => Date.parse(s.replace(' ', 'T') + 'Z');

export const nowUtc = () => toUtc(Date.now());

/** Сдвиг часового пояса tz относительно UTC в минутах для момента ms. */
export function tzOffsetMinutes(ms, tz) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000);
}

/** Местная дата «ГГГГ-ММ-ДД» для момента ms. */
export function localDay(ms, tz) {
  const d = new Date(ms + tzOffsetMinutes(ms, tz) * 60000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** Момент (мс UTC) для местных даты и времени «ЧЧ:ММ». */
export function localToMs(day, hhmm, tz) {
  const [y, m, d] = day.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  // два шага: сдвиг мог смениться между guess и результатом (переход на летнее время)
  let ms = guess - tzOffsetMinutes(guess, tz) * 60000;
  ms = guess - tzOffsetMinutes(ms, tz) * 60000;
  return ms;
}

/** Границы местного дня [start, end) в мс UTC. */
export function dayBounds(day, tz) {
  const start = localToMs(day, '00:00', tz);
  const [y, m, d] = day.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  const nextDay = `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;
  return { start, end: localToMs(nextDay, '00:00', tz) };
}

/** Местное «ЧЧ:ММ» для момента ms. */
export function localHHMM(ms, tz) {
  const d = new Date(ms + tzOffsetMinutes(ms, tz) * 60000);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));
export const isHHMM = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);

/** «2 ч 35 мин», «40 мин». */
export function formatMinutes(min) {
  const m = Math.round(min);
  if (m < 60) return `${m} мин`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} ч ${m % 60} мин` : `${h} ч`;
}

const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
export const formatDay = (day) => {
  const [, m, d] = day.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]}`;
};

// ---------- интервалы [from, to) в мс ----------

/** Объединяет пересекающиеся интервалы. */
export function mergeIntervals(list) {
  const sorted = list.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

export const clip = ([a, b], [lo, hi]) => [Math.max(a, lo), Math.min(b, hi)];
export const totalMinutes = (list) => mergeIntervals(list).reduce((s, [a, b]) => s + (b - a), 0) / 60000;
