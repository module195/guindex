import test from 'node:test';
import assert from 'node:assert/strict';

const { parsePositiveInt, parseNonNegativeInt } = await import('../dist/utils/env.js');

test('env: vazio é ausente, sobra no fim vale pela parte numérica', () => {
  assert.equal(parsePositiveInt('', 7), 7);
  assert.equal(parsePositiveInt('  ', 7), 7);
  assert.equal(parsePositiveInt('1500ms', 7), 1500);
  assert.equal(parsePositiveInt('1e3', 7), 1000);
  assert.equal(parsePositiveInt('abc', 7), 7);
  assert.equal(parseNonNegativeInt('0', 7), 0);
});
