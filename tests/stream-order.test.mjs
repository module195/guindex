// Ordem da lista, avisos na descrição e grupo do "próximo episódio". Roda contra o build: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { orderStreams, limitDirectCopies } = await import('../dist/services/stream-order.js');
const { StreamService } = await import('../dist/services/stream-service.js');

const GB = 1024 ** 3;
const PT = ['Portuguese'];
const EN = ['English'];
const HASH = 'a'.repeat(40);
const entry = (id, { ready = true, size = 1, languages = PT, ...source } = {}) => ({
  source: { id, quality: '1080p', ...source },
  meta: { id, languages, behaviorHints: { torboxReady: source.direct ? undefined : ready, videoSize: size * GB } },
});
const order = (entries, directCounts = true) => orderStreams(entries, directCounts).map(({ meta }) => meta.id);

test('imagem de verdade, depois pronto, depois dublado, depois resolução', () => {
  assert.deepEqual(
    order([
      entry('baixar-4k', { ready: false, quality: '4K', size: 60 }),
      entry('ingles-4k', { quality: '4K', languages: EN, size: 25 }),
      entry('cam', { cam: true, size: 9 }),
      entry('sem-idioma', { languages: [] }),
      entry('dublado-720', { quality: '720p' }),
      entry('dublado-1080', { size: 2 }),
      entry('dublado-1080-maior', { size: 5 }),
      entry('3d', { is3d: true, size: 20 }),
      entry('saga', { uncertainEpisode: true }),
    ]),
    ['dublado-1080-maior', 'dublado-1080', 'dublado-720', 'sem-idioma', 'ingles-4k', 'baixar-4k', '3d', 'cam', 'saga'],
  );
});

test('link direto: junto dos prontos no TorBox, no meio dos torrents sem o selo do debrid', () => {
  const list = [entry('direto', { direct: true, quality: '4K' }), entry('baixar', { ready: false }), entry('pronto')];
  assert.deepEqual(order(list), ['pronto', 'direto', 'baixar']);
  assert.deepEqual(order(list, false), ['pronto', 'baixar', 'direto']);
  // Antes ia para o fim da lista, abaixo do estrangeiro e do CAM
  const rest = [
    entry('ingles', { ready: false, languages: EN }), entry('cam', { cam: true }), entry('dublado-720', { ready: false, quality: '720p' }),
    entry('direto', { direct: true }), entry('dublado', { ready: false }),
  ];
  assert.deepEqual(order(rest, false), ['dublado', 'direto', 'dublado-720', 'ingles', 'cam']);
});

test('fora do debrid, o torrent sem seeders vem depois', () => {
  assert.deepEqual(
    order([entry('morto', { ready: false, seeders: 0, size: 9 }), entry('vivo', { ready: false, seeders: 3 })]),
    ['vivo', 'morto'],
  );
});

test('cópias do mesmo vídeo por link direto: a primeira e uma reserva', () => {
  const copy = (id, extra = {}) => ({ id, direct: true, quality: '4K', size: 8, languages: PT, ...extra });
  const kept = limitDirectCopies([
    copy('Atlas'), copy('Zeus'), copy('Badger'), copy('Magix', { size: 3 }),
    copy('sem-tamanho-1', { size: undefined }), copy('sem-tamanho-2', { size: undefined }), copy('sem-tamanho-3', { size: undefined }),
    { id: 'torrent', quality: '4K', size: 8, languages: PT },
  ]).map((stream) => stream.id);
  assert.deepEqual(kept, ['Atlas', 'Zeus', 'Magix', 'sem-tamanho-1', 'sem-tamanho-2', 'sem-tamanho-3', 'torrent']);
});

const torrent = (extra) => ({ infoHash: HASH, fileName: 'Filme 1080p', rawFileName: 'Filme.1080p-GRUPO', quality: '1080p', ...extra });
const describe = (extra, options = {}) =>
  StreamService.createStreamMetadata(torrent(extra), 'https://x.example/resolve', { debridProvider: 'torbox', ...options });

