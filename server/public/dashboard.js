// Дашборд: все компьютеры одной строкой карточек и подробная статистика выбранного за 7, 14 или 30 дней.
// Данные о программах приходят с компьютера ребёнка, поэтому в разметку попадают только через textContent.

const SVG = 'http://www.w3.org/2000/svg';
const WEEKDAYS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
// порядок категорий = порядок цветов (проверен на различимость соседних пар) и порядок слоёв снизу вверх
const CATEGORY_ORDER = ['games', 'browsers', 'messengers', 'video', 'study', 'other'];
const PERIODS = [7, 14, 30];

/** s('rect', {x, y}) — элемент SVG. */
function s(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
  for (const c of children.flat()) if (c != null) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

const dayDate = (day) => new Date(day + 'T12:00:00Z');
const fmtDay = (day, opts) => dayDate(day).toLocaleDateString('ru-RU', { timeZone: 'UTC', ...opts });

/** Шаг сетки по оси минут: «круглые» значения, не больше 5 делений. */
function niceStep(max) {
  for (const step of [15, 30, 60, 120, 180, 240, 360]) if (max / step <= 5) return step;
  return 480;
}

/** Путь столбца со скруглённым на 4px верхом и прямым низом. */
function columnPath(x, y, w, hgt, r) {
  r = Math.min(r, w / 2, hgt);
  return `M${x},${y + hgt}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + hgt}Z`;
}

export function createDashboard(ui) {
  const { h, api, show, state, formatMinutes, statusText, errorBox, loading, noDevices } = ui;
  const cache = new Map(); // `${id}|${days}` → { at, promise }: переключение периода и компьютера без лишних запросов
  const TTL = 60000;
  let period = Number(localStorage.getItem('statsDays')) || 7;
  let tip = null;

  const catLabel = (c) => state.me.categories[c] || c;
  const catVar = (c) => `var(--cat-${CATEGORY_ORDER.includes(c) ? c : 'other'})`;
  const isPhone = (st) => st.device.kind === 'phone';
  const shortMin = (m) => (m >= 60 ? `${Math.floor(m / 60)} ч${m % 60 ? ` ${m % 60}` : ''}` : `${m} мин`);

  async function stats(id, days) {
    const key = `${id}|${days}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL) return hit.promise;
    const promise = api('GET', `/api/devices/${encodeURIComponent(id)}/stats?days=${days}`).catch((e) => (cache.delete(key), Promise.reject(e)));
    cache.set(key, { at: Date.now(), promise });
    return promise;
  }

  // ---------- подсказка при наведении ----------

  // подсказка фиксирована относительно окна: так её не обрезает прокрутка графика на узком экране
  function showTip(evt, ...lines) {
    tip ??= h('div.viz-tip', { role: 'tooltip' });
    if (!tip.isConnected) document.body.append(tip);
    tip.replaceChildren(...lines.flat(Infinity).filter((x) => x != null && x !== false));
    tip.hidden = false;
    const w = tip.offsetWidth, hh = tip.offsetHeight;
    tip.style.left = `${Math.max(4, Math.min(evt.clientX - w / 2, innerWidth - w - 4))}px`;
    tip.style.top = `${evt.clientY - hh - 14 < 4 ? evt.clientY + 18 : evt.clientY - hh - 14}px`;
  }
  const hideTip = () => tip && (tip.hidden = true);

  // ---------- карточки компьютеров ----------

  function miniColumns(days) {
    const max = Math.max(60, ...days.map((d) => d.minutes));
    const W = 112, H = 32, n = days.length, slot = W / n, bw = Math.min(10, slot - 3);
    return s('svg', { class: 'mini', viewBox: `0 0 ${W} ${H}`, width: W, height: H, 'aria-hidden': 'true' },
      days.map((d, i) => {
        const hh = d.minutes ? Math.max(2, (d.minutes / max) * (H - 2)) : 2;
        return s('path', { d: columnPath(i * slot + (slot - bw) / 2, H - hh, bw, hh, 2), class: i === n - 1 ? 'mini-today' : d.minutes ? 'mini-day' : 'mini-zero' });
      }));
  }

  function deviceCard(d, st) {
    const today = st?.days.at(-1);
    return h(`button.dev-card${d.id === state.deviceId ? '.active' : ''}${d.status?.alarm ? '.alarm' : ''}`,
      { onclick: () => { state.deviceId = d.id; localStorage.setItem('deviceId', d.id); view(); }, 'aria-pressed': d.id === state.deviceId ? 'true' : 'false' },
      h('div.dev-card-head', h(`span.dot${d.online ? '.on' : ''}`), h('b.ellipsis', d.name)),
      h(`div.small.ellipsis${d.status?.alarm ? '.danger-text' : '.muted'}`, { title: statusText(d) }, d.status?.alarm ? '⚠ ' : '', statusText(d)),
      h('div.dev-card-body',
        h('div', h('div.small.muted', 'Сегодня'), h('div.dev-card-value', today ? formatMinutes(today.minutes) : '—')),
        st ? miniColumns(st.days) : null),
      h('div.small.muted.ellipsis', d.active_app ? ['Сейчас: ', h('span.now-app', d.active_app)] : st?.summary.days_used ? `В среднем ${formatMinutes(st.summary.avg_minutes)} в день` : 'Нет данных за неделю'));
  }

  // ---------- показатели ----------

  function delta(cur, prev, unit) {
    if (prev == null) return null;
    const diff = cur - prev;
    if (!prev && !cur) return null;
    if (Math.abs(diff) < 1) return h('span.delta', '≈ как в прошлый период');
    const word = unit === 'days' ? `${Math.abs(diff)}` : formatMinutes(Math.abs(diff));
    return h(`span.delta${diff > 0 ? '.up' : '.down'}`, `${diff > 0 ? '▲' : '▼'} ${word} ${diff > 0 ? 'больше' : 'меньше'}, чем за прошлые ${period} дн.`);
  }

  function tiles(st) {
    const { summary: sm, previous: pv } = st;
    return h('div.kpis',
      h('div.kpi.hero', h('div.kpi-label', 'В среднем в день'), h('div.kpi-value', sm.days_used ? formatMinutes(sm.avg_minutes) : '—'),
        h('div.small.muted', `по ${sm.days_used} дн. с ${isPhone(st) ? 'данными' : 'компьютером'} из ${st.days.length}`), delta(sm.avg_minutes, pv?.days_used ? pv.avg_minutes : null)),
      h('div.kpi', h('div.kpi-label', `Всего за ${st.days.length} дней`), h('div.kpi-value', formatMinutes(sm.total_minutes)), delta(sm.total_minutes, pv?.total_minutes)),
      h('div.kpi', h('div.kpi-label', 'Самый долгий день'), h('div.kpi-value', sm.peak_day ? formatMinutes(sm.peak_day.minutes) : '—'),
        sm.peak_day ? h('div.small.muted', fmtDay(sm.peak_day.day, { weekday: 'long', day: 'numeric', month: 'long' })) : null),
      h('div.kpi', h('div.kpi-label', 'Дней с нарушениями'),
        h('div.kpi-value', sm.violation_days ? h('span.status-bad', '⚠ ', String(sm.violation_days)) : h('span.status-ok', '✓ 0')),
        h('div.small.muted', sm.violation_days ? 'лимиты или запрещённое время' : 'правила соблюдались')));
  }

  // ---------- столбцы по дням ----------

  function legend(cats) {
    return h('div.legend', cats.map((c) => h('span.legend-item', h('i.swatch', { style: `background:${catVar(c)}` }), catLabel(c))));
  }

  function dailyChart(st, width) {
    const cats = CATEGORY_ORDER.filter((c) => st.days.some((d) => d.categories[c]));
    for (const d of st.days) for (const c of Object.keys(d.categories)) if (!cats.includes(c)) cats.push(c);
    const avg = st.summary.days_used ? st.summary.avg_minutes : null;
    const limit = st.device_limit_minutes;
    const max = Math.max(60, ...st.days.map((d) => d.minutes), avg ?? 0, limit ?? 0);
    const step = niceStep(max);
    const top = Math.ceil(max / step) * step;
    const L = 44, R = 8, T = 14, B = 34, H = 240;
    const W = Math.max(320, width);
    const pw = W - L - R, ph = H - T - B;
    const n = st.days.length, slot = pw / n, bw = Math.min(24, slot * 0.62);
    const y = (m) => T + ph - (m / top) * ph;
    // подписи дней не должны налезать друг на друга: на узком экране — реже и без второй строки с датой
    const twoLines = n <= 14 && slot >= 38;
    const labelEvery = twoLines ? 1 : Math.ceil(26 / slot);

    const grid = [];
    for (let m = 0; m <= top; m += step) {
      grid.push(s('line', { x1: L, x2: W - R, y1: y(m), y2: y(m), class: m ? 'grid' : 'axis' }));
      grid.push(s('text', { x: L - 6, y: y(m) + 4, class: 'tick', 'text-anchor': 'end' }, m ? shortMin(m) : '0'));
    }
    const host = h('div.viz');
    const cols = st.days.map((d, i) => {
      const x = L + i * slot + (slot - bw) / 2;
      const parts = [];
      let acc = 0;
      const present = cats.filter((c) => d.categories[c] > 0);
      // без активного окна категории пересекаются по времени — тогда столбец один, без разбивки
      const stack = d.has_activity ? present.map((c) => [c, d.categories[c]]) : d.minutes ? [['_open', d.minutes]] : [];
      stack.forEach(([c, m], k) => {
        const y0 = y(acc), y1 = y(acc + m);
        acc += m;
        const isTop = k === stack.length - 1;
        const hh = Math.max(0, y0 - y1 - (k ? 2 : 0)); // 2px зазор цвета фона между слоями
        if (hh <= 0) return;
        parts.push(isTop
          ? s('path', { d: columnPath(x, y1, bw, hh, 4), style: `fill:${c === '_open' ? 'var(--bar)' : catVar(c)}` })
          : s('rect', { x, y: y1, width: bw, height: hh, style: `fill:${catVar(c)}` }));
      });
      const isToday = i === n - 1;
      const label = (n - 1 - i) % labelEvery === 0
        ? s('text', { x: x + bw / 2, y: H - B + 15, class: `tick${isToday ? ' tick-strong' : ''}`, 'text-anchor': 'middle' },
            twoLines ? WEEKDAYS[d.weekday] : fmtDay(d.day, { day: 'numeric' }))
        : null;
      const sub = twoLines ? s('text', { x: x + bw / 2, y: H - B + 29, class: 'tick', 'text-anchor': 'middle' }, fmtDay(d.day, { day: 'numeric', month: 'numeric' })) : null;
      const hit = s('rect', { x: L + i * slot, y: T, width: slot, height: ph + B, class: 'hit', tabindex: 0, role: 'button',
        'aria-label': `${fmtDay(d.day, { day: 'numeric', month: 'long' })}: ${formatMinutes(d.minutes)}. Открыть отчёт за день` });
      const tipLines = () => [
        h('b', fmtDay(d.day, { weekday: 'long', day: 'numeric', month: 'long' })),
        h('div', d.minutes ? `${d.has_activity ? 'Активно' : 'Открыты программы'}: ${formatMinutes(d.minutes)}` : isPhone(st) ? 'Данных нет' : 'Компьютер не использовался'),
        d.online_minutes ? h('div.muted', `Включён ${d.online_from}–${d.online_to}`) : null,
        d.has_activity ? present.slice().reverse().map((c) => h('div.tip-row', h('i.swatch', { style: `background:${catVar(c)}` }), h('span', catLabel(c)), h('span.tip-val', formatMinutes(d.categories[c])))) : null,
        d.top_app ? h('div.muted', `Больше всего: ${d.top_app}`) : null,
        d.violations ? h('div.status-bad', `⚠ Нарушений: ${d.violations}`) : null,
        h('div.muted.small', 'Нажмите — отчёт за день'),
      ];
      const open = () => (hideTip(), ui.openReport(d.day));
      hit.addEventListener('mousemove', (e) => showTip(e, ...tipLines()));
      hit.addEventListener('mouseleave', hideTip);
      hit.addEventListener('click', open);
      hit.addEventListener('keydown', (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), open()));
      hit.addEventListener('focus', () => { const r = hit.getBoundingClientRect(); showTip({ clientX: r.left + r.width / 2, clientY: r.top + 20 }, ...tipLines()); });
      hit.addEventListener('blur', hideTip);
      const warn = d.violations ? s('text', { x: x + bw / 2, y: y(d.minutes) - 5, class: 'warn-mark', 'text-anchor': 'middle' }, '⚠') : null;
      return { g: s('g', { class: isToday ? 'col today' : 'col' }, parts, warn, label, sub), hit };
    });
    const refs = [];
    // подпись среднего — слева, лимита — справа, чтобы не налезали при близких значениях
    const refLine = (m, name, cls, right) => {
      refs.push(s('line', { x1: L, x2: W - R, y1: y(m), y2: y(m), class: `ref ${cls}` }));
      refs.push(s('text', { x: right ? W - R : L + 4, y: y(m) - 5, class: 'ref-label', 'text-anchor': right ? 'end' : 'start' }, `${name} ${formatMinutes(m)}`));
    };
    if (avg) refLine(avg, 'в среднем', 'ref-avg', false);
    if (limit != null) refLine(limit, 'лимит в день', 'ref-limit', true);

    // порядок слоёв: сетка, столбцы, линии-ориентиры поверх столбцов, прозрачные области наведения сверху
    const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': `Время по дням, ${st.from} — ${st.to}` },
      grid, cols.map((c) => c.g), refs, cols.map((c) => c.hit));
    host.append(svg);
    const noActivity = st.days.some((d) => d.minutes && !d.has_activity);
    return h('div', legend(cats), host,
      noActivity ? h('p.small.muted', 'Серые столбцы — дни без данных об активном окне: показано, сколько были открыты программы.') : null);
  }

  // ---------- карта по часам ----------

  function heatmap(st, width) {
    const max = Math.max(...st.heatmap.flat());
    const L = 30, T = 4, B = 20;
    const cw = Math.max(10, Math.min(30, (Math.max(320, width) - L) / 24)), ch = Math.min(26, cw + 4);
    const W = L + cw * 24, H = T + ch * 7 + B;
    const level = (m) => (m <= 0 ? 0 : m < 5 ? 1 : m < 15 ? 2 : m < 30 ? 3 : m < 45 ? 4 : 5);
    const host = h('div.viz');
    const cells = [];
    st.heatmap.forEach((row, wd) => {
      cells.push(s('text', { x: L - 6, y: T + wd * ch + ch / 2 + 4, class: 'tick', 'text-anchor': 'end' }, WEEKDAYS[wd]));
      row.forEach((m, hr) => {
        const r = s('rect', { x: L + hr * cw + 1, y: T + wd * ch + 1, width: cw - 2, height: ch - 2, rx: 3, class: `heat heat-${level(m)}` });
        r.addEventListener('mousemove', (e) => showTip(e, h('b', `${WEEKDAYS[wd]}, ${String(hr).padStart(2, '0')}:00–${String(hr + 1).padStart(2, '0')}:00`),
          h('div', m ? `в среднем ${m} мин из 60` : isPhone(st) ? 'приложения не открывали' : 'за компьютером не сидели')));
        r.addEventListener('mouseleave', hideTip);
        cells.push(r);
      });
    });
    for (let hr = 0; hr < 24; hr += 3) cells.push(s('text', { x: L + hr * cw + cw / 2, y: H - 5, class: 'tick', 'text-anchor': 'middle' }, String(hr).padStart(2, '0')));
    host.append(s('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', 'aria-label': 'Время использования: дни недели и часы' }, cells));
    const scale = h('div.heat-scale.small.muted', 'меньше',
      [1, 2, 3, 4, 5].map((l) => h(`i.heat-swatch.heat-${l}`)), 'больше',
      h('span', { style: 'margin-left:auto' }, max ? `самый плотный час — ${max} мин` : ''));
    return h('div', host, scale);
  }

  // ---------- категории и программы ----------

  function categoriesBlock(st) {
    const total = st.categories.reduce((a, c) => a + c.minutes, 0);
    if (!total) return h('p.muted', 'Нет данных за период.');
    const order = CATEGORY_ORDER.map((c) => st.categories.find((x) => x.category === c)).filter(Boolean)
      .concat(st.categories.filter((x) => !CATEGORY_ORDER.includes(x.category)));
    const host = h('div.viz');
    const seg = h('div.segbar', { role: 'img', 'aria-label': order.map((c) => `${c.label}: ${formatMinutes(c.minutes)}`).join(', ') },
      order.map((c) => {
        const pct = Math.round((c.minutes / total) * 100);
        const part = h(`div.seg${c.category === 'video' ? '.dark-ink' : ''}`, { style: `flex:${c.minutes} 1 0; background:${catVar(c.category)}` }, pct >= 12 ? `${pct}%` : '');
        part.addEventListener('mousemove', (e) => showTip(e, h('b', c.label), h('div', `${formatMinutes(c.minutes)} · ${pct}%`)));
        part.addEventListener('mouseleave', hideTip);
        return part;
      }));
    host.append(seg);
    return h('div', host,
      h('div.cat-list', st.categories.map((c) => h('div.cat-row', h('i.swatch', { style: `background:${catVar(c.category)}` }), h('span', c.label),
        h('span.muted.small', `${Math.round((c.minutes / total) * 100)}%`), h('b.num', formatMinutes(c.minutes))))));
  }

  function spark(daily) {
    const W = 70, H = 18, max = Math.max(1, ...daily), n = daily.length;
    const pts = daily.map((m, i) => `${((i + 0.5) / n) * W},${H - 2 - (m / max) * (H - 4)}`).join(' ');
    return s('svg', { class: 'spark', viewBox: `0 0 ${W} ${H}`, width: W, height: H, 'aria-hidden': 'true' },
      s('polyline', { points: pts }));
  }

  function topApps(st) {
    if (!st.top_apps.length) return h('p.muted', 'Нет данных за период.');
    const max = st.top_apps[0].minutes;
    return h('div.top-apps', st.top_apps.map((a) => h('div.top-app',
      h('div.top-app-name', h('i.swatch', { style: `background:${catVar(a.category)}`, title: catLabel(a.category) }), h('span.ellipsis', { title: a.id }, a.product)),
      h('div.bar', h('i', { style: `width:${(a.minutes / max) * 100}%` })),
      h('b.num', formatMinutes(a.minutes)),
      h('span.small.muted.num', `${a.days} дн.`),
      spark(a.daily))));
  }

  function tableView(st) {
    const cats = CATEGORY_ORDER.filter((c) => st.days.some((d) => d.categories[c]));
    return h('details.table-view', h('summary.small.muted', 'Таблица по дням'),
      h('div.table-scroll', h('table.small',
        h('thead', h('tr', h('th', 'День'), h('th', 'Всего'), h('th', 'Включён'), cats.map((c) => h('th', catLabel(c))), h('th', 'Нарушений'))),
        h('tbody', st.days.slice().reverse().map((d) => h('tr',
          h('td', h('a', { href: '#/', onclick: (e) => { e.preventDefault(); ui.openReport(d.day); } }, fmtDay(d.day, { weekday: 'short', day: 'numeric', month: 'short' }))),
          h('td.num', d.minutes ? formatMinutes(d.minutes) : '—'),
          h('td.num', d.online_minutes ? `${d.online_from}–${d.online_to}` : '—'),
          cats.map((c) => h('td.num', d.categories[c] ? formatMinutes(d.categories[c]) : '')),
          h('td.num', d.violations || '')))))));
  }

  // ---------- страница ----------

  let renderSeq = 0;
  const $appHasContent = () => document.querySelector('.dev-cards') != null;
  async function view() {
    const seq = ++renderSeq;
    hideTip();
    if (!state.devices.length) return show(noDevices());
    if (!$appHasContent()) show(loading());
    await ui.loadDevices(); // свежие статусы и «Сейчас: …»
    if (!state.devices.length) return show(noDevices());
    const device = ui.currentDevice();
    const weekly = await Promise.all(state.devices.map((d) => stats(d.id, 7).catch(() => null)));
    if (seq !== renderSeq) return;
    const cards = h('div.dev-cards', state.devices.map((d, i) => deviceCard(d, weekly[i])));
    show(cards, loading());
    let st;
    try {
      st = await stats(device.id, period);
    } catch (e) {
      return show(cards, errorBox(e));
    }
    if (seq !== renderSeq) return;

    const periodSwitch = h('div.segmented', { role: 'group', 'aria-label': 'Период' }, PERIODS.map((p) =>
      h(`button${p === period ? '.active' : ''}`, { 'aria-pressed': p === period ? 'true' : 'false', onclick: () => { period = p; localStorage.setItem('statsDays', p); view(); } }, `${p} дней`)));
    const range = `${fmtDay(st.from, { day: 'numeric', month: 'long' })} — ${fmtDay(st.to, { day: 'numeric', month: 'long' })}`;
    const head = h('div.dash-head', h('div', h('h2.dash-title', device.name), h('div.small.muted', range)), periodSwitch);

    const daily = h('div.card.wide-card', h('h2', isPhone(st) ? 'Время в приложениях по дням' : 'Время за компьютером по дням'));
    const heat = h('div.card.wide-card', h('h2', isPhone(st) ? 'Когда сидит в айфоне' : 'Когда сидит за компьютером'), h('p.small.muted.sub', `Среднее за ${st.days.length} дней: сколько минут каждого часа ${isPhone(st) ? 'были открыты приложения' : 'компьютер использовался'}`));
    const grid = h('div.dash-grid',
      h('div.card', h('h2', 'По категориям'), categoriesBlock(st)),
      h('div.card', h('h2', isPhone(st) ? 'Приложения за период' : 'Программы за период'), topApps(st)));
    show(cards, head, tiles(st), daily, heat, grid, h('div.card', tableView(st)));

    // ширина графиков зависит от карточки, поэтому рисуем после вставки в страницу и при изменении размера
    const draw = () => {
      const inner = (el) => el.clientWidth - 32;
      daily.replaceChildren(daily.firstChild, dailyChart(st, inner(daily)));
      heat.replaceChildren(heat.firstChild, heat.children[1], heatmap(st, inner(heat)));
    };
    draw();
    let lastW = daily.clientWidth;
    const ro = new ResizeObserver(() => {
      if (!daily.isConnected) return ro.disconnect();
      if (Math.abs(daily.clientWidth - lastW) > 8) (lastW = daily.clientWidth), draw();
    });
    ro.observe(daily);
  }

  return { view };
}
