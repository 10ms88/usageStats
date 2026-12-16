import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dayBounds, localDay, localHHMM, formatMinutes, mergeIntervals, totalMinutes } from '../src/core/time.js';

test('границы московского дня', () => {
  const { start, end } = dayBounds('2026-12-16', 'Europe/Moscow');
  assert.equal(new Date(start).toISOString(), '2026-12-15T21:00:00.000Z');
  assert.equal(new Date(end).toISOString(), '2026-12-16T21:00:00.000Z');
});

test('день с переходом на летнее время длится 23 часа', () => {
  const { start, end } = dayBounds('2026-03-29', 'Europe/Berlin');
  assert.equal((end - start) / 3600000, 23);
});

test('местные дата и время', () => {
  const ms = Date.parse('2026-12-16T22:30:00Z');
  assert.equal(localDay(ms, 'Europe/Moscow'), '2026-12-17');
  assert.equal(localHHMM(ms, 'Europe/Moscow'), '01:30');
});

test('формат минут и интервалы', () => {
  assert.equal(formatMinutes(40), '40 мин');
  assert.equal(formatMinutes(155), '2 ч 35 мин');
  assert.equal(formatMinutes(120), '2 ч');
  assert.deepEqual(mergeIntervals([[5, 10], [0, 6], [20, 30]]), [[0, 10], [20, 30]]);
  assert.equal(totalMinutes([[0, 60000], [30000, 120000]]), 2);
});
