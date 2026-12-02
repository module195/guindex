import test from 'node:test';
import assert from 'node:assert/strict';

const { TokenCache } = await import('../dist/utils/token-cache.js');

test('TokenCache: fresh respeita o prazo, last lê o vencido', () => {
  const cache = new TokenCache(60_000);
  cache.set('a', 1);
  assert.equal(cache.fresh('a'), 1);
  cache.expire('a');
  assert.equal(cache.fresh('a'), undefined);
  assert.equal(cache.last('a'), 1);
  assert.equal(cache.fresh('b'), undefined);
});

test('TokenCache: uma consulta por token de cada vez', async () => {
  const cache = new TokenCache(60_000);
  let calls = 0;
  let release;
  const fetch = () => {
    calls++;
    return new Promise((resolve) => (release = resolve));
  };
  const first = cache.shared('a', fetch);
  const second = cache.shared('a', fetch);
  const other = cache.shared('b', () => Promise.resolve('b'));
  assert.equal(first, second);
  assert.equal(calls, 1);
  release('a');
  assert.equal(await first, 'a');
  assert.equal(await other, 'b');
  await cache.shared('a', () => Promise.resolve('again'));
  assert.equal(calls, 1);
});
