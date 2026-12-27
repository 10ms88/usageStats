// Веб-страница родителя: чистый JS без сборки (как public/ в costs).
// Все данные о программах приходят с компьютера ребёнка, поэтому выводятся только через textContent.

import { createDashboard } from './dashboard.js';

const $app = document.getElementById('app');
const $tabs = document.getElementById('tabs');
const $logout = document.getElementById('logout-btn');

const state = { me: null, devices: [], deviceId: localStorage.getItem('deviceId'), day: null };

// ---------- утилиты ----------

/** h('div.card', {onclick}, child, 'text') — создаёт элемент; строки становятся текстом. */
function h(tag, attrs, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (attrs != null && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) children.unshift(attrs), (attrs = null);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login') {
    state.me = { ...state.me, authenticated: false };
    render();
    throw new Error('Нужно войти');
  }
  if (!res.ok) throw new Error(data.error || `Ошибка ${res.status}`);
  return data;
}

function formatMinutes(min) {
  const m = Math.round(min);
  if (m < 60) return `${m} мин`;
  const hh = Math.floor(m / 60);
  return m % 60 ? `${hh} ч ${m % 60} мин` : `${hh} ч`;
}

const fromUtc = (s) => new Date(s.replace(' ', 'T') + 'Z');
const isPhone = (d) => d.kind === 'phone';
/** Состояние компьютера одной фразой и признак тревоги. */
function statusText(d) {
  const st = d.status || { state: d.online ? 'online' : 'silent' };
  const at = st.since ? new Date(fromUtc(st.since)).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
  return {
    online: isPhone(d) ? 'событие только что' : 'на связи',
    new: 'ещё не присылал данных',
    quiet: `последнее событие: ${ago(d.last_seen_at)}`,
    phone_silent: `нет событий, последнее: ${ago(d.last_seen_at)}. Если айфоном пользовались, проверьте автоматизации в «Быстрых командах»`,
    off: `выключен с ${at}`,
    sleep: `спит с ${at}`,
    updating: `обновляется с ${at}`,
    stopped: `службу Usage Stats остановили в ${at}`,
    removed: `Usage Stats удалили в ${at}`,
    silent: `молчит, последние данные ${ago(st.since || d.last_seen_at)}. Возможно, компьютер выключили из розетки, пропал интернет или программу остановили`,
  }[st.state] ?? `был на связи: ${ago(d.last_seen_at)}`;
}

function statusBanner(d) {
  return d.status?.alarm ? h('div.alert', `${d.name}: ${statusText(d)}`) : null;
}

function ago(s) {
  if (!s) return 'ещё не выходил на связь';
  const min = Math.round((Date.now() - fromUtc(s)) / 60000);
  if (min < 1) return 'только что';
  if (min < 60) return `${min} мин назад`;
  if (min < 48 * 60) return `${Math.round(min / 60)} ч назад`;
  return fromUtc(s).toLocaleDateString('ru-RU');
}

