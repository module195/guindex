// settle_ms: o multi responde sem esperar um site lento, e uma segunda chamada (a
// continuação) busca só esse site em segundo plano. Sobe um torrent-indexer falso.
// Roda contra o build: npm test
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.TORRENT_INDEXER_REQUEST_BUDGET_MS = '3000';
process.env.TORRENT_INDEXER_DEBRID_MARGIN_MS = '0';
process.env.TORRENT_INDEXER_META_BUDGET_MS = '200';
process.env.TORRENT_INDEXER_MULTI_GRACE_MS = '150';
process.env.TORRENT_INDEXER_MULTI_GRACE_NO_4K_MS = '150';
process.env.TORRENT_INDEXER_PHASE3_MIN_MS = '500';
process.env.TORRENT_INDEXER_MULTI_SETTLE_MS = '400';
process.env.TORRENT_INDEXER_MULTI_FOLLOWUP_DEADLINE_MS = '7000';

const { TorrentIndexerProvider } = await import('../dist/services/torrent-indexer-provider.js');
const { StreamController } = await import('../dist/controllers/stream-controller.js');
const { SourceService } = await import('../dist/services/source-service.js');

const IMDB = 'tt0133093';
const FAST = 'comando_torrents';
const SLOW = 'rede_torrent';
const TITLE = { type: 'movie', id: IMDB };
const hash = (c) => c.repeat(40);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const torrent = (c, title, site, extra = {}) => ({
  title,
  year: '1999',
  indexer: site,
  details: `https://example.invalid/${c}`,
  magnet_link: `magnet:?xt=urn:btih:${hash(c)}&dn=${encodeURIComponent(title)}`,
  info_hash: hash(c),
  size: '2 GB',
  seed_count: 10,
  ...extra,
});
const HD = torrent('a', 'Matrix 1999 1080p', FAST);
const UHD = torrent('c', 'Matrix 1999 2160p', SLOW);
const OTHER_MOVIE = torrent('e', 'Duna 2021 1080p', FAST, { year: '2021' });

// Um indexer falso por teste; `routes` diz o que cada chamada devolve
let routes;
const calls = [];
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  calls.push(url);
  const isMulti = url.pathname === '/indexers/multi';
  const [status, body] =
    url.pathname === '/sources'
      ? [200, {
          indexer_names: [FAST, SLOW],
          api_version: 2,
          indexers: [FAST, SLOW].map((name) => ({ name, supports_text: true, supports_imdb: true, healthy: true })),
          features: { multi: true },
        }]
      : url.pathname === '/search'
        ? [200, { results: await routes.search(url) }]
        : isMulti
          ? await (url.searchParams.has('settle_ms') ? routes.multi : routes.followup)(url)
          : [200, { results: await routes.single(url) }];
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

/** Resposta do multi cortada no settle_ms: o site lento ficou de fora nas queries dadas. */
const cutReply = (results, cutQueries) => async (url) => {
  await sleep(Number(url.searchParams.get('settle_ms')));
  const queries = url.searchParams.getAll('q');
  const missing = cutQueries ?? queries;
  return [200, {
    results,
    count: results.length,
    partial: true,
    calls: queries.flatMap((q) => [
      { indexer: FAST, q, state: 'ok', status: 200, count: results.length, duration_ms: 100, cache: 'MISS' },
      missing.includes(q)
        ? { indexer: SLOW, q, state: 'background', reason: 'settle', duration_ms: 400 }
        : { indexer: SLOW, q, state: 'ok', status: 200, count: 0, duration_ms: 200, cache: 'MISS' },
    ]),
  }];
};
const fullReply = (results, ms = 0) => async () => {
  await sleep(ms);
  return [200, { results, count: results.length, partial: false, calls: [] }];
};

