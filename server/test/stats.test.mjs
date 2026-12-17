import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, snapshot, msk, every5 } from './helpers.mjs';

async function pairDevice(t) {
  await t.call('POST', '/api/login', { password: 'parent-pass-1' });
  const code = await t.call('POST', '/api/devices/pair-code', { name: 'Компьютер Саши' });
  return (await t.call('POST', '/api/v1/devices/register', { code: code.body.code })).body;
}

test('статистика за период: дни, категории, карта по часам, топ программ, сравнение', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-16T23:00:00+03:00') });
  const t = setup();
  const dev = await pairDevice(t);
  const auth = { Authorization: `Bearer ${dev.token}` };
  await t.call('POST', '/api/rules', { device_id: dev.device_id, limit_minutes: 120 });
  await t.call('POST', '/api/rules', { device_id: dev.device_id, app_id: 'minecraft.exe', limit_minutes: 30 });
  let seq = 0;
  // 15 декабря (вт): 14:00–15:00 Minecraft 4 мин из 5, Chrome 1 мин из 5
  // 16 декабря (ср): 18:00–18:30 только Chrome, 5 мин из 5
  const day = async (d, from, to, programs) => {
    for (const hhmm of every5(from, to)) {
      const snap = snapshot(dev.device_id, ++seq, msk(hhmm, d), programs.map(([n, , p]) => [n, msk(from, d), p]));
      programs.forEach(([, sec], i) => (snap.processes[i].foreground_seconds = sec));
      assert.equal((await t.call('POST', '/api/v1/snapshots', snap, auth)).status, 202);
    }
  };
  await day('2026-12-15', '14:00', '15:00', [['Minecraft.exe', 240, 'Minecraft'], ['chrome.exe', 60, 'Google Chrome']]);
  await day('2026-12-16', '18:00', '18:30', [['chrome.exe', 300, 'Google Chrome']]);

  const res = await t.call('GET', `/api/devices/${dev.device_id}/stats?days=7&to=2026-12-16`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const s = res.body;
  assert.equal(s.from, '2026-12-10');
  assert.equal(s.days.length, 7);
  const d15 = s.days.find((d) => d.day === '2026-12-15');
  const d16 = s.days.find((d) => d.day === '2026-12-16');
  assert.equal(d15.weekday, 1);
  assert.equal(d15.minutes, 65); // 13 снимков по 5 минут
  assert.deepEqual(d15.categories, { games: 52, browsers: 13 });
  assert.equal(d15.top_app, 'Minecraft');
  assert.equal(d15.violations, 1); // лимит Minecraft
  assert.equal(d16.minutes, 35);
  assert.equal(s.summary.total_minutes, 100);
  assert.equal(s.summary.days_used, 2);
  assert.equal(s.summary.avg_minutes, 50);
  assert.deepEqual(s.summary.peak_day, { day: '2026-12-15', minutes: 65 });
  assert.equal(s.summary.violation_days, 1);
  assert.deepEqual(s.previous, { total_minutes: 0, days_used: 0, avg_minutes: 0, violation_days: 0 });
  assert.deepEqual(s.categories.map((c) => [c.category, c.minutes]), [['games', 52], ['browsers', 48]]);
  assert.deepEqual(s.top_apps.map((a) => [a.id, a.minutes, a.days]), [['minecraft.exe', 52, 1], ['chrome.exe', 48, 2]]);
  assert.equal(s.top_apps[1].daily.length, 7);
  assert.equal(s.device_limit_minutes, 120);
  // вторник 14:00–15:00 — почти весь час, среда 18:00 — полчаса
  assert.ok(s.heatmap[1][14] >= 55, `вт 14 ч: ${s.heatmap[1][14]}`);
  assert.ok(s.heatmap[2][18] >= 30 && s.heatmap[2][18] <= 35, `ср 18 ч: ${s.heatmap[2][18]}`);
  assert.equal(s.heatmap[0].reduce((a, b) => a + b, 0), 0);

  assert.equal((await t.call('GET', `/api/devices/${dev.device_id}/stats?days=5`)).status, 400);
  assert.equal((await t.call('GET', `/api/devices/nope/stats`)).status, 404);
});