function shiftDay(day, delta) {
  const d = new Date(day + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

const errorBox = (e) => h('div.card.error', e.message || String(e));
const loading = () => h('div.card.muted', 'Загрузка…');

function show(...nodes) {
  // null — необязательные блоки (например, выбор компьютера, когда он один)
  $app.replaceChildren(...nodes.filter((n) => n != null && n !== false));
}

// ---------- вход ----------

function loginView() {
  const err = h('div.error');
  const input = h('input', { type: 'password', autocomplete: 'current-password', placeholder: 'Пароль', required: true });
  const form = h(
    'form',
    {
      onsubmit: async (e) => {
        e.preventDefault();
        err.textContent = '';
        try {
          await api('POST', '/api/login', { password: input.value });
          await start();
        } catch (ex) {
          err.textContent = ex.message;
        }
      },
    },
    input,
    h('button.primary', { type: 'submit' }, 'Войти'),
    err,
  );
  show(h('div.card.login', h('h2', 'Вход для родителя'), form));
  input.focus();
}

// ---------- выбор компьютера ----------

function deviceChips(onChange) {
  if (state.devices.length < 2) return null;
  return h(
    'div.chips',
    state.devices.map((d) =>
      h(`button.chip${d.id === state.deviceId ? '.active' : ''}`, { onclick: () => ((state.deviceId = d.id), localStorage.setItem('deviceId', d.id), onChange()) }, d.status?.alarm ? '⚠ ' : '', d.name),
    ),
  );
}

function currentDevice() {
  let d = state.devices.find((x) => x.id === state.deviceId);
  if (!d && state.devices.length) {
    d = state.devices[0];
    state.deviceId = d.id;
  }
  return d;
}

function noDevices() {
  return h('div.card', h('h2', 'Устройства ещё не подключены'), h('p', 'Откройте вкладку ', h('a', { href: '#/devices' }, 'Устройства'), ' и подключите компьютер или айфон ребёнка.'));
}

// ---------- отчёт ----------

async function reportView() {
  const device = currentDevice();
  if (!device) return show(noDevices());
  state.day ??= state.me.today;
  show(deviceChips(reportView), loading());
  let r;
  try {
    r = await api('GET', `/api/devices/${encodeURIComponent(device.id)}/report?day=${state.day}`);
  } catch (e) {
    return show(deviceChips(reportView), errorBox(e));
  }
  const phone = isPhone(device);
  const go = (delta) => ((state.day = shiftDay(state.day, delta)), reportView());
  const isToday = state.day >= state.me.today;
  const dayLabel = new Date(state.day + 'T12:00:00Z').toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'long', timeZone: 'UTC' });

  const header = h(
    'div.card',
    statusBanner(device),
    h('div.row.spread', h('div', h('b', device.name), ' ', h('span.small.muted', h(`span.dot${device.online ? '.on' : ''}`), statusText(device))),
      h('div.row', h('button', { onclick: () => go(-1), 'aria-label': 'Предыдущий день' }, '‹'), h('span', dayLabel), h('button', { onclick: () => go(1), disabled: isToday, 'aria-label': 'Следующий день' }, '›'))),
    device.active_app && isToday ? h('div.now', h('span.muted.small', 'Сейчас: '), h('b', device.active_app), device.active_title ? h('span.muted', ` — ${device.active_title}`) : null) : null,
    h('div.stats', { style: 'margin-top:12px' },
      phone ? null : h('div.stat', h('span.muted.small', 'Компьютер включён'), h('b', r.online ? formatMinutes(r.online.minutes) : '—'), r.online ? h('span.small.muted', `${r.online.from}–${r.online.to}`) : null),
      r.has_activity ? h('div.stat', h('span.muted.small', phone ? 'В приложениях, примерно' : 'Активно за компьютером'), h('b', formatMinutes(r.active_minutes))) : null,
      h('div.stat', h('span.muted.small', phone ? 'Приложений' : 'Программ'), h('b', r.apps.length)),
      h('div.stat', h('span.muted.small', 'Тревог'), h('b', r.alerts.length))),
  );

  const alerts = h('div.card', h('h2', 'Тревоги'),
    r.alerts.length ? r.alerts.map((a) => h('div.alert', `${new Date(fromUtc(a.created_at)).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })} — ${a.message}`)) : h('div.alerts-empty', 'Тревог нет'));

  const max = Math.max(1, ...r.apps.map((a) => Math.max(a.minutes, a.limit_minutes ?? 0)));
  // с данными об активном окне сначала то, чем пользовались; открытые в фоне — отдельно и свёрнуто
  const used = r.has_activity ? r.apps.filter((a) => a.minutes >= 1) : r.apps;
  const idle = r.has_activity ? r.apps.filter((a) => a.minutes < 1) : [];
  const appRow = (a) => h(`div.bar-row${a.over ? '.over' : ''}`,
    h('div.bar-name', { title: a.id }, a.product, a.title ? h('div.small.muted.ellipsis', { title: a.title }, a.title) : null),
    h('div.bar', h('i', { style: `width:${(a.minutes / max) * 100}%` })),
    h('span.bar-val', formatMinutes(a.minutes), a.limit_minutes != null ? h('span.muted.small', ` / ${formatMinutes(a.limit_minutes)}`) : null,
      r.has_activity && !phone ? h('div.small.muted', `открыта ${formatMinutes(a.open_minutes)}`) : null));
  const apps = h('div.card', h('h2', phone ? 'Приложения (примерное время)' : r.has_activity ? 'Программы (активное время)' : 'Программы (сколько были открыты)'),
    used.length ? h('div.bars', used.map(appRow)) : h('p.muted', 'За этот день данных нет.'),
    idle.length ? h('details', { style: 'margin-top:10px' }, h('summary.muted.small', `Были открыты, но не использовались: ${idle.length}`),
      h('div.small.muted', { style: 'margin-top:6px' }, idle.map((a) => `${a.product} (${formatMinutes(a.open_minutes)})`).join(', '))) : null,
    phone ? h('p.small.muted', 'Время считается от открытия до закрытия приложения. Если закрытие не пришло, например айфон заблокировали, засчитывается не больше 15 минут. То, что открыто сейчас, попадёт в отчёт после закрытия.') : null,
    !r.has_activity && !phone ? h('p.small.muted', device.has_helper ? 'В этот день активное окно не приходило.' : 'Активное окно не приходит: нужен агент 0.2.0 или новее и вошедший в Windows пользователь.') : null);

  const cats = r.categories.length
    ? h('div.card', h('h2', 'По категориям'), h('div.bars', r.categories.map((c) => h('div.bar-row', h('span.bar-name', c.label), h('div.bar', h('i', { style: `width:${(c.minutes / max) * 100}%` })), h('span.bar-val', formatMinutes(c.minutes))))))
    : null;

  // браузеры: что искали и какие страницы смотрели (по заголовкам вкладок)
  const b = r.browsing;
  const secLabel = (x) => (x.minutes >= 1 ? formatMinutes(x.minutes) : '<1 мин');
  const pageMax = Math.max(1, ...(b?.pages ?? []).map((p) => p.seconds));
  const pageRow = (p) => h('div.bar-row',
    h('div.bar-name', { title: p.title }, p.title, h('div.small.muted', `${p.browser}, с ${p.first}`)),
    h('div.bar', h('i', { style: `width:${(p.seconds / pageMax) * 100}%` })),
    h('span.bar-val', secLabel(p)));
  const web = b && (b.searches.length || b.pages.length)
    ? h('div.card', h('h2', 'Поиск в интернете'),
        b.searches.length
          ? h('table', h('tbody', b.searches.map((s) => h('tr', h('td.muted', s.first), h('td', h('b', s.query)), h('td.small.muted', s.engine), h('td.small.muted', secLabel(s))))))
          : h('p.muted', 'Поисковых запросов не было.'),
        b.pages.length ? h('h2', { style: 'margin-top:16px' }, 'Страницы в браузере') : null,
        b.pages.length ? h('div.bars', b.pages.slice(0, 15).map(pageRow)) : null,
        b.pages.length > 15 ? h('details', { style: 'margin-top:10px' }, h('summary.muted.small', `Ещё страниц: ${b.pages_total - 15}`), h('div.bars', { style: 'margin-top:6px' }, b.pages.slice(15).map(pageRow))) : null,
        h('p.small.muted', 'По заголовкам вкладок. Запросы видны, когда открыта страница с результатами поиска.'))
    : null;

  const newApps = r.new_apps.length ? h('div.card', h('h2', phone ? 'Новые приложения' : 'Новые программы'), r.new_apps.map((a) => h('div', `${a.product} — впервые в ${a.first_seen}`))) : null;

  const rules = r.rules.length
    ? h('div.card', h('h2', 'Правила'), h('table', h('tbody', r.rules.map((s) => h('tr',
        h('td', s.target),
        h('td', s.limit_minutes != null ? `${formatMinutes(s.used_minutes)} из ${formatMinutes(s.limit_minutes)}` : formatMinutes(s.used_minutes)),
        h('td', s.allowed_from ? `${s.allowed_from}–${s.allowed_to}${s.outside_minutes ? `, вне: ${formatMinutes(s.outside_minutes)}` : ''}` : ''),
        h('td', s.over || s.outside_minutes ? h('span.error', 'нарушено') : h('span.muted', 'ок')))))))
    : null;

  const copyBtn = h('button', { onclick: async () => { await navigator.clipboard.writeText(r.text); copyBtn.textContent = 'Скопировано'; } }, 'Копировать');
  const sendErr = h('div.error');
  const sendBtn = state.me.max
    ? h('button', {
        onclick: async () => {
          sendBtn.disabled = true;
          sendErr.textContent = '';
          try {
            await api('POST', `/api/devices/${encodeURIComponent(device.id)}/report/send`, { day: r.day });
            sendBtn.textContent = 'Отправлено';
          } catch (e) {
            sendErr.textContent = e.message;
            sendBtn.disabled = false;
          }
        },
      }, 'Отправить в MAX')
    : null;
  const text = h('div.card', h('div.row.spread', h('h2', 'Текст отчёта'), h('div.row', copyBtn, sendBtn)), sendErr, h('pre.report', r.text));

  show(deviceChips(reportView), header, alerts, apps, web, cats, rules, newApps, text);
}