test('a descrição diz o áudio e o que acontece ao tocar', () => {
  assert.match(describe({ languages: ['Portuguese', 'English'], cached: true }).title, /🔊 Dublado em português \+ inglês\n▶️ Toca na hora/);
  assert.match(describe({ languages: EN, subtitled: true }).title, /🔊 Áudio: inglês, legendado\n⏳ Ainda não está no TorBox/);
  assert.match(describe({ languages: EN }).title, /sem áudio em português/);
  assert.match(describe({}).title, /Idioma não informado pela fonte/);
});

test('CAM e 3D aparecem no nome; a nota do site não parece dado técnico', () => {
  assert.match(describe({ cam: true }).name, /1080p ⚠️ CAM$/);
  assert.match(describe({ cam: true, quality: 'CAM' }).name, /CAM ⚠️$/);
  assert.match(describe({ is3d: true }).name, / 3D$/);
  assert.match(describe({ videoQuality: '10' }).title, /Vídeo: nota 10 de 10/);
});

test('pack sem o tamanho do episódio: o total vai como tamanho da pasta e não na descrição', () => {
  const pack = describe({ size: 20 * GB, packSize: true });
  assert.equal(pack.behaviorHints.videoSize, undefined);
  assert.equal(pack.size, undefined);
  assert.equal(pack.behaviorHints.folderSize, 20 * GB);
  // O AIOStreams lê tamanho no texto quando falta o videoSize
  assert.doesNotMatch(pack.title, /\d\s*GB/);
});

test('próximo episódio: o grupo é a qualidade e o idioma, para a maratona passar de um pacote para outro', () => {
  const group = (extra, options) => describe(extra, options).behaviorHints.bingeGroup;
  const pack = { languages: PT, rawFileName: 'Show.S01.1080p.WEB-DL-GRUPO' };
  const next = { languages: PT, infoHash: 'b'.repeat(40), rawFileName: 'Show.S02E01.1080p.WEB-DL-OUTRO.mkv' };
  assert.equal(group(pack), group(next));
  assert.equal(group(pack, { debridReady: true }), group(next), 'o que ainda baixa não quebra a sequência');
  assert.notEqual(group(pack), group({ ...next, languages: EN }));
  assert.notEqual(group(pack), group({ ...next, quality: '720p' }));
  assert.notEqual(group(pack), group({ ...next, cam: true }));
  assert.notEqual(group(pack), group({ ...next, uncertainEpisode: true }));
});

test('a descrição diz a imagem, os episódios do pacote e o dublado sem o original', () => {
  const title = (extra) => describe(extra).title;
  assert.match(title({ rawFileName: 'Filme.2026.2160p.WEB-DL.DV.HDR10.DUAL' }), /🎞️ Dolby Vision · HDR · WEB-DL/);
  assert.doesNotMatch(title({ rawFileName: 'Filme.1080p' }), /🎞️/);
  assert.match(title({ rawFileName: 'Filme.DVDSCR.XviD' }), /⚠️ Cópia de divulgação/);
  assert.match(title({ coveredEpisodes: [1, 2, 3] }), /📦 Traz os episódios 1 a 3/);
  assert.match(title({ coveredEpisodes: [1, 2] }), /📦 Traz os episódios 1 e 2/);
  assert.match(title({ opensEpisode: true, context: { season: 2, episode: 5 } }), /abre o episódio 5 da temporada 2/);
  assert.match(title({ languages: PT, rawFileName: 'Filme.1080p.DUAL.5.1' }), /🔊 Dublado em português \+ áudio original/);
  assert.match(title({ languages: PT, rawFileName: 'Filme.1080p.Dublado' }), /🔊 Dublado em português\n/);
  assert.match(title({ languages: PT, originalPortuguese: true }), /🔊 Áudio original em português/);
  assert.match(title({ subtitled: true }), /🔊 Áudio original, legendado/);
});

test('Real-Debrid: o nome diz o site e nunca "Unknown"', () => {
  const name = (extra) => describe(extra, { debridProvider: 'realdebrid' }).name;
  assert.match(name({ source: 'BluDV' }), /\n1080p · BluDV$/);
  assert.match(name({ source: 'BluDV', quality: undefined }), /\nBluDV$/);
  assert.match(name({ quality: undefined }), /\nResolução não informada$/);
});
