// Correções da 2ª rodada de usuários simulados (28/12/2026). Os nomes são de releases
// reais do índice. Roda contra o build: npm test
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.BASE_URL = 'https://guindex.example';
process.env.STREMIO_ADDON_SOURCES = '[]';
process.env.STREAM_REOPEN_WAIT_MS = '300';
process.env.TORRENT_INDEXER_REQUEST_BUDGET_MS = '1500';

const { TorrentParser } = await import('../dist/services/torrent-parser.js');
const { reconcileAudioWithRelease, originalLanguageOf } = await import('../dist/services/audio-language.js');
const { stripSiteIntro, decodeHtmlLetters } = await import('../dist/services/title-match.js');
const { TorrentIndexerProvider } = await import('../dist/services/torrent-indexer-provider.js');
const { applyTorrentDetails } = await import('../dist/services/torrent-indexer-streams.js');
const { nextEpisodeId } = await import('../dist/services/torrent-indexer-metadata.js');
const { noteIncompleteSearch, noteUnaired, notifyLateResults } = await import('../dist/services/torrent-indexer-shared.js');
const { SourceService } = await import('../dist/services/source-service.js');
const { StreamController } = await import('../dist/controllers/stream-controller.js');
const { TorboxService } = await import('../dist/services/torbox-service.js');
const { setupRoutes } = await import('../dist/routes/routes.js');

const parser = new TorrentParser();
const IMDB = 'tt0000001';
const dn = (name, hash = 'a'.repeat(40)) => `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(name)}`;
const movie = (targetTitles, releaseYear, extra = {}) => ({ parsed: { imdbId: IMDB }, type: 'movie', targetTitles, releaseYear, localizedTitles: true, ...extra });
const series = (targetTitles, season, episode, extra = {}) => ({
  parsed: { imdbId: IMDB, season, episode }, type: 'series', targetTitles, localizedTitles: true, ...extra,
});
const relevant = (context, title, extra = {}) => parser.isRelevantTorrent({ title, ...extra }, context);

test('sem IMDb, o título emendado em outro é outra obra', () => {
  const panico = movie(['Pânico', 'Scream'], 1996);
  assert.equal(relevant(panico, 'Pânico na Neve - Começos Sangrentos'), false);
  assert.equal(relevant(panico, 'panico na floresta 4.rmvb'), false);
  assert.equal(relevant(panico, 'Pânico 1996 1080p Dublado'), true);
  assert.equal(relevant(movie(['Bacurau'], 2020), 'Bacurau no Mapa 2020 [720p]'), false);
  assert.equal(relevant(movie(['Bacurau'], 2020), 'Bacurau.2019.1080p.BluRay.x264-CADAVER'), true);
  assert.equal(relevant(movie(['300'], 2007), '300 a ascensão do império 2014 1080p bluray 5 1 x264 dual bludv', { imdb: IMDB }), false);
  assert.equal(relevant(movie(['Alien'], 1979), 'Paul - O Alien Fugitivo 1080p', { original_title: 'Paul - O Alien Fugitivo (2011)' }), false);
});

test('IMDb certo com nome sem nenhuma palavra do título: o site errou', () => {
  const himym = series(['How I Met Your Mother'], 3, 5);
  const titanic = { imdb: IMDB, original_title: 'Titanic (1997) Torrent' };
  assert.equal(relevant(himym, 'Titanic 4k Matered Dublado - YTSBR.COM', titanic), false);
  assert.equal(relevant({ ...himym, localizedTitles: false }, 'How I Met Your Mother S03E05', titanic), true);
  const simpsons = series(['Os Simpsons', 'The Simpsons'], 10, 5);
  const page = { imdb: IMDB, original_title: "Bob's Burgers 10ª Temporada" };
  assert.equal(relevant(simpsons, 'Bobs.Burgers.S10E05.1080p.WEB.x264-TBS[rartv]', page), false);
});

test('ano do cinema no Brasil: o relançamento não esconde o clássico', () => {
  assert.equal(relevant(movie(['A Viagem de Chihiro', 'Spirited Away'], 2003), 'A Viagem de Chihiro (2001) 720p Dual Audio', { year: '2001' }), true);
  assert.equal(relevant(movie(['Os Sete Samurais', 'Seven Samurai'], 1956), 'Os Sete Samurais 720p (1954) Dual Áudio BluRay', { year: '1954' }), true);
});

