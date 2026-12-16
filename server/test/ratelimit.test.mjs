import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter } from '../src/core/ratelimit.js';
import { setup } from './helpers.mjs';

test('RateLimiter: окно и сброс', () => {
  const l = new RateLimiter({ limit: 2, windowMs: 1000 });
  l.hit('a', 0);
  l.hit('a', 100);
  assert.equal(l.blocked('a', 200), true);
  assert.equal(l.blocked('b', 200), false);
  assert.equal(l.retryAfter('a', 200), 1);
  assert.equal(l.blocked('a', 1001), false);
});

test('перебор пароля и неверные токены упираются в 429', async () => {
  const t = setup();
  const ip = { 'x-pc-client-ip': '203.0.113.7' };
  for (let i = 0; i < 10; i++) assert.equal((await t.call('POST', '/api/login', { password: 'x' }, ip)).status, 401);
  assert.equal((await t.call('POST', '/api/login', { password: 'parent-pass-1' }, ip)).status, 429);
  // с другого IP вход работает
  assert.equal((await t.call('POST', '/api/login', { password: 'parent-pass-1' }, { 'x-pc-client-ip': '198.51.100.1' })).status, 200);

  const bad = { ...ip, Authorization: 'Bearer ' + 'b'.repeat(43) };
  for (let i = 0; i < 30; i++) assert.equal((await t.call('POST', '/api/v1/snapshots', {}, bad)).status, 401);
  assert.equal((await t.call('POST', '/api/v1/snapshots', {}, bad)).status, 429);
});
