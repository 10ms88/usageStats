import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setup, snapshot, msk } from './helpers.mjs';
import { newer } from '../src/core/update.js';

async function pair(t) {
  await t.call('POST', '/api/login', { password: 'parent-pass-1' });
  const code = await t.call('POST', '/api/devices/pair-code', { name: 'ПК' });
  return (await t.call('POST', '/api/v1/devices/register', { code: code.body.code })).body;
}

/** Снимок агента 0.4.0 со сведениями о загрузке Windows, сне и запуске службы. */
function snap04(dev, seq, at, { boot = msk('08:00'), started = msk('08:01'), suspended = 0 } = {}) {
  return { ...snapshot(dev.device_id, seq, at, [['explorer.exe', msk('08:00')]]), agent_version: '0.4.0', boot_at: boot, agent_started_at: started, suspended_seconds: suspended };
}

function harness(ctx, now) {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) });
  const t = setup();
  return {
    t,
    at: (iso) => ctx.mock.timers.setTime(Date.parse(iso)),
    async send(dev, body) {
      const r = await t.call('POST', '/api/v1/snapshots', body, { Authorization: `Bearer ${dev.token}` });
      assert.equal(r.status, 202, JSON.stringify(r.body));
      return r.body;
    },
    bye: (dev, reason) => t.call('POST', '/api/v1/goodbye', { reason }, { Authorization: `Bearer ${dev.token}` }),
    alerts: async (dev) => (await t.call('GET', `/api/devices/${dev.device_id}/report?day=2026-12-16`)).body.alerts,
    status: async () => (await t.call('GET', '/api/devices')).body[0].status,
  };
}

test('выключение с прощанием и после него загрузка — без тревог', async (ctx) => {
  const x = harness(ctx, msk('10:00'));
  const dev = await pair(x.t);
  await x.send(dev, snap04(dev, 1, msk('10:00')));
  x.at(msk('10:02'));
  await x.bye(dev, 'shutdown');
  x.at(msk('12:00'));
  assert.equal((await x.status()).state, 'off');
  assert.equal((await x.status()).alarm, false);
  await x.send(dev, snap04(dev, 2, msk('12:00'), { boot: msk('11:58'), started: msk('11:59') }));
  assert.deepEqual(await x.alerts(dev), []);
  assert.equal((await x.status()).state, 'online');
});

test('выключение из розетки без прощания: после загрузки тревоги нет', async (ctx) => {
  const x = harness(ctx, msk('10:00'));
  const dev = await pair(x.t);
  await x.send(dev, snap04(dev, 1, msk('10:00')));
  x.at(msk('11:00'));
  assert.equal((await x.status()).state, 'silent'); // пока непонятно, что случилось
  await x.send(dev, snap04(dev, 2, msk('11:00'), { boot: msk('10:58'), started: msk('10:59') }));
  assert.deepEqual(await x.alerts(dev), []);
});

test('сон без прощания распознаётся по времени во сне', async (ctx) => {
  const x = harness(ctx, msk('10:00'));
  const dev = await pair(x.t);
  await x.send(dev, snap04(dev, 1, msk('10:00'), { suspended: 100 }));
  x.at(msk('11:00'));
  await x.send(dev, snap04(dev, 2, msk('11:00'), { suspended: 100 + 58 * 60 }));
  assert.deepEqual(await x.alerts(dev), []);
});

test('службу остановили при работающем компьютере — тревога сразу и без повтора', async (ctx) => {
  const x = harness(ctx, msk('10:00'));
  const dev = await pair(x.t);
  await x.send(dev, snap04(dev, 1, msk('10:00')));
  x.at(msk('10:03'));
  await x.bye(dev, 'stop');
  assert.equal((await x.status()).state, 'online'); // 3 минуты — ещё на связи
  x.at(msk('10:30'));
  const st = await x.status();
  assert.equal(st.state, 'stopped');
  assert.equal(st.alarm, true);
  x.at(msk('11:00'));
  await x.send(dev, snap04(dev, 2, msk('11:00'), { started: msk('10:59') }));
  const alerts = await x.alerts(dev);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].message, /остановили/);
});

test('процесс завершили без прощания, компьютер работал — тревога при возвращении', async (ctx) => {
  const x = harness(ctx, msk('10:00'));
  const dev = await pair(x.t);
  await x.send(dev, snap04(dev, 1, msk('10:00')));
  x.at(msk('11:00'));
  await x.send(dev, snap04(dev, 2, msk('11:00'), { started: msk('10:59') }));
  const alerts = await x.alerts(dev);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, 'stopped');
  assert.match(alerts[0].message, /не работала с 10:00 до 11:00/);
});

test('нет интернета: снимки из буфера приходят без пропуска — тревоги нет', async (ctx) => {
  const x = harness(ctx, msk('10:00'));
  const dev = await pair(x.t);
  await x.send(dev, snap04(dev, 1, msk('10:00')));
  x.at(msk('11:01'));
  let seq = 2;
  for (const m of ['05', '10', '15', '20', '25', '30', '35', '40', '45', '50', '55']) await x.send(dev, snap04(dev, seq++, msk(`10:${m}`)));
  await x.send(dev, snap04(dev, seq++, msk('11:00')));
  assert.deepEqual(await x.alerts(dev), []);
});

test('обновление агента: версия в ответе на снимок и скачивание кусками', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse(msk('10:00')) });
  const file = new Uint8Array(5 * 1024 * 1024).map((_, i) => i % 251);
  const sha256 = createHash('sha256').update(file).digest('hex');
  const t = setup({
    extraConfig: { AGENT_VERSION: '0.4.0', AGENT_SHA256: sha256, AGENT_SIZE: String(file.length) },
    agentFile: async (key, offset, length) => (key === 'agent/usagestats-0.4.0.exe' ? file.subarray(offset, offset + length) : null),
  });
  const dev = await pair(t);
  const auth = { Authorization: `Bearer ${dev.token}` };
  const old = await t.call('POST', '/api/v1/snapshots', snapshot(dev.device_id, 1, msk('10:00'), []), auth);
  assert.deepEqual(old.body.update, { version: '0.4.0', sha256, size: file.length });
  const cur = await t.call('POST', '/api/v1/snapshots', { ...snapshot(dev.device_id, 2, msk('10:05'), []), agent_version: '0.4.0' }, auth);
  assert.equal(cur.body.update, undefined);

  const parts = [];
  for (let off = 0; off < file.length; ) {
    const r = await t.call('GET', `/api/v1/agent/download?version=0.4.0&offset=${off}`, null, auth);
    assert.equal(r.status, 200);
    parts.push(r.bytes);
    off += r.bytes.length;
  }
  assert.equal(parts.length, 3);
  assert.equal(createHash('sha256').update(Buffer.concat(parts)).digest('hex'), sha256);
  assert.equal((await t.call('GET', '/api/v1/agent/download?version=0.3.0&offset=0', null, auth)).status, 404);
  assert.equal((await t.call('GET', '/api/v1/agent/download?version=0.4.0&offset=0')).status, 401);
});

test('сравнение версий', () => {
  assert.equal(newer('0.4.0', '0.3.0'), true);
  assert.equal(newer('0.10.0', '0.9.9'), true);
  assert.equal(newer('0.4.0', '0.4.0'), false);
  assert.equal(newer('0.4.0', '1.0.0'), false);
  assert.equal(newer('0.4.0', 'dev'), true);
});