test('temporada: com duas no título, vale a do nome do magnet', () => {
  const page = { imdb: IMDB, magnet_link: dn('Os Simpsons 7 Temporada') };
  const title = 'Os Simpsons 24ª Temporada Os Simpsons 7 Temporada';
  assert.equal(relevant(series(['Os Simpsons'], 7, 1), title, page), true);
  assert.equal(relevant(series(['Os Simpsons'], 24, 1), title, page), false);
});

test('o número do título não é episódio', () => {
  const page = { imdb: IMDB, original_title: '24 Horas 1ª a 8ª Temporada Torrent Download', details: 'https://site.example/24-horas-1a-a-8a-temporada-torrent/' };
  const show = (season, episode) => series(['24 Horas', '24'], season, episode);
  assert.equal(relevant(show(1, 1), '24.S01-S07+Redention.DUAL.EN.BR', page), true);
  assert.equal(relevant(show(8, 1), '24.S01-S07+Redention.DUAL.EN.BR', page), false);
  assert.equal(relevant(show(1, 1), '24 S01E05 720p', page), false);
  assert.equal(relevant(show(1, 1), '24 Horas S01E01 720p'), true);
  const film = { original_title: '24 Horas para o Natal Torrent – WEB-DL 1080p Dual Áudio', magnet_link: dn('24 Horas para o Natal 2018 1080p WEB-DL DUAL') };
  assert.equal(relevant(show(1, 1), '24 Horas para o Natal 2018 1080p WEB-DL DUAL', film), false, 'filme');
});

test('faixa com espaços e especial numerado não servem a outro episódio', () => {
  const kaisen = (episode) => series(['Jujutsu Kaisen'], 2, episode);
  const range = 'Jujutsu Kaisen S02 E 20 23 [1080p][Multi Sub][DUAL]';
  assert.equal(relevant(kaisen(5), range, { imdb: IMDB }), false);
  assert.equal(relevant(kaisen(21), range, { imdb: IMDB }), true);
  assert.equal(relevant(kaisen(5), 'S02EESPECIAL 01 1080P MKV LEGENDADO Jujutsu Kaisen S02SP1 1080p', { imdb: IMDB }), false);
});

test('todos os arquivos dizem o episódio e nenhum é o pedido', () => {
  const files = [{ path: 'The.Last.of.Us.S02E03.1080p.WEB-DL.DUAL.5.1.mkv', size: 3e9 }];
  const page = { imdb: IMDB, files };
  assert.equal(relevant(series(['The Last of Us'], 2, 4), 'The Last of Us 2ª Temporada (2025)', page), false);
  assert.equal(relevant(series(['The Last of Us'], 2, 3), 'The Last of Us 2ª Temporada (2025)', page), true);
});

test('a lista de arquivos do debrid também prova que o episódio não está no pacote', () => {
  const provider = new TorrentIndexerProvider('GuIndex', 'http://127.0.0.1:1');
  const lacks = (files, extra) => {
    const context = series(['Os Simpsons'], 10, 5, extra);
    const stream = provider.mapTorrentToStream({ title: 'Os Simpsons Todas as 23 Temporadas', imdb: IMDB, magnet_link: dn('Os Simpsons Todas as 23 Temporadas') }, 'Os Simpsons', context);
    applyTorrentDetails(stream, { name: 'Os Simpsons', files: files.map((path) => ({ path, size: 3e8 })) });
    return stream.lacksEpisode;
  };
  assert.equal(lacks(['Os Simpsons/S23E04.mkv', 'Os Simpsons/S23E05.mkv', 'leia.txt']), true);
  assert.equal(lacks(['Os Simpsons/S10E05.mkv', 'Os Simpsons/S23E05.mkv']), false);
  assert.equal(lacks(['Os Simpsons/S23E05.mkv', 'Os Simpsons/Homer.mkv']), false, 'um nome sem código deixa a dúvida');
  assert.equal(lacks(['S01E208.mkv'], { absoluteEpisode: 208 }), false, 'número corrido de anime');
});

