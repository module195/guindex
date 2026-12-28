// Addon de link direto ("direct": true em STREMIO_ADDON_SOURCES): toca do servidor
// dele, sem debrid, com o nome de arquivo montado para o AIOStreams. As respostas são
// as reais do FenixFlix (28/12/2026), só com os links trocados. Roda contra o build: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MockAgent, setGlobalDispatcher } from 'undici';

process.env.STREMIO_ADDON_SOURCES = JSON.stringify([
  { name: 'FenixFlix', url: 'https://addon.example/audio=dublado%7Cfallback=1/manifest.json', direct: true },
  { name: 'Torrents', url: 'https://torrents.example/' },
]);

const mockAgent = new MockAgent();
mockAgent.disableNetConnect();
setGlobalDispatcher(mockAgent);

const fixture = JSON.parse(readFileSync(new URL('./fixtures/fenixflix-direct-2026-12-28.json', import.meta.url), 'utf8'));
const { SOURCES } = await import('../dist/config/sources.js');
const { addonBaseUrl, StremioAddonProvider } = await import('../dist/services/stremio-addon-provider.js');
const { StreamService } = await import('../dist/services/stream-service.js');
const { TitleMetadata } = await import('../dist/services/torrent-indexer-metadata.js');
const { StreamController } = await import('../dist/controllers/stream-controller.js');

const HASH = '0123456789abcdef0123456789abcdef01234567';
const direct = SOURCES.find((source) => source.name === 'FenixFlix');
const torrents = SOURCES.find((source) => source.name === 'Torrents');

const cinemeta = (type, id, meta) => TitleMetadata.cinemetaCache.set(`${type}:${id}`, { data: meta, ts: Date.now() });
const reply = (origin, path, body) => mockAgent.get(origin).intercept({ path }).reply(200, body);
const replyDirect = (id, body) => reply('https://addon.example', `/audio=dublado%7Cfallback=1/stream/${id}.json`, body);
const toStremio = (stream) => StreamService.createStreamMetadata(stream, stream.url, { viaDebrid: false });

test('a URL do addon vale com ou sem /manifest.json', () => {
  assert.equal(addonBaseUrl('https://a.example/x/manifest.json'), 'https://a.example/x');
  assert.equal(addonBaseUrl(' https://a.example/x/ '), 'https://a.example/x');
  assert.equal(addonBaseUrl('https://a.example'), 'https://a.example');
});

test('filme: nome com título, ano, resolução e idioma, sem inventar codec, fonte ou extensão', async () => {
  cinemeta('movie', 'tt0816692', { name: 'Interstellar', year: '2014' });
  replyDirect('movie/tt0816692', fixture['movie/tt0816692']);
  const streams = await direct.getStreams('movie', 'tt0816692');
  assert.equal(streams.length, 9);

  const first = toStremio(streams[0]);
  assert.equal(first.url, 'https://stream.addon.example/ff/r/0');
  assert.equal(first.behaviorHints.filename, 'Interestelar.2014.2160p.PT-BR');
  assert.equal(first.behaviorHints.videoSize, 6609592791);
  assert.equal(first.behaviorHints.indexer, 'FenixFlix Atlas');
  assert.equal(first.behaviorHints.bingeGroup, 'guindex|direct|FenixFlix Atlas|4K');
  assert.equal(first.behaviorHints.notWebReady, true);
  // Sem selo de debrid: o AIOStreams trata como http
  for (const field of ['service', 'cached', 'torboxReady', 'realDebridReady']) {
    assert.equal(field in first.behaviorHints, false, field);
  }
  assert.doesNotMatch(first.name, /TB|RD/);

  const dual = toStremio(streams.find((stream) => /Dual/.test(stream.title)));
  assert.deepEqual(dual.languages, ['Portuguese', 'English']);
  assert.equal(dual.behaviorHints.notWebReady, undefined);
});