// ---------- правила ----------

async function rulesView() {
  const device = currentDevice();
  if (!device) return show(noDevices());
  show(deviceChips(rulesView), loading());
  let rules, apps;
  try {
    [rules, apps] = await Promise.all([api('GET', `/api/rules?device_id=${encodeURIComponent(device.id)}`), api('GET', '/api/apps')]);
  } catch (e) {
    return show(deviceChips(rulesView), errorBox(e));
  }
  const cats = state.me.categories;
  const whole = isPhone(device) ? 'Весь айфон' : 'Весь компьютер';
  const appName = (id) => apps.find((a) => a.id === id)?.product || id;
  const target = (r) => (r.app_id ? appName(r.app_id) : r.category ? cats[r.category] : whole);

  const list = h('div.card', h('h2', 'Правила для ', device.name),
    rules.length
      ? h('table', h('thead', h('tr', h('th', 'Что'), h('th', 'Лимит в день'), h('th', 'Разрешено'), h('th', ''))),
          h('tbody', rules.map((r) => h('tr',
            h('td', target(r)),
            h('td', r.limit_minutes != null ? formatMinutes(r.limit_minutes) : '—'),
            h('td', r.allowed_from ? `${r.allowed_from}–${r.allowed_to}` : '—'),
            h('td', h('button.danger', { onclick: async () => { if (confirm('Удалить правило?')) { await api('DELETE', `/api/rules/${r.id}`); rulesView(); } } }, 'Удалить'))))))
      : h('p.muted', 'Правил пока нет.'));

  const visibleApps = apps.filter((a) => a.category !== 'system' && a.id.startsWith('ios:') === isPhone(device));
  const sel = h('select',
    h('option', { value: '' }, whole),
    h('optgroup', { label: 'Категория' }, Object.entries(cats).filter(([k]) => k !== 'system').map(([k, v]) => h('option', { value: `cat:${k}` }, v))),
    h('optgroup', { label: isPhone(device) ? 'Приложение' : 'Программа' }, visibleApps.map((a) => h('option', { value: `app:${a.id}` }, a.product || a.id))));
  const limit = h('input', { type: 'number', min: 0, max: 1440, step: 5, placeholder: 'минут' });
  const from = h('input', { type: 'time' });
  const to = h('input', { type: 'time' });
  const err = h('div.error');
  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      const v = sel.value;
      try {
        await api('POST', '/api/rules', {
          device_id: device.id,
          app_id: v.startsWith('app:') ? v.slice(4) : null,
          category: v.startsWith('cat:') ? v.slice(4) : null,
          limit_minutes: limit.value === '' ? null : Number(limit.value),
          allowed_from: from.value || null,
          allowed_to: to.value || null,
        });
        rulesView();
      } catch (ex) {
        err.textContent = ex.message;
      }
    },
  },
  h('div.form-grid', h('label', 'Для чего', sel), h('label', 'Лимит в день, минут', limit), h('label', 'Разрешено с', from), h('label', 'до', to), h('button.primary', { type: 'submit' }, 'Добавить')),
  h('p.small.muted', 'Можно задать лимит, разрешённое время или и то и другое. Время «22:00–07:00» переходит через полночь. Правила пока только сообщают о нарушениях, ничего не блокируют.'),
  err);

  show(deviceChips(rulesView), list, h('div.card', h('h2', 'Новое правило'), form));
}