test('especiais (temporada 0): só o próprio, ou o do ano dele com aviso', () => {
  const sherlock = series(['Sherlock'], 0, 9, { episodeTitle: 'The Abominable Bride', episodeYear: 2016 });
  const check = (title) => {
    const torrent = { title, imdb: IMDB };
    return parser.isRelevantTorrent(torrent, sherlock) ? (parser.hasUncertainEpisode(torrent, sherlock) ? 'aviso' : 'certo') : 'fora';
  };
  assert.equal(check('Sherlock The Abominable Bride 2016 Bluray 1080p Dublado'), 'certo');
  assert.equal(check('sherlock a abominável noiva 2016 1080p bluray x264 dual'), 'aviso');
  assert.equal(check('Sherlock 2ª Temporada 1080p'), 'fora');
  assert.equal(check('Sherlock S04E01 1080p'), 'fora');
});

test('outra fase ou refilmagem sem IMDb entra só com aviso', () => {
  const uncertain = (context, title) => parser.hasUncertainEpisode({ title }, context);
  assert.equal(uncertain(series(['Bleach'], 1, 2), 'Bleach.Thousand-Year.Blood.War.S01E02.1080p.DSNP.WEB.DL.Dual'), true);
  assert.equal(uncertain(series(['Bleach'], 1, 2), 'Bleach S01E02 1080p Dual'), false);
  const tybw = { title: '[LX] Bleach TYBW - E02 [1080p x264 AAC].mkv', original_title: 'Bleach: Thousand-Year Blood War 1ª Temporada Torrent (2022) WEB-DL 1080p' };
  assert.equal(parser.hasUncertainEpisode(tybw, series(['Bleach'], 1, 2, { seasonYear: 2004, seriesEndYear: 2012 })), true, 'a página diz a outra fase');
  const deathNote = series(['Death Note'], 1, 3, { seasonYear: 2006, seriesEndYear: 2007 });
  assert.equal(uncertain(deathNote, 'Death Note 2015 - 03 (1920x1080) [rich_jc]'), true);
});

test('nome ilegível ou com sobras da página dá lugar ao do magnet', () => {
  const named = (title, name, target, extra = {}) => parser.namedTitle({ title, magnet_link: dn(name), ...extra }, target, [target]);
  assert.equal(
    named('Arcane League of Legends 2ª Temporada AO 03 1080P MKV Arcane S02E01 02 03 WEB-DL', 'Arcane S02E01-02-03 WEB-DL 1080p x264 DUAL 5.1', 'Arcane'),
    'Arcane S02E01-02-03 WEB-DL 1080p x264 DUAL 5.1',
  );
  assert.equal(named('720p (brazilian, eng)', '720p', 'Peaky Blinders', { original_title: 'Peaky Blinders 3ª Temporada' }), 'Peaky Blinders 3ª Temporada 720p');
  assert.equal(named('ToyStory520261080pAMZNWEB-DL', 'ToyStory520261080pAMZNWEB-DL', 'Toy Story 5'), 'Toy Story 5 1080p');
  assert.equal(named('300 (1080p)', '300 (1080p)', '300'), '300 (1080p)', 'título feito de número é nome');
  assert.equal(named('Matrix 1999 1080p', 'outra coisa', 'Matrix'), 'Matrix 1999 1080p', 'nome bom fica');
  assert.equal(
    stripSiteIntro('BLURAY 2160P 7 1 REMUX VERSAO ESTENDIDA MKV LEGENDADO The Two Towers 2002 EXTENDED 2160p', ['The Two Towers']),
    'The Two Towers 2002 EXTENDED 2160p',
  );
  assert.equal(decodeHtmlLetters('O Senhor dos AnÃ&copy;is'), 'O Senhor dos Anéis');
  assert.equal(decodeHtmlLetters('Ação Ãguas'), 'Ação Ãguas');
});

test('idioma: o nome do release e o país da obra resolvem o que a página mistura', () => {
  const both = ['Portuguese', 'English'];
  assert.deepEqual(reconcileAudioWithRelease(both, 'Filme.2026.1080p.WEBRip.Dublado', 'English'), ['Portuguese']);
  assert.deepEqual(reconcileAudioWithRelease(['Portuguese'], 'Minions 2026 1080p DUAL 5.1', 'English'), both);
  assert.deepEqual(reconcileAudioWithRelease(['Portuguese'], 'Minions 2026 1080p DUAL 5.1'), ['Portuguese'], 'sem o país, não inventa');
  assert.deepEqual(reconcileAudioWithRelease(both, 'Parasita 2020 [1080p] [DUAL]', 'Korean'), ['Portuguese', 'Korean']);
  assert.deepEqual(reconcileAudioWithRelease(['English'], 'Parasite 2019 BluRay 1080p LEGENDADO', 'Korean'), ['Korean']);
  assert.deepEqual(reconcileAudioWithRelease(both, 'Jurassic World MULTi 1080p HDTS LEGENDADO', 'English'), ['English']);
  assert.deepEqual(reconcileAudioWithRelease(['Portuguese'], 'Jujutsu S02E05 LEGENDADO (Multi Subs)', 'Japanese'), ['Japanese']);
  assert.deepEqual(reconcileAudioWithRelease(both, 'John.Wick.2014.2160p.UHD.BluRay-CM', 'English'), ['English']);
  assert.deepEqual(reconcileAudioWithRelease(both, 'Bacurau 2019 [720p] DUAL', 'Portuguese'), ['Portuguese']);
  assert.equal(originalLanguageOf('Brazil, France'), 'Portuguese');
  assert.equal(originalLanguageOf('India'), undefined);
});