const originalFetch = SourceService.fetchStreamsFromAllSources;
after(() => {
  SourceService.fetchStreamsFromAllSources = originalFetch;
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  calls.length = 0;
  routes = { search: async () => [], multi: fullReply([]), followup: fullReply([]), single: async () => [] };
  TorrentIndexerProvider.indexerCatalogCache = undefined;
  TorrentIndexerProvider.indexerCatalogInFlight = undefined;
  TorrentIndexerProvider.indexerCatalogFailedAt = 0;
  TorrentIndexerProvider.indexerNamesCache = undefined;
  TorrentIndexerProvider.indexerPerformance.clear();
  TorrentIndexerProvider.indexerFailureState.clear();
  TorrentIndexerProvider.searchCache.clear();
  TorrentIndexerProvider.cinemetaCache.set(`movie:${IMDB}`, { data: { name: 'Matrix', year: 1999 }, ts: Date.now() });
  TorrentIndexerProvider.localizedTitleCache.set(IMDB, { ts: Date.now(), titles: ['Matrix Brasil', 'The Matrix'] });
  StreamController.streamCache.clear();
  const provider = new TorrentIndexerProvider('GuIndex', base);
  SourceService.fetchStreamsFromAllSources = (type, id, options) => provider.getStreams(type, id, options);
});

/** Um /stream sem debrid: streams, tempo e os dois headers que dizem se a resposta é definitiva. */
async function ask() {
  const started = Date.now();
  let origin;
  const response = await new StreamController().handleStreamRequest({ ...TITLE, extra: {} }, (o) => { origin = o; });
  return {
    ms: Date.now() - started,
    hashes: response.streams.map((s) => s.infoHash[0]).sort().join(''),
    search: StreamController.searchSummary(response, origin, TITLE),
    cacheControl: StreamController.cacheControlFor(response, TITLE),
  };
}
const followupCalls = () => calls.filter((u) => u.pathname === '/indexers/multi' && !u.searchParams.has('settle_ms'));
const singleCalls = () => calls.filter((u) => /^\/indexers\/(?!multi)/.test(u.pathname));

test('índice fraco: a resposta não espera o site cortado, e o stream dele aparece no pedido seguinte', async () => {
  routes.multi = cutReply([HD], [IMDB, 'The Matrix']);
  routes.followup = fullReply([UHD], 500);
  const first = await ask();
  assert.equal(first.hashes, 'a');
  assert.ok(first.ms < 850, `levou ${first.ms}ms`);
  assert.equal(first.search, 'fresh; multi=pending', 'pendente, mas não degradada');
  assert.equal(first.cacheControl, 'no-store');

  await sleep(600);
  const [followup, ...others] = followupCalls();
  assert.equal(others.length, 0);
  assert.deepEqual(followup.searchParams.getAll('q'), [IMDB, 'The Matrix'], 'só as consultas cortadas');
  assert.equal(followup.searchParams.get('indexers'), SLOW, 'só o site cortado');
  assert.equal(followup.searchParams.get('deadline_ms'), '7000', 'prazo próprio, fora do orçamento do pedido');

  routes.multi = fullReply([HD, UHD]);
  const second = await ask();
  assert.equal(second.hashes, 'ac');
  assert.equal(second.search, 'fresh', 'a resposta guardada sem o 4K foi descartada');
  assert.match(second.cacheControl, /^private/);
});

for (const [name, reply] of [
  ['não traz nada novo', fullReply([HD], 300)],
  ['volta com o site ainda lento', async () => [200, { results: [], count: 0, partial: true, calls: [{ indexer: SLOW, q: IMDB, state: 'timeout', duration_ms: 7000 }] }]],
  ['falha', async () => { await sleep(100); return [502, { error: 'x' }]; }],
]) {
  test(`continuação que ${name}: o pendente se apaga e a resposta pode ser guardada`, async () => {
    routes.multi = cutReply([HD]);
    routes.followup = reply;
    await ask();
    await sleep(400);
    const second = await ask();
    assert.equal(second.search, 'cache');
    assert.equal(second.hashes, 'a');
    assert.match(second.cacheControl, /^private/);
    assert.equal(followupCalls().length, 1, 'nada mais é tentado');
  });
}