// ---------- программы ----------

async function appsView() {
  show(loading());
  let apps;
  try {
    apps = await api('GET', '/api/apps');
  } catch (e) {
    return show(errorBox(e));
  }
  const cats = state.me.categories;
  const showSystem = h('input', { type: 'checkbox' });
  const tbody = h('tbody');
  const fill = () =>
    tbody.replaceChildren(...apps.filter((a) => showSystem.checked || a.category !== 'system').map((a) => {
      const sel = h('select', { onchange: async () => { try { await api('PATCH', `/api/apps/${encodeURIComponent(a.id)}`, { category: sel.value }); a.category = sel.value; } catch (e) { alert(e.message); } } },
        Object.entries(cats).map(([k, v]) => h('option', { value: k, selected: k === a.category }, v)));
      return h('tr', h('td', h('div', a.product || a.id), h('div.small.muted', { title: a.path || '' }, a.id.startsWith('ios:') ? 'айфон' : a.id)), h('td', sel));
    }));
  showSystem.addEventListener('change', fill);
  fill();
  show(h('div.card', h('div.row.spread', h('h2', 'Программы'), h('label.row', showSystem, 'показать системные')),
    h('p.small.muted', 'Категория нужна для правил вида «Игры — не больше 2 часов». Системные программы не попадают в отчёт.'),
    h('table', tbody)));
}