test('resolução: a do 4K HDR, a da página e a que o debrid conhece', () => {
  assert.equal(parser.inferQualityFromTitle('Michael 2026 1080p 2160p WEB-DL DV HDR10'), '2160p');
  const provider = new TorrentIndexerProvider('GuIndex', 'http://127.0.0.1:1');
  const map = (torrent) => provider.mapTorrentToStream({ magnet_link: dn(torrent.title), ...torrent }, 'Filme', movie(['Filme'], 2026));
  assert.equal(map({ title: 'Filme 2026', original_title: 'Filme (2026) 1080p Dublado' }).quality, '1080p');
  const unknown = map({ title: 'Filme 2026', original_title: 'Filme (2026) 720p e 1080p' });
  assert.equal(unknown.quality, undefined);
  applyTorrentDetails(unknown, { name: 'Filme.2026', files: [{ path: 'Filme.2026.720p.mkv', size: 2e9 }, { path: 'leia.txt', size: 1 }] });
  assert.equal(unknown.quality, '720p');
});

test('o mesmo torrent mantém o nome e o site entre uma abertura e outra', () => {
  const { streamBuilder } = new TorrentIndexerProvider('GuIndex', 'http://127.0.0.1:1');
  const context = movie(['Filme'], 2026);
  const open = (torrent) => streamBuilder.collectStreamsFromTorrents([torrent], 'Filme', context, new Set(), new Map(), 10)[0];
  const good = { title: 'Filme 2026 1080p DUAL', size: '4 GB', seed_count: 3, magnet_link: dn('Filme 2026 1080p DUAL'), details: 'https://bludv.example/x' };
  const poor = { title: 'Filme 2026', seed_count: 9, magnet_link: dn('Filme 2026'), details: 'https://outrosite.example/x' };
  const first = open(good);
  const second = open(poor);
  assert.equal(second.fileName, first.fileName);
  assert.equal(second.source, first.source);
  assert.equal(second.quality, '1080p');
  assert.equal(second.seeders, 9, 'os seeders são os de agora');
});

test('próximo episódio: vira a temporada e para no que não estreou', () => {
  const past = '2020-01-01T00:00:00.000Z';
  const future = new Date(Date.now() + 30 * 86400e3).toISOString();
  TorrentIndexerProvider.cinemetaCache.set('series:tt0000009', {
    ts: Date.now(),
    data: { name: 'Série', videos: [[1, 1, past], [1, 2, past], [2, 1, past], [2, 2, future]].map(([season, episode, released]) => ({ season, episode, released })) },
  });
  assert.equal(nextEpisodeId('tt0000009:1:1'), 'tt0000009:1:2');
  assert.equal(nextEpisodeId('tt0000009:1:2'), 'tt0000009:2:1');
  assert.equal(nextEpisodeId('tt0000009:2:1'), undefined);
  assert.equal(nextEpisodeId('tt0000009'), undefined);
});

const originalFetch = SourceService.fetchStreamsFromAllSources;
afterEach(() => { SourceService.fetchStreamsFromAllSources = originalFetch; });
const app = setupRoutes();
const list = async (id, headers = {}) => {
  const [type, name] = id.includes(':') ? ['series', id] : ['movie', id];
  const response = await app.inject({ url: `/stream/${type}/${name}.json`, headers });
  return { streams: response.json().streams, cache: response.headers['cache-control'], search: response.headers['x-guindex-search'] };
};
const found = (...hashes) => hashes.map((char) => ({ magnet: `magnet:?xt=urn:btih:${char.repeat(40)}`, infoHash: char.repeat(40), fileName: `Filme ${char}` }));
const search = (streams, gap) => async () => { if (gap) noteIncompleteSearch(gap); return streams; };

