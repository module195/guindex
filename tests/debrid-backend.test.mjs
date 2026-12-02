import test from 'node:test';
import assert from 'node:assert/strict';

const { debridBackend, tokenFor, tokensFor } = await import('../dist/services/debrid.js');
const { RealDebridService } = await import('../dist/services/realdebrid-service.js');

test('debridBackend: sem provedor usa o Real-Debrid', () => {
  assert.equal(debridBackend().provider, 'realdebrid');
  assert.equal(debridBackend('torbox').provider, 'torbox');
});

test('debridBackend: só o TorBox toca WebDL e corta a resposta', () => {
  assert.equal(debridBackend('torbox').playsHttpLinks, true);
  assert.equal(debridBackend('torbox').trimsResponse, true);
  assert.equal(debridBackend('realdebrid').playsHttpLinks, false);
  assert.equal(debridBackend('realdebrid').trimsResponse, false);
});

test('debridBackend: o bloqueio infringing_file é só do Real-Debrid', () => {
  const hash = 'e'.repeat(40);
  RealDebridService.markBlocked(hash);
  assert.equal(debridBackend('realdebrid').isBlocked(hash), true);
  assert.equal(debridBackend('torbox').isBlocked(hash), false);
});

test('debridBackend: RD sem lista da conta em memória não sabe nada', () => {
  assert.equal(debridBackend('realdebrid').knownAvailability('token-sem-lista'), undefined);
  assert.equal(typeof debridBackend('torbox').knownAvailability('qualquer'), 'function');
});

test('tokenFor e tokensFor usam o campo do provedor', () => {
  const tokens = { realdebridToken: 'rd', torboxToken: 'tb' };
  assert.equal(tokenFor('torbox', tokens), 'tb');
  assert.equal(tokenFor('realdebrid', tokens), 'rd');
  assert.deepEqual(tokensFor('torbox', 'x'), { torboxToken: 'x' });
  assert.deepEqual(tokensFor('realdebrid', 'x'), { realdebridToken: 'x' });
});
