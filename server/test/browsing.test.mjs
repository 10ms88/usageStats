import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTitle, searchQuery } from '../src/core/browsing.js';
import { setup, snapshot, msk } from './helpers.mjs';

test('заголовок без хвоста браузера и счётчика уведомлений', () => {
  assert.equal(normalizeTitle('(3) ВКонтакте — Яндекс Браузер'), 'ВКонтакте');
  assert.equal(normalizeTitle('YouTube - Google Chrome'), 'YouTube');
  assert.equal(normalizeTitle('Download — Личный: Microsoft Edge'), 'Download');
  assert.equal(normalizeTitle('Кейкапы купить на OZON'), 'Кейкапы купить на OZON');
});

test('поисковые запросы из заголовка страницы выдачи', () => {
  assert.deepEqual(searchQuery('кейкапы для клавиатуры — Яндекс: нашлось 2 млн результатов'), { engine: 'Яндекс', query: 'кейкапы для клавиатуры' });
  assert.deepEqual(searchQuery('как пройти уровень 5 — Яндекс: ничего не нашлось'), { engine: 'Яндекс', query: 'как пройти уровень 5' });
  assert.deepEqual(searchQuery('котики — Поиск в Яндексе — Яндекс Браузер'), { engine: 'Яндекс', query: 'котики' });
  assert.deepEqual(searchQuery('котики: 2 тыс. изображений найдено в Яндекс Картинках — Яндекс Картинки'), { engine: 'Яндекс Картинки', query: 'котики' });
  assert.deepEqual(searchQuery('minecraft моды - Поиск в Google'), { engine: 'Google', query: 'minecraft моды' });
  assert.equal(searchQuery('Кейкапы купить на OZON'), null);
  assert.equal(searchQuery('Яндекс'), null);
  assert.equal(searchQuery('Погода в Москве — Яндекс Погода'), null);
});

test('время по вкладкам браузера и запросы попадают в отчёт', async (ctx) => {
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-20T20:00:00+03:00') });
  const t = setup();
  assert.equal((await t.call('POST', '/api/login', { password: 'parent-pass-1' })).status, 200);
  const code = await t.call('POST', '/api/devices/pair-code', { name: 'ПК' });
  const dev = (await t.call('POST', '/api/v1/devices/register', { code: code.body.code })).body;
  const auth = { Authorization: `Bearer ${dev.token}` };

  const send = async (seq, hhmm, browser) => {
    const s = snapshot(dev.device_id, seq, msk(hhmm, '2026-12-20'), [['browser.exe', msk('19:00', '2026-12-20'), 'Yandex with voice assistant Alice'], ['notepad.exe', msk('19:00', '2026-12-20')]]);
    Object.assign(s.processes[0], browser);
    s.processes[1].window_title = 'Без имени — Блокнот';
    s.processes[1].foreground_seconds = 30;
    const r = await t.call('POST', '/api/v1/snapshots', s, auth);
    assert.equal(r.status, 202, JSON.stringify(r.body));
  };
  // агент 0.5.0: время по каждому заголовку
  await send(1, '19:05', {
    foreground: true, foreground_seconds: 290, window_title: 'Кейкапы купить на OZON',
    titles: [
      { title: 'Кейкапы купить на OZON', seconds: 200 },
      { title: 'кейкапы — Яндекс: нашлось 2 млн результатов', seconds: 90 },
    ],
  });
  // старый агент: только заголовок последнего окна
  await send(2, '19:10', { foreground_seconds: 120, window_title: 'Кейкапы купить на OZON' });
  await send(3, '19:15', { foreground_seconds: 60, titles: [{ title: 'Кейкапы — Яндекс: нашлось 3 млн результатов — Яндекс Браузер', seconds: 60 }] });

  const rep = (await t.call('GET', `/api/devices/${dev.device_id}/report?day=2026-12-20`)).body;
  assert.deepEqual(rep.browsing.searches.map((s) => [s.query, s.engine, s.seconds, s.first, s.browser]), [
    ['кейкапы', 'Яндекс', 150, '19:05', 'Yandex with voice assistant Alice'],
  ]);
  assert.deepEqual(rep.browsing.pages.map((p) => [p.title, p.seconds, p.minutes]), [['Кейкапы купить на OZON', 320, 5]]);
  // в тексте отчёта поиска нет, только на странице
  assert.doesNotMatch(rep.text, /Искали|кейкапы/);
  // блокнот — не браузер
  assert.ok(!rep.browsing.pages.some((p) => p.title.includes('Блокнот')));

  const bad = snapshot(dev.device_id, 4, msk('19:20', '2026-12-20'), [['browser.exe', null]]);
  bad.processes[0].titles = [{ title: 'x', seconds: 99999 }];
  assert.equal((await t.call('POST', '/api/v1/snapshots', bad, auth)).status, 400);
});