test('lista vazia de busca que falhou diz para abrir de novo; o AIOStreams não recebe o aviso', async () => {
  SourceService.fetchStreamsFromAllSources = search([], 'indexer');
  const { streams, cache } = await list('tt9100001');
  assert.equal(streams.length, 1);
  assert.match(streams[0].title, /Ainda procurando nos sites/);
  assert.equal(streams[0].externalUrl, 'stremio:///detail/movie/tt9100001/tt9100001');
  assert.equal(cache, 'no-store');
  assert.deepEqual((await list('tt9100001', { 'user-agent': 'AIOStreams/2.0' })).streams, []);
  SourceService.fetchStreamsFromAllSources = search([]);
  assert.deepEqual((await list('tt9100002')).streams, [], 'busca limpa sem nada: vazio de verdade');
});

test('episódio que não estreou diz a data', async () => {
  SourceService.fetchStreamsFromAllSources = async () => { noteUnaired(new Date('2030-03-05T00:00:00Z')); return []; };
  const { streams } = await list('tt9100003:2:1');
  assert.match(streams[0].title, /ainda não estreou\n.*05\/03\/2030/);
});

test('busca com falha não troca a lista melhor, e a curta não fica guardada no cliente', async () => {
  SourceService.fetchStreamsFromAllSources = search(found('a', 'b', 'c'));
  assert.equal((await list('tt9100004')).streams.length, 3);
  notifyLateResults('movie', 'tt9100004', ['f'.repeat(40)]);
  SourceService.fetchStreamsFromAllSources = search(found('a'), 'multi');
  assert.equal((await list('tt9100004')).streams.length, 3, 'a guardada, com mais torrents');

  assert.equal((await list('tt9100005')).cache, 'no-store');
  SourceService.fetchStreamsFromAllSources = search(found('a', 'b', 'c', 'd'));
  assert.equal((await list('tt9100005')).streams.length, 4, 'reabrir a lista curta espera a busca nova');
});

test('token do Real-Debrid recusado aparece mesmo com a lista vazia', async () => {
  const { RealDebridService } = await import('../dist/services/realdebrid-service.js');
  const original = { check: RealDebridService.checkCachedInfoHashes, refused: RealDebridService.isTokenRefused };
  let checked = false;
  RealDebridService.checkCachedInfoHashes = async () => { checked = true; return new Set(); };
  RealDebridService.isTokenRefused = () => checked;
  SourceService.fetchStreamsFromAllSources = search([]);
  const response = await app.inject('/realdebrid/TOKENDOREALDEBRIDQUEVENCEU/stream/movie/tt9100006.json');
  const page = await app.inject('/realdebrid/TOKENDOREALDEBRIDQUEVENCEU/configure');
  Object.assign(RealDebridService, { checkCachedInfoHashes: original.check, isTokenRefused: original.refused });
  assert.match(response.json().streams[0].title, /Real-Debrid recusou o seu token/);
  assert.match(page.body, /<body [^>]*data-token-refused="true"/);
  assert.match(page.body, /id="tbToken"[^>]*value=""/, 'o token do RD não vai para o campo do TorBox');
});

test('a URL de exemplo com a palavra TOKEN pede configuração', async () => {
  const manifest = (await app.inject('/torbox/TOKEN/manifest.json')).json();
  assert.equal(manifest.behaviorHints.configurationRequired, true);
});

test('play do que o TorBox não tem vai direto para o vídeo de espera', async () => {
  const service = new TorboxService('token-espera');
  let asked = 0;
  service.findOrCreateTorrent = async () => 7;
  service.client.getTorrent = async () => { asked++; return { id: 7, hash: 'e'.repeat(40), download_state: 'downloading', download_present: false, download_finished: false, files: [] }; };
  const originalKnown = TorboxService.knownAvailability;
  TorboxService.knownAvailability = () => false;
  const started = Date.now();
  const result = await service.processMagnetToDirectUrl(`magnet:?xt=urn:btih:${'e'.repeat(40)}`);
  TorboxService.knownAvailability = originalKnown;
  assert.equal(result.ready, false);
  assert.equal(asked, 1);
  assert.ok(Date.now() - started < 500);
});