test('índice suficiente: o multi volta cortado depois da resposta e o título segue pendente até a continuação', async () => {
  routes.search = async () => [HD, torrent('b', 'Matrix 1999 720p', FAST)];
  routes.multi = cutReply([HD]);
  routes.followup = fullReply([UHD], 700);
  const first = await ask();
  assert.ok(first.ms < 380, `levou ${first.ms}ms: a janela curta, não o settle_ms`);
  assert.equal(followupCalls().length, 0, 'o multi ainda não tinha voltado');

  await sleep(400);
  assert.equal(followupCalls().length, 1, 'multi cortado já voltou');
  const meanwhile = await ask();
  assert.equal(meanwhile.search, 'cache; multi=pending');
  assert.equal(meanwhile.cacheControl, 'no-store');

  await sleep(700);
  routes.search = async () => [HD, UHD];
  routes.multi = fullReply([]);
  const last = await ask();
  assert.equal(last.search, 'fresh');
  assert.equal(last.hashes, 'ac');
});

test('nenhum torrent do multi serve ao pedido: a resposta espera a continuação dentro do orçamento', async () => {
  routes.multi = cutReply([OTHER_MOVIE]);
  routes.followup = fullReply([UHD], 800);
  const { hashes, ms, search, cacheControl } = await ask();
  assert.equal(hashes, 'c');
  assert.ok(ms >= 1100 && ms < 1900, `levou ${ms}ms`);
  assert.equal(search, 'fresh');
  assert.match(cacheControl, /^private/);
  assert.ok(singleCalls().length > 0, 'a Fase 3 correu junto');
});

test('sem stream no multi e Fase 3 mais rápida: ela responde e o site cortado fica pendente', async () => {
  routes.multi = cutReply([OTHER_MOVIE]);
  routes.followup = fullReply([UHD], 1200);
  routes.single = async () => [HD];
  const { hashes, ms, search } = await ask();
  assert.equal(hashes, 'a');
  assert.ok(ms < 1100, `levou ${ms}ms`);
  assert.equal(search, 'fresh; multi=pending');
  await sleep(1000);
});

test('continuação que passa do orçamento: vazio no prazo, pendente e fora do cache negativo', async () => {
  routes.multi = cutReply([OTHER_MOVIE]);
  routes.followup = fullReply([UHD], 3200);
  const first = await ask();
  assert.equal(first.hashes, '');
  assert.ok(first.ms > 2500 && first.ms < 3300, `levou ${first.ms}ms`);
  assert.match(first.search, /multi=pending/);
  assert.equal(first.cacheControl, 'no-store');
  await sleep(800);
  routes.multi = fullReply([UHD]);
  assert.equal((await ask()).hashes, 'c');
});

test('títulos atrasados: o multi de texto também tem continuação', async (t) => {
  // Sem título em memória; o Cinemeta e o TMDB respondem depois do META_BUDGET
  const { TitleMetadata } = await import('../dist/services/torrent-indexer-metadata.js');
  TorrentIndexerProvider.cinemetaCache.clear();
  TorrentIndexerProvider.localizedTitleCache.clear();
  t.mock.method(TitleMetadata.prototype, 'fetchCinemetaMeta', async () => { await sleep(600); return { name: 'Matrix', year: 1999 }; });
  t.mock.method(TitleMetadata.prototype, 'fetchLocalizedTitleCandidates', async () => []);
  routes.multi = async (url) =>
    url.searchParams.getAll('q').includes(IMDB) ? fullReply([])() : cutReply([OTHER_MOVIE])(url);
  routes.followup = fullReply([UHD], 300);
  const { hashes } = await ask();
  assert.equal(hashes, 'c');
  assert.deepEqual(followupCalls()[0].searchParams.getAll('q'), ['Matrix']);
});

test('o site cortado não entra em cooldown, e o log diz que o parcial veio do settle_ms', async (t) => {
  const lines = [];
  t.mock.method(console, 'info', (line) => lines.push(String(line)));
  routes.multi = cutReply([HD]);
  await ask();
  assert.equal(TorrentIndexerProvider.indexerFailureState.get(SLOW), undefined);
  assert.equal(TorrentIndexerProvider.indexerPerformance.get(SLOW).avgMs, 400);
  assert.ok(lines.some((line) => line.includes(`parcial pelo settle_ms: sem esperar ${SLOW}`)), 'log do parcial');
});
