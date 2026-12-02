import test from 'node:test';
import assert from 'node:assert/strict';

const { appendFilenameTag } = await import('../dist/services/audio-language.js');
const { TorrentParser } = await import('../dist/services/torrent-parser.js');

test('rótulo de codec no fim do nome não é extensão de arquivo', () => {
  assert.equal(appendFilenameTag('Cidade.de.Deus.2002.DVDRip.XviD', 'PT-BR'), 'Cidade.de.Deus.2002.DVDRip.XviD.PT-BR');
  assert.equal(appendFilenameTag('Cidade.de.Deus.2002.mkv', 'PT-BR'), 'Cidade.de.Deus.2002.PT-BR.mkv');
  assert.match(new TorrentParser().cleanIndexerTitle('Cidade.de.Deus.2002.DVDRip.XviD'), /XviD$/);
});


test('dedup: o mesmo torrent em base32 e em hex tem a mesma chave', () => {
  const parser = new TorrentParser();
  const hex = 'b37e47e4f9c3c0d1a0a0d2b0f1d5ad4f6e8c9a01';
  const base32 = 'WN7EPZHZYPANDIFA2KYPDVNNJ5XIZGQB';
  assert.equal(parser.getTorrentDedupKey({ info_hash: base32 }), hex);
  assert.equal(parser.getTorrentDedupKey({ info_hash: hex.toUpperCase() }), hex);
  assert.equal(parser.getDedupeKey({ infoHash: base32 }), hex);
  assert.equal(parser.getDedupeKey({ magnet: `magnet:?xt=urn:btih:${base32}` }), hex);
});
