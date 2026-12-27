import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitText, sendMax, maxTarget, eveningText, MAX_API } from '../src/core/max.js';
import { isEveningTimer } from '../src/yandex/handler.js';
import { setup } from './helpers.mjs';

async function addDevice(call, name) {
  const code = await call('POST', '/api/devices/pair-code', { name });
  return (await call('POST', '/api/v1/devices/register', { code: code.body.code })).body;
}

const MAX = { MAX_BOT_TOKEN: 'bot-token', MAX_CHAT_ID: '-7123' };

test('куда слать: чат, пользователь или не настроено', () => {
  assert.deepEqual(maxTarget(MAX), { chat_id: '-7123' });
  assert.deepEqual(maxTarget({ MAX_BOT_TOKEN: 't', MAX_USER_ID: '42' }), { user_id: '42' });
  assert.equal(maxTarget({ MAX_BOT_TOKEN: 't' }), null);
  assert.equal(maxTarget({ MAX_CHAT_ID: '1' }), null);
  assert.equal(maxTarget({ MAX_BOT_TOKEN: 't', MAX_CHAT_ID: 'abc' }), null);
});

test('длинный текст делится по абзацам, куски не длиннее предела', () => {
  assert.deepEqual(splitText('коротко'), ['коротко']);
  const text = Array.from({ length: 30 }, (_, i) => `Абзац ${i}\n${'x'.repeat(180)}`).join('\n\n');
  const parts = splitText(text, 1000);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((p) => p.length <= 1000 && p.startsWith('Абзац')));
  assert.equal(parts.join('\n\n'), text);
  assert.ok(splitText('y'.repeat(2500), 1000).every((p) => p.length <= 1000));
});

test('sendMax: токен в заголовке, chat_id в адресе, ошибка API понятна', async () => {
  const calls = [];
  const ok = async (url, init) => (calls.push({ url, init }), new Response('{}', { status: 200 }));
  assert.equal(await sendMax(MAX, 'привет', { fetchImpl: ok }), 1);
  assert.equal(calls[0].url, `${MAX_API}/messages?chat_id=-7123`);
  assert.equal(calls[0].init.headers.Authorization, 'bot-token');
  assert.deepEqual(JSON.parse(calls[0].init.body), { text: 'привет' });

  const denied = async () => new Response(JSON.stringify({ code: 'chat.denied', message: 'no access' }), { status: 403 });
  await assert.rejects(sendMax(MAX, 'x', { fetchImpl: denied }), /403: у бота нет доступа к чату.*\(no access\)/);
  await assert.rejects(sendMax({}, 'x', { fetchImpl: ok }), /не настроен/);
});

test('кнопка «Отправить в MAX»: отчёт за день уходит ботом', async () => {
  const sent = [];
  const { call, store } = setup({ extraConfig: MAX });
  await call('POST', '/api/login', { password: 'parent-pass-1' });
  assert.equal((await call('GET', '/api/me')).body.max, true);
  await addDevice(call, 'Ноутбук');
  const dev = (await store.listDevices())[0];
  assert.ok(dev);

  // без бота
  const plain = setup();
  await plain.call('POST', '/api/login', { password: 'parent-pass-1' });
  assert.equal((await plain.call('GET', '/api/me')).body.max, false);

  // с подменённой отправкой
  const { createApi } = await import('../src/core/api.js');
  const { config } = await import('./helpers.mjs');
  const api = createApi({ store, config: { ...config, ...MAX }, sendMax: async (cfg, text) => (sent.push(text), 1) });
  const login = await api(new Request('http://localhost/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'parent-pass-1' }) }));
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const res = await api(new Request(`http://localhost/api/devices/${dev.id}/report/send`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ day: '2026-12-20' }),
  }));
  assert.equal(res.status, 200);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^Ноутбук, /);

  const failing = createApi({ store, config: { ...config, ...MAX }, sendMax: async () => { throw new Error('MAX ответил 401: неверный токен бота'); } });
  const bad = await failing(new Request(`http://localhost/api/devices/${dev.id}/report/send`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: '{}' }));
  assert.equal(bad.status, 502);
  assert.match((await bad.json()).error, /неверный токен/);
});

test('вечерний отчёт: все компьютеры одним текстом; таймер отличается по payload', async () => {
  const { call, store } = setup();
  await call('POST', '/api/login', { password: 'parent-pass-1' });
  await addDevice(call, 'Первый');
  await new Promise((r) => setTimeout(r, 5));
  await addDevice(call, 'Второй');
  const text = await eveningText(store, '2026-12-20', 'Europe/Moscow');
  assert.match(text, /^Первый, [\s\S]*\n\nВторой, /);

  const timer = (payload) => ({ messages: [{ event_metadata: { event_type: 'yandex.cloud.events.serverless.triggers.TimerMessage' }, details: { trigger_id: 'a', payload } }] });
  assert.equal(isEveningTimer(timer('evening')), true);
  assert.equal(isEveningTimer(timer(undefined)), false);
  assert.equal(isEveningTimer({ httpMethod: 'GET' }), false);
});
