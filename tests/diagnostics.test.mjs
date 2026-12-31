// Diagnóstico: header X-GuIndex-Search, id do pedido no log e /health detalhado.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const KEY = 'chave-de-acesso-0123456789abcdef';
const TOKEN = 'token-torbox-secreto-do-dono';
process.env.TORRENT_INDEXER_REQUEST_BUDGET_MS = '2500';
process.env.TORRENT_INDEXER_DEBRID_MARGIN_MS = '0';
process.env.STREMIO_ADDON_SOURCES = '[]';
delete process.env.ADDON_ACCESS_KEY;
delete process.env.ALLOW_ENV_DEBRID_TOKEN;

let searchStatus = 200;
let results = [];
const indexer = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  const send = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  if (pathname === '/sources') {
    send(200, {
      indexer_names: ['betor'],
      api_version: 2,
      indexers: [{ name: 'betor', supports_text: true, supports_imdb: true, healthy: true }],
      features: { multi: true },
    });
  } else if (pathname === '/search') send(searchStatus, { results });
  else send(200, { results: [], count: 0, partial: false, calls: [] });
});
await new Promise((resolve) => indexer.listen(0, '127.0.0.1', resolve));
process.env.TORRENT_INDEXER_URL = `http://127.0.0.1:${indexer.address().port}`;

const { setupRoutes } = await import('../dist/routes/routes.js');
const { TorrentIndexerProvider } = await import('../dist/services/torrent-indexer-provider.js');
const { StreamController } = await import('../dist/controllers/stream-controller.js');
const { installRequestIdLogs, runWithRequestId } = await import('../dist/utils/request-trace.js');

const IMDB = 'tt0133093';
const HASH = 'a'.repeat(40);
const app = setupRoutes();
test.after(async () => {
  await app.close();
  indexer.closeAllConnections();
  indexer.close();
});

beforeEach(() => {
  delete process.env.ADDON_ACCESS_KEY;
  searchStatus = 200;
  results = [{
    title: 'Matrix 1999 1080p', year: '1999', indexer: 'betor', info_hash: HASH,
    magnet_link: `magnet:?xt=urn:btih:${HASH}`, audio: ['Português'],
  }];
  StreamController.streamCache.clear();
  TorrentIndexerProvider.indexerFailureState.clear();
  TorrentIndexerProvider.cinemetaCache.set(`movie:${IMDB}`, { data: { name: 'The Matrix', year: 1999 }, ts: Date.now() });
  TorrentIndexerProvider.localizedTitleCache.set(IMDB, { ts: Date.now(), titles: ['Matrix'] });
});

const stream = () => app.inject({ url: `/stream/movie/${IMDB}.json` });

test('X-GuIndex-Search: busca nova e depois cache', async () => {
  const first = await stream();
  assert.equal(first.json().streams.length, 1);
  assert.equal(first.headers['x-guindex-search'], 'fresh');
  assert.match(first.headers['x-guindex-request'], /^[A-Z0-9]{1,6}$/);
  const second = await stream();
  assert.equal(second.headers['x-guindex-search'], 'cache');
  assert.notEqual(second.headers['x-guindex-request'], first.headers['x-guindex-request']);
});

test('X-GuIndex-Search: diz o que faltou, e o vazio limpo sai como negative no 2º pedido', async () => {
  results = [];
  searchStatus = 500;
  const degraded = await stream();
  assert.match(degraded.headers['x-guindex-search'], /^fresh; degraded=.*\bsearch\b/);
  assert.equal(degraded.headers['cache-control'], 'no-store');

  searchStatus = 200;
  assert.equal((await stream()).headers['x-guindex-search'], 'fresh');
  assert.equal((await stream()).headers['x-guindex-search'], 'negative');
});

test('/health: igual sem a chave, detalhado com ela, e sem segredo', async () => {
  const basic = ['status', 'timestamp'];
  assert.deepEqual(Object.keys((await app.inject({ url: '/health?key=' })).json()), [...basic, 'build']);

  process.env.ADDON_ACCESS_KEY = KEY;
  process.env.TORBOX_TOKEN = TOKEN;
  try {
    assert.deepEqual(Object.keys((await app.inject({ url: '/health' })).json()), basic);
    assert.deepEqual(Object.keys((await app.inject({ url: '/health?key=errada' })).json()), basic);
    TorrentIndexerProvider.indexerFailureState.set('betor', { consecutiveFailures: 2, cooldownUntil: Date.now() + 60_000 });
    const res = await app.inject({ url: `/health?key=${KEY}` });
    assert.equal(res.headers['cache-control'], 'no-store');
    const betor = res.json().torrent_indexer.catalog.indexers.find((i) => i.name === 'betor');
    assert.equal(betor.consecutive_failures, 2);
    assert.ok(betor.cooldown_s > 50);
    assert.ok(!res.body.includes(KEY) && !res.body.includes(TOKEN));
  } finally {
    delete process.env.ADDON_ACCESS_KEY;
    delete process.env.TORBOX_TOKEN;
  }
});

test('log: o mesmo id em todas as linhas do pedido, sem repetir, e nada fora dele', async () => {
  const lines = [];
  const original = { info: console.info, warn: console.warn, error: console.error, log: console.log };
  for (const level of Object.keys(original)) console[level] = (...args) => lines.push(args.map(String).join(' '));
  try {
    installRequestIdLogs();
    const res = await stream();
    const id = res.headers['x-guindex-request'];
    assert.ok(lines.length > 5);
    for (const line of lines) assert.equal(line.split(`[Req: ${id}]`).length, 2, line);
    lines.length = 0;
    console.info('fora de um pedido');
    runWithRequestId('ABC123', () => console.warn('dentro', 1));
    assert.deepEqual(lines, ['fora de um pedido', '[Req: ABC123] dentro 1']);
  } finally {
    Object.assign(console, original);
  }
});