test('série: temporada e episódio do pedido, sem o ano', async () => {
  cinemeta('series', 'tt0903747', { name: 'Breaking Bad', releaseInfo: '2008-2013' });
  replyDirect('series/tt0903747:1:1', fixture['series/tt0903747:1:1']);
  const streams = await direct.getStreams('series', 'tt0903747:1:1');
  assert.deepEqual(
    streams.map((stream) => toStremio(stream).behaviorHints.filename),
    ['Breaking.Bad.S01E01.720p.PT-BR', 'Breaking.Bad.S01E01.720p.PT-BR'],
  );
});

test('kitsu: o id da obra não vira temporada', async () => {
  replyDirect('series/kitsu:7442:1', {
    streams: [{ name: 'X 1080p', title: '🐦‍🔥 Attack on Titan\n🇧🇷 Dublado\n🔥 Natsu', url: 'https://s.example/1' }],
  });
  const [stream] = await direct.getStreams('series', 'kitsu:7442:1');
  assert.equal(stream.fileName, 'Attack.on.Titan.E01.1080p');
});

test('título do addon sem o nome da obra: vale o do Cinemeta; legendado vira Subs', async () => {
  cinemeta('movie', 'tt1375666', { name: 'Inception', year: '2010' });
  replyDirect('movie/tt1375666', {
    streams: [{ name: 'X', title: '1080p Legendado', audioLanguages: ['en'], url: 'https://s.example/1' }],
  });
  const [stream] = await direct.getStreams('movie', 'tt1375666');
  assert.equal(toStremio(stream).behaviorHints.filename, 'Inception.2010.1080p.ENG.Subs');
});

test('sem Cinemeta, o stream sai com o título do addon e sem ano', async () => {
  mockAgent.get('https://v3-cinemeta.strem.io').intercept({ path: '/meta/movie/tt0000001.json' }).reply(503, '');
  replyDirect('movie/tt0000001', { streams: [{ name: 'X 720p', title: 'Um Filme', url: 'https://s.example/1' }] });
  const [stream] = await direct.getStreams('movie', 'tt0000001');
  assert.equal(stream.fileName, 'Um.Filme.720p');
});

test('torrent de addon direct segue pelo debrid, e o JSON do addon não liga o direct', async () => {
  cinemeta('movie', 'tt0137523', { name: 'Fight Club', year: '1999' });
  replyDirect('movie/tt0137523', { streams: [{ name: 'X 1080p', title: 'Clube da Luta', infoHash: HASH }] });
  assert.equal((await direct.getStreams('movie', 'tt0137523'))[0].direct, undefined);

  reply('https://torrents.example', '/stream/movie/tt0137523.json', {
    streams: [{ name: 'X 1080p', title: 'Clube da Luta', url: 'https://s.example/1', direct: true }],
  });
  assert.equal((await torrents.getStreams('movie', 'tt0137523'))[0].direct, undefined);
});

test('/stream com TorBox: link direto toca na hora, então vem antes dos que faltam baixar, e fora do limite do TorBox', async () => {
  const id = 'tt7000001';
  cinemeta('movie', id, { name: 'Filme', year: '2020' });
  SOURCES.splice(0, SOURCES.length, direct, new StremioAddonProvider('Torrents', 'https://torrents.example'));
  const hashes = Array.from({ length: 20 }, (_, index) => String(index).padStart(40, 'a'));
  reply('https://torrents.example', `/stream/movie/${id}.json`, {
    streams: hashes.map((infoHash) => ({ name: 'T 1080p', title: 'Filme 1080p 2 GB', infoHash })),
  });
  replyDirect(`movie/${id}`, { streams: [{ name: 'F 4K', title: 'Filme\n⚡ Zeus', url: 'https://s.example/4k' }] });
  mockAgent
    .get('https://api.torbox.app')
    .intercept({ path: /checkcached/, method: () => true })
    .reply(200, { success: true, data: {} })
    .persist();

  const { streams } = await new StreamController().handleStreamRequest({
    type: 'movie',
    id,
    extra: { debridProvider: 'torbox', torboxToken: 'token-de-teste', requestBaseUrl: 'https://guindex.example' },
  });
  assert.equal(streams[0].url, 'https://s.example/4k');
  assert.equal(streams.filter((stream) => stream.url.includes('/resolve')).length, 15);
  assert.equal(streams.length, 16);
});
