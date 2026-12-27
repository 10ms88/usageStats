import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, msk } from './helpers.mjs';
import { phoneSessions, UNCLOSED_MS } from '../src/core/phone.js';

const MIN = 60000;
const open = (at, app_id) => ({ at, event: 'open', app_id });
const close = (at) => ({ at, event: 'close', app_id: null });
const minutes = (events) => phoneSessions(events).sessions.map((s) => [s.app_id, (s.end - s.start) / MIN]);

test('сессия идёт от открытия до закрытия', () => {
  assert.deepEqual(minutes([open(0, 'a'), close(40 * MIN)]), [['a', 40]]);
});

test('закрытие прошлого приложения, пришедшее после открытия следующего, не обрывает новое', () => {
  assert.deepEqual(minutes([open(0, 'a'), open(40 * MIN, 'b'), close(40 * MIN + 500), close(50 * MIN)]), [['a', 40], ['b', 10]]);
  // обычный порядок даёт то же самое
  assert.deepEqual(minutes([open(0, 'a'), close(40 * MIN), open(40 * MIN, 'b'), close(50 * MIN)]), [['a', 40], ['b', 10]]);
});

test('быстрое закрытие без перехода закрывает само приложение', () => {
  const r = phoneSessions([open(0, 'a'), close(2000)]);
  assert.equal(r.current, null);
  assert.equal(r.sessions[0].end, 2000);
});

test('закрытие не пришло (айфон заблокировали): не больше 15 минут', () => {
  const cap = UNCLOSED_MS / MIN;
  assert.deepEqual(minutes([open(0, 'a'), open(600 * MIN, 'b')]), [['a', cap]]);
  assert.deepEqual(minutes([open(0, 'a'), open(5 * MIN, 'b')]), [['a', 5]]);
  // разблокировали утром в том же приложении и закрыли
  assert.deepEqual(minutes([open(0, 'a'), close(600 * MIN)]), [['a', cap]]);
});

test('лишнее закрытие и открытое сейчас приложение', () => {
  const r = phoneSessions([close(0), open(MIN, 'a')]);
  assert.deepEqual(r.sessions, []);
  assert.equal(r.current.app_id, 'a');
});

test('айфон: адреса → события → отчёт, лимит, дашборд', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse(msk('15:00')) });
  const t = setup();
  const at = (hhmm) => ctx.mock.timers.setTime(Date.parse(msk(hhmm)));
  await t.call('POST', '/api/login', { password: 'parent-pass-1' });
  const phone = (await t.call('POST', '/api/devices/phone', { name: 'Айфон Саши' })).body;
  assert.match(phone.open_path, /^\/api\/v1\/phone\/[\w-]{43}\/open$/);
  await t.call('POST', '/api/rules', { device_id: phone.device_id, app_id: 'ios:youtube', limit_minutes: 30 });

  assert.equal((await t.call('POST', phone.open_path, { app: 'YouTube' })).status, 202);
  assert.equal((await t.call('GET', '/api/devices')).body[0].active_app, 'YouTube');
  at('15:45');
  assert.equal((await t.call('GET', phone.close_path)).status, 202);
  at('16:00');
  await t.call('POST', phone.open_path, { app: '' }); // «Быстрые команды» не отдали название
  at('16:10');
  await t.call('POST', phone.close_path);

  const r = (await t.call('GET', `/api/devices/${phone.device_id}/report?day=2026-12-16`)).body;
  assert.deepEqual(r.apps.map((a) => [a.product, a.category, a.minutes]), [['YouTube', 'video', 45], ['Неизвестное приложение', 'other', 10]]);
  assert.equal(r.active_minutes, 55);
  assert.deepEqual(r.alerts.map((a) => a.kind), ['limit']);
  assert.match(r.text, /Время в приложениях: примерно 55 мин/);
  assert.doesNotMatch(r.text, /[Кк]омпьютер/);
  const st = (await t.call('GET', `/api/devices/${phone.device_id}/stats?days=7&to=2026-12-16`)).body;
  assert.equal(st.days.at(-1).minutes, 55);

  // сутки без событий — тревога, ночь — нет
  at('23:59');
  assert.equal((await t.call('GET', '/api/devices')).body[0].status.state, 'quiet');
  ctx.mock.timers.setTime(Date.parse(msk('17:00', '2026-12-17')));
  assert.deepEqual((await t.call('GET', '/api/devices')).body[0].status.alarm, true);
});

test('айфон: чужой адрес, GET для открытия, замена адресов, ограничение событий', async () => {
  const t = setup();
  assert.equal((await t.call('POST', '/api/devices/phone', { name: 'x' })).status, 401);
  await t.call('POST', '/api/login', { password: 'parent-pass-1' });
  const a = (await t.call('POST', '/api/devices/phone', { name: 'Айфон' })).body;
  assert.equal((await t.call('POST', `/api/v1/phone/${'a'.repeat(43)}/open`, { app: 'X' })).status, 401);
  assert.equal((await t.call('GET', a.open_path)).status, 405);
  const b = (await t.call('POST', `/api/devices/${a.device_id}/phone-urls`, {})).body;
  assert.equal((await t.call('GET', a.close_path)).status, 401);
  let last;
  for (let i = 0; i < 201; i++) last = await t.call('GET', b.close_path);
  assert.equal(last.status, 429);
  await t.call('DELETE', `/api/devices/${a.device_id}`);
  assert.deepEqual(await t.store.listPhoneEvents(a.device_id, 10), []);
});