// ---------- устройства ----------

/** Адреса и шаги настройки «Быстрых команд» на айфоне. */
function phoneSetup({ name, open_path, close_path }) {
  const urlRow = (label, path) => {
    const url = location.origin + path;
    const btn = h('button', { type: 'button', onclick: async () => { await navigator.clipboard.writeText(url); btn.textContent = 'Скопировано'; } }, 'Копировать');
    return h('div', h('div.row.spread', h('b', label), btn), h('code.cmd', { style: 'margin:6px 0 12px' }, url));
  };
  return h('div', h('h2', { style: 'margin-top:16px' }, `Настройка «${name}»`),
    h('p.small.muted', 'Адреса показываются один раз, перешлите их себе на айфон ребёнка. У каждого айфона они свои. Нужна iOS 18.2 или новее. Названия кнопок могут немного отличаться.'),
    urlRow('Адрес открытия', open_path), urlRow('Адрес закрытия', close_path),
    h('b', 'Первая автоматизация: открытие'),
    h('ol.steps',
      h('li', '«Быстрые команды» → «Автоматизация» → «+» → «Приложение».'),
      h('li', 'В списке приложений отметьте все. Включите «Открыто», выключите «Закрыто», выберите немедленный запуск и отключите уведомление о запуске.'),
      h('li', 'Создайте пустую автоматизацию и добавьте действие «Получить текущее приложение» (Get Current App). Ищите по слову «текущ».'),
      h('li', 'Добавьте действие «Получить содержимое URL» и вставьте адрес открытия.'),
      h('li', 'Раскройте параметры действия: метод POST, тело запроса JSON. Добавьте текстовое поле: ключ ', h('b', 'app'), ', значение — переменная «Текущее приложение» из прошлого шага.')),
    h('b', 'Вторая автоматизация: закрытие'),
    h('ol.steps',
      h('li', 'Так же выберите все приложения, но включите только «Закрыто».'),
      h('li', 'Добавьте одно действие «Получить содержимое URL» с адресом закрытия. Больше ничего менять не нужно.')),
    h('p.small.muted', 'Проверка: откройте на айфоне любое приложение на минуту, закройте его и обновите отчёт. При первом запуске айфон может спросить разрешение на отправку данных: выберите «Разрешать всегда». Новые приложения добавляйте в обе автоматизации вручную.'));
}

