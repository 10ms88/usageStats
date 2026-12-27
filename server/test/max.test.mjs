import test from 'node:test';
import assert from 'node:assert/strict';
import { splitText, maxSender } from '../src/core/max.js';
import { reportCron, reportDay, sendDailyReport } from '../src/core/daily.js';
import { createMemoryStore } from '../src/store/memory.js';
import { config, setup } from './helpers.mjs';

const TZ = 'Europe/Moscow';
const device = (id, name, created_at) => ({ id, name, token_hash: id, created_at, last_seen_at: null, last_snapshot_at: null, last_seq: 0, agent_version: null });

test('длинный текст делится по строкам и не теряется', () => {
  assert.deepEqual(splitText('коротко'), ['коротко']);
  const lines = Array.from({ length: 300 }, (_, i) => `строка номер ${i}`);
  const parts = splitText(lines.join('\n'), 1000);
  assert.ok(parts.length > 1 && parts.every((p) => p.length <= 1000));
  assert.deepEqual(parts.join('\n').split('\n'), lines);
  assert.deepEqual(splitText('x'.repeat(25), 10).map((p) => p.length), [10, 10, 5]);
});

test('без токена или чата отправка выключена', () => {
  assert.equal(maxSender({}, 'нет-папки'), null);
  assert.equal(maxSender({ MAX_BOT_TOKEN: 't' }, 'нет-папки'), null);
  assert.equal(typeof maxSender({ MAX_BOT_TOKEN: 't', MAX_CHAT_ID: '-1' }, 'нет-папки'), 'function');
});

test('время отчёта переводится в cron по UTC', () => {
  assert.equal(reportCron('22:00', TZ), '0 19 ? * * *');
  assert.equal(reportCron('01:30', TZ), '30 22 ? * * *');
  assert.throws(() => reportCron('25:00', TZ), /ЧЧ:ММ/);
});

test('вечером отчёт за сегодня, утром за вчера', () => {
  assert.equal(reportDay(Date.parse('2026-12-16T22:00:00+03:00'), TZ), '2026-12-16');
  assert.equal(reportDay(Date.parse('2026-12-17T00:03:00+03:00'), TZ), '2026-12-16');
  assert.equal(reportDay(Date.parse('2026-12-17T08:00:00+03:00'), TZ), '2026-12-16');
});

test('ежедневный отчёт: все компьютеры одним сообщением', async () => {
  const store = createMemoryStore();
  const sent = [];
  const send = async (text) => sent.push(text);
  const now = Date.parse('2026-12-16T22:00:00+03:00');
  assert.equal(await sendDailyReport(store, send, now, TZ), false);
  await store.upsertDevice(device('b', 'Ноутбук', '2026-12-02 00:00:00'));
  await store.upsertDevice(device('a', 'Компьютер Саши', '2026-12-01 00:00:00'));
  assert.equal(await sendDailyReport(store, send, now, TZ), true);
  assert.deepEqual(sent, ['Компьютер Саши, 16 декабря\nКомпьютер не включался\n\nНоутбук, 16 декабря\nКомпьютер не включался']);
  await assert.rejects(sendDailyReport(store, async () => { throw new Error('сбой'); }, now, TZ), /сбой/);
});

test('кнопка «Отправить в MAX»: только для вошедшего родителя', async () => {
  const sent = [];
  let fail = false;
  const t = setup({ sendToMax: async (text) => { if (fail) throw new Error('MAX ответил 403'); sent.push(text); } });
  await t.store.upsertDevice(device('a', 'Компьютер Саши', '2026-12-01 00:00:00'));
  const path = '/api/devices/a/report/send';
  assert.equal((await t.call('GET', '/api/me')).body.max, false);
  assert.equal((await t.call('POST', path, { day: '2026-12-16' })).status, 401);
  await t.call('POST', '/api/login', { password: config.PARENT_PASSWORD });
  assert.equal((await t.call('GET', '/api/me')).body.max, true);
  assert.equal((await t.call('POST', path, { day: 'вчера' })).status, 400);
  assert.equal((await t.call('POST', path, { day: '2026-12-16' })).status, 200);
  assert.deepEqual(sent, ['Компьютер Саши, 16 декабря\nКомпьютер не включался']);
  fail = true;
  const bad = await t.call('POST', path, { day: '2026-12-16' });
  assert.equal(bad.status, 502);
  assert.match(bad.body.error, /403/);
});
