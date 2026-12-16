import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, snapshot, msk, every5 } from './helpers.mjs';

async function pairDevice(t) {
  assert.equal((await t.call('POST', '/api/login', { password: 'parent-pass-1' })).status, 200);
  const code = await t.call('POST', '/api/devices/pair-code', { name: 'Компьютер Саши' });
  assert.equal(code.status, 201);
  assert.match(code.body.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const reg = await t.call('POST', '/api/v1/devices/register', { code: code.body.code.toLowerCase() });
  assert.equal(reg.status, 201);
  return reg.body;
}

test('вход по паролю обязателен для страницы родителя', async () => {
  const t = setup();
  assert.equal((await t.call('GET', '/api/devices')).status, 401);
  assert.equal((await t.call('POST', '/api/login', { password: 'wrong' })).status, 401);
  assert.equal((await t.call('POST', '/api/login', { password: 'parent-pass-1' })).status, 200);
  assert.equal((await t.call('GET', '/api/devices')).status, 200);
  assert.equal((await t.call('GET', '/api/me')).body.authenticated, true);
});

test('код подключения одноразовый, токен нужен для снимков', async () => {
  const t = setup();
  assert.equal((await t.call('POST', '/api/login', { password: 'parent-pass-1' })).status, 200);
  const { body } = await t.call('POST', '/api/devices/pair-code', { name: 'ПК' });
  assert.equal((await t.call('POST', '/api/v1/devices/register', { code: body.code })).status, 201);
  assert.equal((await t.call('POST', '/api/v1/devices/register', { code: body.code })).status, 403);
  const snap = snapshot('x', 1, new Date().toISOString(), []);
  assert.equal((await t.call('POST', '/api/v1/snapshots', snap)).status, 401);
  assert.equal((await t.call('POST', '/api/v1/snapshots', snap, { Authorization: 'Bearer ' + 'a'.repeat(43) })).status, 401);
});

test('снимки → сессии программ → отчёт с лимитами и тревогами', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-16T22:45:00+03:00') });
  const t = setup();
  const dev = await pairDevice(t);
  const auth = { Authorization: `Bearer ${dev.token}` };

  // лимит Minecraft 2 часа и игры только до 22:00
  const rule = await t.call('POST', '/api/rules', { device_id: dev.device_id, app_id: 'Minecraft.exe', limit_minutes: 120 });
  assert.equal(rule.status, 201);
  assert.equal(rule.body.app_id, 'minecraft.exe');
  await t.call('POST', '/api/rules', { device_id: dev.device_id, category: 'games', allowed_from: '08:00', allowed_to: '22:00' });

  let seq = 0;
  for (const hhmm of every5('14:05', '22:40')) {
    const programs = [['explorer.exe', msk('14:00')], ['chrome.exe', msk('14:03'), 'Google Chrome']];
    // Minecraft: 19:50–22:25 (2 ч 35 мин), выход, потом Roblox с 21:15 до 21:40
    if (hhmm >= '19:55' && hhmm <= '22:25') programs.push(['Minecraft.exe', msk('19:50'), 'Minecraft']);
    if (hhmm >= '21:15' && hhmm <= '21:40') programs.push(['RobloxPlayerBeta.exe', msk('21:14'), 'Roblox']);
    const r = await t.call('POST', '/api/v1/snapshots', snapshot(dev.device_id, ++seq, msk(hhmm), programs), auth);
    assert.equal(r.status, 202, JSON.stringify(r.body));
  }
  // повтор того же снимка из буфера агента
  const dup = await t.call('POST', '/api/v1/snapshots', snapshot(dev.device_id, 1, msk('14:05'), []), auth);
  assert.equal(dup.body.status, 'duplicate');

  const rep = await t.call('GET', `/api/devices/${dev.device_id}/report?day=2026-12-16`);
  assert.equal(rep.status, 200);
  const r = rep.body;
  assert.equal(r.online.from, '14:00');
  assert.equal(r.online.to, '22:40');
  assert.equal(r.online.minutes, 520);
  const mc = r.apps.find((a) => a.id === 'minecraft.exe');
  assert.equal(mc.product, 'Minecraft');
  assert.equal(mc.minutes, 155);
  assert.equal(mc.over, true);
  assert.equal(r.apps.find((a) => a.id === 'chrome.exe').minutes, 517); // 14:03–22:40
  assert.ok(!r.apps.some((a) => a.id === 'explorer.exe'), 'системные программы скрыты');
  assert.equal(r.apps.find((a) => a.id === 'robloxplayerbeta.exe').minutes, 26); // 21:14–21:40
  assert.deepEqual(r.new_apps.map((a) => a.product).sort(), ['Google Chrome', 'Minecraft', 'Roblox']);

  const games = r.rules.find((s) => s.target === 'Игры');
  assert.equal(games.outside_minutes, 25); // Minecraft 22:00–22:25
  assert.deepEqual(r.alerts.map((a) => a.kind).sort(), ['limit', 'time']);
  assert.match(r.text, /Minecraft — 2 ч 35 мин \(лимит 2 ч, превышен\)/);
  assert.match(r.text, /Включён: 14:00–22:40 \(8 ч 40 мин\)/);
});

