// Trabalho que roda depois da resposta (próximo episódio, fila de aquecimento) e o que
// conta como falha de um site no multi. Roda contra o build: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.TORRENT_INDEXER_GLOBAL_QUEUE_DELAY_MS = '0';

const { StreamController } = await import('../dist/controllers/stream-controller.js');
const { SourceService } = await import('../dist/services/source-service.js');
const { RealDebridService } = await import('../dist/services/realdebrid-service.js');
const { TitleMetadata } = await import('../dist/services/torrent-indexer-metadata.js');
const { TorrentIndexerProvider } = await import('../dist/services/torrent-indexer-provider.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('depois de responder um episódio, a lista do próximo fica pronta em segundo plano', async () => {
  const released = '2020-01-01T00:00:00.000Z';
  TitleMetadata.cinemetaCache.set('series:tt5550001', {
    ts: Date.now(),
    data: { videos: [{ season: 1, episode: 1, released }, { season: 1, episode: 2, released }] },
  });
  const asked = [];
  SourceService.fetchStreamsFromAllSources = async (_type, id) => {
    asked.push(id);
    const hash = '7'.repeat(40);
    return [{ title: id, infoHash: hash, magnet: `magnet:?xt=urn:btih:${hash}` }];
  };
  RealDebridService.checkCachedInfoHashes = async () => new Set();
  const controller = new StreamController();
  const request = (id) => ({ type: 'series', id, extra: { debridProvider: 'realdebrid', realdebridToken: 'tok-proximo-0123456789abcdef' } });

  await controller.handleStreamRequest(request('tt5550001:1:1'));
  assert.deepEqual(asked, ['tt5550001:1:1'], 'o próximo não atrasa a resposta');
  await sleep(1800);
  assert.deepEqual(asked, ['tt5550001:1:1', 'tt5550001:1:2']);
  let origin;
  await controller.handleStreamRequest(request('tt5550001:1:2'), (value) => { origin = value; });
  assert.equal(origin, 'cache');
  assert.equal(asked.length, 2);
});

test('fila de aquecimento: busca a query em cada site que a aceita, inclusive o que está fora do ar', async (t) => {
  const asked = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (url.pathname === '/sources') {
      const indexer = (name, extra) => ({ name, supports_text: true, supports_imdb: false, healthy: true, ...extra });
      res.end(JSON.stringify({
        api_version: 2,
        features: { multi: true },
        indexer_names: ['a', 'b', 'c'],
        indexers: [indexer('a'), indexer('b', { healthy: false }), indexer('c', { supports_text: false, supports_imdb: true })],
      }));
      return;
    }
    asked.push(`${url.pathname}?q=${url.searchParams.get('q')}`);
    res.end(JSON.stringify({ results: [], count: 0 }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  TorrentIndexerProvider.indexerCatalogCache = undefined;
  TorrentIndexerProvider.indexerCatalogFailedAt = 0;

  const provider = new TorrentIndexerProvider('GuIndex', `http://127.0.0.1:${server.address().port}`);
  provider.search.warmRemainingQueriesInBackground(['Duna', 'Duna', ''], undefined);
  for (let i = 0; i < 100 && asked.length < 2; i++) await sleep(10);
  await sleep(50);
  assert.deepEqual(asked.sort(), ['/indexers/a?q=Duna', '/indexers/b?q=Duna'], 'sem repetir a query nem chamar quem não aceita texto');
});

test('multi: 403, 429 e 5xx contam como falha do site; 400 e 404 não', () => {
  const provider = new TorrentIndexerProvider('GuIndex', 'http://127.0.0.1:9');
  for (const [status, failures] of [[403, 1], [429, 1], [502, 1], [400, undefined], [404, undefined]]) {
    TorrentIndexerProvider.indexerFailureState.clear();
    provider.health.recordMultiCalls([{ indexer: 'betor', state: 'error', status, duration_ms: 10 }], 3000);
    assert.equal(TorrentIndexerProvider.indexerFailureState.get('betor')?.consecutiveFailures, failures, `status ${status}`);
  }
});
