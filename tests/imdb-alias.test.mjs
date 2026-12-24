// Série com dois cadastros no IMDb (The Chosen: tt9471404 e tt5622316). O slug
// do Cinemeta termina no número do principal, que é o que os sites publicam.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.TORRENT_INDEXER_REQUEST_BUDGET_MS = '2000';
process.env.TORRENT_INDEXER_DEBRID_MARGIN_MS = '0';
process.env.TORRENT_INDEXER_PHASE3_MIN_MS = '300';

const { TorrentIndexerProvider } = await import('../dist/services/torrent-indexer-provider.js');
const { TorrentParser } = await import('../dist/services/torrent-parser.js');

const ALIAS = 'tt9471404';
const MAIN = 'tt5622316';
const HASH = 'a'.repeat(40);
const meta = { id: ALIAS, imdb_id: ALIAS, name: 'The Chosen', slug: 'series/the-chosen-5622316' };
const torrent = (imdb) => ({
  title: 'The.Chosen.S06E01-02-03.1080p.WEB-DL.DUAL.5.1',
  indexer: 'bludv_ru',
  imdb: `https://www.imdb.com/title/${imdb}/`,
  magnet_link: `magnet:?xt=urn:btih:${HASH}`,
  info_hash: HASH,
  audio: ['Português'],
});

async function search(t, id, torrents) {
  const queries = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const q = url.searchParams.getAll('q');
    let body = {};
    if (url.pathname === '/sources') {
      body = {
        indexer_names: ['bludv_ru'],
        api_version: 2,
        indexers: [{ name: 'bludv_ru', supports_text: true, supports_imdb: true, healthy: true }],
        features: { multi: true },
      };
    } else if (url.pathname === '/search') {
      body = { results: torrents };
    } else if (url.pathname === '/indexers/multi') {
      queries.push(...q);
      body = { results: [], count: 0, partial: false, calls: [] };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  TorrentIndexerProvider.indexerCatalogCache = undefined;
  TorrentIndexerProvider.indexerFailureState.clear();
  TorrentIndexerProvider.cinemetaCache.set(`series:${id}`, { data: { ...meta, id, imdb_id: id }, ts: Date.now() });
  TorrentIndexerProvider.localizedTitleCache.set(id, { ts: Date.now(), titles: [] });
  const provider = new TorrentIndexerProvider('GuIndex', `http://127.0.0.1:${server.address().port}`);
  return { streams: await provider.getStreams('series', `${id}:6:2`), queries };
}

test('pedido pelo IMDb duplicado acha o torrent do IMDb principal', async (t) => {
  const { streams, queries } = await search(t, ALIAS, [torrent(MAIN)]);
  assert.equal(streams.length, 1);
  assert.ok(queries.includes(MAIN), 'o multi também busca pelo IMDb principal');
});

test('pedido pelo IMDb principal não ganha query a mais', async (t) => {
  const { streams, queries } = await search(t, MAIN, [torrent(MAIN)]);
  assert.equal(streams.length, 1);
  assert.deepEqual(queries.filter((q) => q.startsWith('tt')), [MAIN]);
});

test('IMDb de outra série continua recusado', async (t) => {
  const { streams } = await search(t, ALIAS, [torrent('tt0903747')]);
  assert.equal(streams.length, 0);
});

test('extractImdbAliases só lê o número de IMDb no fim do slug, e só em série', () => {
  const parser = new TorrentParser();
  assert.deepEqual(parser.extractImdbAliases('series', ALIAS, meta), [MAIN]);
  assert.deepEqual(parser.extractImdbAliases('series', MAIN, { slug: 'series/the-chosen-5622316' }), []);
  assert.deepEqual(parser.extractImdbAliases('series', 'tt0285331', { slug: 'series/24' }), []);
  assert.deepEqual(parser.extractImdbAliases('movie', 'tt1856101', { slug: 'movie/x-5622316' }), []);
  assert.deepEqual(parser.extractImdbAliases('series', ALIAS, { slug: 42 }), []);
  assert.deepEqual(parser.extractImdbAliases('series', ALIAS, undefined), []);
});
