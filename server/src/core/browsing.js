// Браузеры: время по вкладкам (заголовкам окна) и поисковые запросы, которые видны в заголовке страницы выдачи.
// Агент 0.5.0 присылает время по каждому заголовку (processes[].titles), агенты 0.2–0.4 — только заголовок
// последнего активного окна: тогда всё активное время процесса за снимок относится к нему.

/** Хвосты, которые браузер дописывает к заголовку страницы. */
const BROWSER_SUFFIX =
  /\s+[-—–]\s+(Яндекс[ .]?Браузер|Yandex[ .]?Browser|Google Chrome|Chromium|Mozilla Firefox|Firefox|Opera( GX)?|Brave|Vivaldi|(Личный|Рабочий|Personal|Work|Профиль \d+|Profile \d+)?:?\s*Microsoft[  ]Edge|Microsoft[  ]Edge)$/i;

/** Убирает хвост браузера и счётчик уведомлений «(3) ». */
export function normalizeTitle(title) {
  let t = String(title ?? '').trim();
  for (let i = 0; i < 2; i++) t = t.replace(BROWSER_SUFFIX, '').trim();
  t = t.replace(/^\(\d+\+?\)\s+/, '');
  return t.slice(0, 512);
}

// Заголовки страниц выдачи: «котики — Яндекс: нашлось 3 млн результатов», «котики - Поиск в Google» …
const SEARCH_PATTERNS = [
  { engine: 'Яндекс', re: /^(.+?)\s+[—–-]\s+(?:Яндекс|Yandex)(?::\s.*)?$/i },
  { engine: 'Яндекс', re: /^(.+?)\s+[—–-]\s+Поиск в Яндексе$/i },
  { engine: 'Яндекс Картинки', re: /^(.+?)(?::\s[^—–]*)?\s+[—–-]\s+(?:Яндекс[  ]Картинки|Yandex[  ]Images)$/i },
  { engine: 'Яндекс Видео', re: /^(.+?)(?::\s[^—–]*)?\s+[—–-]\s+(?:Яндекс[  ]Видео|Yandex[  ]Video)$/i },
  { engine: 'Google', re: /^(.+?)\s+[—–-]\s+(?:Поиск в Google|Google Search|Google Поиск)$/i },
  { engine: 'Bing', re: /^(.+?)\s+[—–-]\s+Bing$/i },
  { engine: 'DuckDuckGo', re: /^(.+?)\s+(?:at|в)\s+DuckDuckGo$/i },
];

/** Поисковый запрос из заголовка страницы выдачи или null. */
export function searchQuery(title) {
  const t = normalizeTitle(title);
  for (const { engine, re } of SEARCH_PATTERNS) {
    const m = re.exec(t);
    if (m && m[1].trim()) return { engine, query: m[1].trim() };
  }
  return null;
}

/**
 * Время по вкладкам из снимка: [{ app_id, title, seconds }] для программ из категории «Браузеры».
 * isBrowser(appId) — категория программы.
 */
export function pageTimes(snap, isBrowser) {
  const acc = new Map();
  const add = (appId, title, seconds) => {
    const t = normalizeTitle(title);
    if (!t || !(seconds > 0)) return;
    const k = `${appId}\n${t}`;
    const cur = acc.get(k);
    if (cur) cur.seconds += seconds;
    else acc.set(k, { app_id: appId, title: t, seconds });
  };
  for (const p of snap.processes) {
    const appId = p.name.toLowerCase();
    if (!isBrowser(appId)) continue;
    if (p.titles?.length) for (const t of p.titles) add(appId, t.title, t.seconds);
    else if (p.window_title && p.foreground_seconds) add(appId, p.window_title, p.foreground_seconds);
  }
  return [...acc.values()];
}

/** Складывает время вкладок снимка с уже записанным за день. Возвращает изменённые строки. */
export function mergePageTimes({ deviceId, day, at, existing, entries }) {
  const byKey = new Map(existing.map((r) => [`${r.app_id}\n${r.title}`, r]));
  return entries.map((e) => {
    const r = byKey.get(`${e.app_id}\n${e.title}`);
    if (r) return { ...r, seconds: r.seconds + e.seconds, last_at: at };
    return { device_id: deviceId, day, app_id: e.app_id, title: e.title, seconds: e.seconds, first_at: at, last_at: at };
  });
}

const MAX_PAGES = 100;

/**
 * Раздел отчёта: поисковые запросы и страницы за день.
 * rows — page_time устройства за день; appName(id) — название браузера; hhmm(utc) — местное время.
 */
export function browsingReport(rows, appName, hhmm) {
  const searches = new Map();
  const pages = [];
  for (const r of rows) {
    const browser = appName(r.app_id);
    const q = searchQuery(r.title);
    if (q) {
      const k = `${q.engine}\n${q.query.toLowerCase()}`;
      const s = searches.get(k);
      if (s) {
        s.seconds += r.seconds;
        if (r.first_at < s.first_at) s.first_at = r.first_at;
      } else searches.set(k, { query: q.query, engine: q.engine, browser, seconds: r.seconds, first_at: r.first_at });
      continue;
    }
    pages.push({ title: r.title, browser, seconds: r.seconds, first_at: r.first_at });
  }
  const out = (x) => ({ ...x, minutes: Math.round(x.seconds / 60), first: hhmm(x.first_at), first_at: undefined });
  return {
    searches: [...searches.values()].sort((a, b) => a.first_at.localeCompare(b.first_at)).map(out),
    pages: pages.sort((a, b) => b.seconds - a.seconds).slice(0, MAX_PAGES).map(out),
    pages_total: pages.length,
  };
}
