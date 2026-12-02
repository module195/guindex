import test from 'node:test';
import assert from 'node:assert/strict';

const { appendFilenameTag } = await import('../dist/services/audio-language.js');
const { TorrentParser } = await import('../dist/services/torrent-parser.js');
const { parsePositiveInt, parseNonNegativeInt } = await import('../dist/utils/env.js');

test('rótulo de codec no fim do nome não é extensão de arquivo', () => {
  assert.equal(appendFilenameTag('Cidade.de.Deus.2002.DVDRip.XviD', 'PT-BR'), 'Cidade.de.Deus.2002.DVDRip.XviD.PT-BR');
  assert.equal(appendFilenameTag('Cidade.de.Deus.2002.mkv', 'PT-BR'), 'Cidade.de.Deus.2002.PT-BR.mkv');
  assert.match(new TorrentParser().cleanIndexerTitle('Cidade.de.Deus.2002.DVDRip.XviD'), /XviD$/);
});

test('env: vazio é ausente, sobra no fim vale pela parte numérica', () => {
  assert.equal(parsePositiveInt('', 7), 7);
  assert.equal(parsePositiveInt('  ', 7), 7);
  assert.equal(parsePositiveInt('1500ms', 7), 1500);
  assert.equal(parsePositiveInt('1e3', 7), 1000);
  assert.equal(parsePositiveInt('abc', 7), 7);
  assert.equal(parseNonNegativeInt('0', 7), 0);
});
