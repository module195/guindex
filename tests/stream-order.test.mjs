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

test('pronto, depois imagem de verdade, depois dublado, depois resolução', () => {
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
    ['dublado-1080-maior', 'dublado-1080', 'dublado-720', 'sem-idioma', 'ingles-4k', '3d', 'cam', 'saga', 'baixar-4k'],
  );
});

test('link direto: junto dos prontos no TorBox, no fim sem o selo do debrid', () => {
  const list = [entry('direto', { direct: true, quality: '4K' }), entry('baixar', { ready: false }), entry('pronto')];
  assert.deepEqual(order(list), ['pronto', 'direto', 'baixar']);
  assert.deepEqual(order(list, false), ['pronto', 'baixar', 'direto']);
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

test('próximo episódio: o avulso segue pelo tipo do release, o pack pelo torrent', () => {
  const group = (extra) => describe(extra).behaviorHints.bingeGroup;
  const e1 = { singleEpisode: true, languages: PT, rawFileName: 'Show.S01E01.1080p.WEB-DL-GRUPO.mkv' };
  const e2 = { ...e1, infoHash: 'b'.repeat(40), rawFileName: 'Show.S01E02.1080p.WEB-DL-GRUPO.mkv' };
  assert.equal(group(e1), group(e2));
  assert.notEqual(group(e1), group({ ...e2, languages: EN }));
  assert.notEqual(group(e1), group({ ...e2, quality: '720p' }));
  assert.equal(group({}), `guindex|torbox|${HASH}`);
});