test('программа закрыта, если её нет 10 минут, и открыта заново', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-16T18:00:00+03:00') });
  const t = setup();
  const dev = await pairDevice(t);
  const auth = { Authorization: `Bearer ${dev.token}` };
  const times = ['10:00', '10:05', '10:10', '10:15', '10:20', '10:25', '10:30'];
  const present = new Set(['10:00', '10:05', '10:25', '10:30']); // закрыта на 10:10–10:20, запущена снова в 10:22
  let seq = 0;
  for (const hhmm of times) {
    const programs = present.has(hhmm) ? [['game.exe', hhmm >= '10:25' ? msk('10:22') : msk('09:58')]] : [];
    await t.call('POST', '/api/v1/snapshots', snapshot(dev.device_id, ++seq, msk(hhmm), programs), auth);
  }
  const sessions = (await t.call('GET', `/api/devices/${dev.device_id}/sessions?day=2026-12-16`)).body;
  assert.deepEqual(
    sessions.map((s) => [s.started_at, s.last_seen_at]),
    [['2026-12-16 06:58:00', '2026-12-16 07:05:00'], ['2026-12-16 07:22:00', '2026-12-16 07:30:00']],
  );
});

test('некорректные снимки отклоняются', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-16T18:00:00+03:00') });
  const t = setup();
  const dev = await pairDevice(t);
  const auth = { Authorization: `Bearer ${dev.token}` };
  const ok = snapshot(dev.device_id, 1, msk('17:55'), [['a.exe', msk('17:00')]]);
  assert.equal((await t.call('POST', '/api/v1/snapshots', { ...ok, protocol: 2 }, auth)).status, 400);
  assert.equal((await t.call('POST', '/api/v1/snapshots', { ...ok, device_id: 'other' }, auth)).status, 400);
  assert.equal((await t.call('POST', '/api/v1/snapshots', { ...ok, collected_at: msk('19:00') }, auth)).status, 400);
  assert.equal((await t.call('POST', '/api/v1/snapshots', { ...ok, seq: -1 }, auth)).status, 400);
  assert.equal((await t.call('POST', '/api/v1/snapshots', ok, auth)).status, 202);
});

test('правила проверяются', async () => {
  const t = setup();
  const dev = await pairDevice(t);
  const bad = [
    { device_id: 'nope', limit_minutes: 10 },
    { device_id: dev.device_id },
    { device_id: dev.device_id, limit_minutes: 2000 },
    { device_id: dev.device_id, category: 'unknown', limit_minutes: 10 },
    { device_id: dev.device_id, allowed_from: '08:00' },
    { device_id: dev.device_id, allowed_from: '8:00', allowed_to: '22:00' },
  ];
  for (const b of bad) assert.equal((await t.call('POST', '/api/rules', b)).status, 400, JSON.stringify(b));
  const r = await t.call('POST', '/api/rules', { device_id: dev.device_id, limit_minutes: 180, allowed_from: '22:00', allowed_to: '07:00' });
  assert.equal(r.status, 201);
  assert.equal((await t.call('DELETE', `/api/rules/${r.body.id}`)).status, 200);
});