async function devicesView(setup) {
  await loadDevices();
  const phoneResult = h('div', setup ? phoneSetup(setup) : null);
  const list = h('div.card', h('h2', 'Устройства'),
    state.devices.length
      ? h('table', h('tbody', state.devices.map((d) => h('tr',
          h('td', h('div', h(`span.dot${d.online ? '.on' : ''}`), d.name),
            h(`div.small${d.status?.alarm ? '.danger-text' : '.muted'}`, statusText(d)),
            isPhone(d) ? h('div.small.muted', 'айфон, данные из «Быстрых команд»') : h('div.small.muted', `агент ${d.agent_version || '—'}, последние данные: ${ago(d.last_seen_at)}, активное окно: ${d.has_helper ? 'видно' : 'нет данных'}`)),
          h('td', { style: 'text-align:right' },
            isPhone(d) ? [h('button', { onclick: async () => {
              if (!confirm('Создать новые адреса? Старые перестанут работать, и их придётся заменить в обеих автоматизациях.')) return;
              try { await devicesView(await api('POST', `/api/devices/${d.id}/phone-urls`, {})); } catch (e) { alert(e.message); }
            } }, 'Новые адреса'), ' '] : null,
            h('button', { onclick: async () => { const name = prompt('Название', d.name); if (name) { await api('PATCH', `/api/devices/${d.id}`, { name }); devicesView(); } } }, 'Переименовать'), ' ',
            h('button.danger', { onclick: async () => { if (confirm(`Удалить «${d.name}» и всю его историю?`)) { await api('DELETE', `/api/devices/${d.id}`); devicesView(); } } }, 'Удалить'))))))
      : h('p.muted', 'Пока ни одного.'));

  const name = h('input', { placeholder: 'Например, Компьютер Саши', maxlength: 60, required: true });
  const result = h('div');
  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      try {
        const { code } = await api('POST', '/api/devices/pair-code', { name: name.value });
        result.replaceChildren(
          h('p', 'Код подключения (действует 1 час, один раз):'),
          h('div.code-big', code),
          h('p', 'На компьютере ребёнка откройте командную строку от имени администратора и выполните:'),
          h('code.cmd', `usagestats.exe install -server ${location.origin} -code ${code}`),
          h('p.small.muted', 'Агент скопирует себя в Program Files, установится как служба Windows с автозапуском и начнёт отправлять список программ каждые 5 минут.'),
        );
      } catch (ex) {
        result.replaceChildren(h('div.error', ex.message));
      }
    },
  }, h('div.form-grid', h('label', 'Название компьютера', name), h('button.primary', { type: 'submit' }, 'Получить код')));

  const phoneName = h('input', { placeholder: 'Например, Айфон Саши', maxlength: 60, required: true });
  const phoneForm = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      try {
        await devicesView(await api('POST', '/api/devices/phone', { name: phoneName.value }));
      } catch (ex) {
        phoneResult.replaceChildren(h('div.error', ex.message));
      }
    },
  }, h('div.form-grid', h('label', 'Название айфона', phoneName), h('button.primary', { type: 'submit' }, 'Получить адреса')));

  const backup = h('div.card', h('h2', 'Резервная копия'), h('p.small.muted', 'Копия сохраняется в облако каждую ночь. Можно скачать её и сейчас.'), h('a', { href: '/api/backup', download: '' }, 'Скачать копию'));

  show(list, h('div.card', h('h2', 'Подключить компьютер'), form, result), h('div.card', h('h2', 'Подключить айфон'), phoneForm, phoneResult), backup);
  if (setup) phoneResult.scrollIntoView();
}

// ---------- навигация ----------

async function loadDevices() {
  state.devices = await api('GET', '/api/devices');
}

// ---------- дашборд ----------

const dashboard = createDashboard({
  h, api, show, state, formatMinutes, statusText, errorBox, loading, noDevices, currentDevice, loadDevices,
  openReport: (day) => ((state.day = day), (location.hash = '#/')),
});

const ROUTES = { '': reportView, stats: dashboard.view, rules: rulesView, apps: appsView, devices: devicesView };

function render() {
  const authed = state.me?.authenticated;
  $tabs.hidden = !authed;
  $logout.hidden = !authed;
  if (!authed) return loginView();
  const tab = location.hash.replace(/^#\/?/, '');
  $app.classList.toggle('wide', tab === 'stats');
  for (const a of $tabs.querySelectorAll('a')) a.classList.toggle('active', (a.getAttribute('href').replace(/^#\/?/, '')) === tab);
  (ROUTES[tab] || reportView)().catch((e) => show(errorBox(e)));
}

async function start() {
  state.me = await api('GET', '/api/me');
  if (state.me.authenticated) await loadDevices();
  render();
}

$logout.addEventListener('click', async () => {
  await api('POST', '/api/logout');
  state.me.authenticated = false;
  render();
});
window.addEventListener('hashchange', render);
start().catch((e) => show(errorBox(e)));