test('первый снимок после установки агента не считает время до него', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-16T13:00:00+03:00') });
  const t = setup();
  const dev = await pairDevice(t);
  const auth = { Authorization: `Bearer ${dev.token}` };
  // браузер запущен в 08:00, агент поставили в 12:45
  let seq = 0;
  for (const hhmm of ['12:50', '12:55']) {
    const programs = [['chrome.exe', msk('08:00'), 'Google Chrome'], ['OneDrive.Sync.Service.exe', msk('08:00')]];
    await t.call('POST', '/api/v1/snapshots', snapshot(dev.device_id, ++seq, msk(hhmm), programs), auth);
  }
  const r = (await t.call('GET', `/api/devices/${dev.device_id}/report?day=2026-12-16`)).body;
  assert.deepEqual(r.apps.map((a) => [a.id, a.minutes]), [['chrome.exe', 10]]);
});

test('активное окно: активное время, лимиты по нему и текущее окно', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-16T15:12:00+03:00') });
  const t = setup();
  const dev = await pairDevice(t);
  const auth = { Authorization: `Bearer ${dev.token}` };
  await t.call('POST', '/api/rules', { device_id: dev.device_id, app_id: 'minecraft.exe', limit_minutes: 20 });
  let seq = 0;
  // 14:00–15:10: Minecraft и Chrome открыты всё время, но активен Minecraft 4 мин из 5, Chrome — 1 мин
  for (const hhmm of every5('14:00', '15:10')) {
    const snap = snapshot(dev.device_id, ++seq, msk(hhmm), [['Minecraft.exe', msk('13:50'), 'Minecraft'], ['chrome.exe', msk('13:50'), 'Google Chrome']]);
    snap.processes[0].foreground_seconds = 240;
    snap.processes[0].foreground = hhmm === '15:10';
    if (hhmm === '15:10') snap.processes[0].window_title = 'Minecraft 1.21';
    snap.processes[1].foreground_seconds = 60;
    snap.processes[1].window_title = 'YouTube — Google Chrome';
    assert.equal((await t.call('POST', '/api/v1/snapshots', snap, auth)).status, 202);
  }
  const r = (await t.call('GET', `/api/devices/${dev.device_id}/report?day=2026-12-16`)).body;
  assert.equal(r.has_activity, true);
  const mc = r.apps.find((a) => a.id === 'minecraft.exe');
  // 14 снимков с активностью (первый снимок — без прошлого, его секунды тоже считаются)
  assert.equal(mc.active_minutes, 60);
  assert.equal(mc.open_minutes, 75); // первый снимок покрывает 5 минут: 13:55–15:10
  assert.equal(mc.minutes, 60);
  assert.equal(mc.over, true);
  assert.equal(mc.title, 'Minecraft 1.21');
  assert.equal(r.apps.find((a) => a.id === 'chrome.exe').active_minutes, 15);
  assert.equal(r.apps.find((a) => a.id === 'chrome.exe').title, 'YouTube — Google Chrome');
  assert.equal(r.active_minutes, 75);
  assert.match(r.text, /Активно за компьютером: 1 ч 15 мин/);
  assert.match(r.text, /Minecraft — 1 ч \(лимит 20 мин, превышен\)/);
  const devs = (await t.call('GET', '/api/devices')).body;
  assert.equal(devs[0].active_app, 'Minecraft');
  assert.equal(devs[0].active_title, 'Minecraft 1.21');
  assert.equal(devs[0].has_helper, true);
});

test('первый снимок с помощником: режим активного времени включается сразу', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-16T16:14:00+03:00') });
  const t = setup();
  const dev = await pairDevice(t);
  const snap = snapshot(dev.device_id, 1, msk('16:13'), [['opera.exe', msk('16:00'), 'Opera Internet Browser'], ['opera_crashreporter.exe', msk('16:00'), 'Opera crash-reporter']]);
  snap.processes[0].foreground = true; // окно активно, но секунд ещё нет: помощник только что запущен
  await t.call('POST', '/api/v1/snapshots', snap, { Authorization: `Bearer ${dev.token}` });
  const r = (await t.call('GET', `/api/devices/${dev.device_id}/report?day=2026-12-16`)).body;
  assert.equal(r.has_activity, true);
  assert.deepEqual(r.apps.map((a) => a.id), ['opera.exe']); // crash-reporter — системный
});
