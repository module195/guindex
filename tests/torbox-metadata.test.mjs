// Tamanho e nome do arquivo que o indexer não mandou, tirados do TorBox: o total
// vem da checagem de cache; o do episódio, da lista de arquivos do pack
// (checkcached com list_files) ou do item da conta. TorBox e indexer falsos.
// Roda contra o build: npm test
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const GB = 1024 ** 3;
const MOVIE = 'tt0133093';
const SHOW = 'tt1190634';

// O que o indexer falso devolve no pedido em teste
let indexed = [];
let live = [];
const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  const body = pathname === '/sources'
    ? {
        indexer_names: ['bludv_ru'],
        api_version: 2,
        indexers: [{ name: 'bludv_ru', supports_text: true, supports_imdb: true, healthy: true }],
        features: { multi: true },
      }
    : pathname === '/search'
      ? { results: indexed }
      : { results: live, count: live.length, partial: false, calls: [] };
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

process.env.TORRENT_INDEXER_URL = `http://127.0.0.1:${server.address().port}`;
process.env.STREMIO_ADDON_SOURCES = '[]';
// Orçamento folgado: no teste da lista lenta, quem corta é a espera própria dela
process.env.TORRENT_INDEXER_REQUEST_BUDGET_MS = '5000';
process.env.TORRENT_INDEXER_DEBRID_MARGIN_MS = '500';
delete process.env.TORRENT_INDEXER_DEBRID_MAX_WAIT_MS;
process.env.TORBOX_FILE_LIST_MAX_WAIT_MS = '200';
process.env.TORRENT_INDEXER_WARM_EXTRA_QUERIES = '0';

const { StreamController } = await import('../dist/controllers/stream-controller.js');
const { TorrentIndexerProvider } = await import('../dist/services/torrent-indexer-provider.js');
const { TorboxClient } = await import('../dist/services/torbox-client.js');
const { TorboxService } = await import('../dist/services/torbox-service.js');
const { RealDebridService } = await import('../dist/services/realdebrid-service.js');

// TorBox falso: itens em cache por hash, a conta e as consultas feitas
let torbox;
TorboxClient.prototype.checkTorrentsCached = async function (hashes, listFiles) {
  if (listFiles) {
    torbox.listCalls.push([...hashes]);
    await torbox.beforeLists();
  } else {
    await torbox.beforeCheck();
  }
  return hashes.filter((h) => torbox.items[h]).map((hash) => {
    const { files, ...item } = torbox.items[hash];
    return listFiles ? { hash, ...item, files } : { hash, ...item };
  });
};
TorboxClient.prototype.listTorrents = async () => torbox.account;

after(() => {
  server.closeAllConnections();
  server.close();
});

let request = 0;
beforeEach(() => {
  request++;
  indexed = [];
  live = [];
  torbox = { items: {}, account: [], listCalls: [], beforeLists: async () => {}, beforeCheck: async () => {} };
  TorrentIndexerProvider.searchCache.clear();
  StreamController.streamCache.clear();
  TorrentIndexerProvider.cinemetaCache.set(`movie:${MOVIE}`, { data: { name: 'The Matrix', year: 1999, runtime: '136 min' }, ts: Date.now() });
  TorrentIndexerProvider.cinemetaCache.set(`series:${SHOW}`, { data: { name: 'The Boys', year: 2019, runtime: '60 min' }, ts: Date.now() });
  TorrentIndexerProvider.localizedTitleCache.set(MOVIE, { ts: Date.now(), titles: ['Matrix'] });
  TorrentIndexerProvider.localizedTitleCache.set(SHOW, { ts: Date.now(), titles: ['The Boys'] });
});

// Um hash e um token por teste: as memórias do TorBox são do processo
const hashOf = (n) => `${(request * 100 + n).toString(16).padStart(8, '0')}`.repeat(5);
const token = () => `tok-metadados-${request}-0123456789`;
const RELEASE = 'The.Boys.S01.1080p.WEB-DL.DUAL';
const episodePath = (ep) => `${RELEASE}/The.Boys.S01E0${ep}.1080p.WEB-DL.DUAL.mkv`;

const pack = (hash, extra = {}) => ({
  title: RELEASE,
  imdb: SHOW,
  indexer: 'bludv_ru',
  details: 'https://example.invalid/p',
  magnet_link: `magnet:?xt=urn:btih:${hash}&dn=${RELEASE}`,
  info_hash: hash,
  size: '8 GB',
  seed_count: 5,
  ...extra,
});
const movie = (hash, extra = {}) => ({
  title: 'The.Matrix.1999.1080p.BluRay.DUAL',
  imdb: MOVIE,
  year: '1999',
  indexer: 'bludv_ru',
  details: 'https://example.invalid/m',
  magnet_link: `magnet:?xt=urn:btih:${hash}&dn=The.Matrix.1999.1080p.BluRay.DUAL`,
  info_hash: hash,
  seed_count: 5,
  ...extra,
});
const unsizedFiles = [1, 2, 3].map((ep) => ({ path: episodePath(ep) }));
const sizedFiles = (prefix = '') => [3, 1, 2].map((ep) => ({ name: prefix + episodePath(ep), size: ep * GB }));

const ask = (type, id, extra = {}) => new StreamController().handleStreamRequest({ type, id, extra });
const withTorbox = () => ({ debridProvider: 'torbox', torboxToken: token() });
const only = (response) => {
  assert.equal(response.streams.length, 1);
  return response.streams[0];
};
const cacheControl = (response, type, id) => StreamController.cacheControlFor(response, { type, id });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('pack com files sem tamanho, sem debrid: fileIdx do episódio, tamanho total e sem duração', async () => {
  indexed = [pack(hashOf(1), { files: unsizedFiles })];
  const stream = only(await ask('series', `${SHOW}:1:2`));
  assert.equal(stream.fileIdx, 1);
  assert.equal(stream.behaviorHints.videoSize, undefined, 'o total do pack não é o tamanho do episódio');
  assert.equal(stream.behaviorHints.duration, undefined);
  assert.equal(stream.behaviorHints.folderSize, 8 * GB);
  assert.match(stream.behaviorHints.filename, /^The\.Boys\.S01E02\./);
});

test('filme e episódio avulso com files sem tamanho continuam com a duração e o total', async () => {
  indexed = [movie(hashOf(1), { size: '9 GB', files: [{ path: 'The.Matrix.1999.1080p.BluRay.DUAL.mkv' }, { path: 'Extra.mkv' }] })];
  const film = only(await ask('movie', MOVIE));
  assert.equal(film.behaviorHints.duration, 136 * 60);
  assert.equal(film.behaviorHints.videoSize, 9 * GB);

  indexed = [pack(hashOf(2), { title: 'The.Boys.S01E02.1080p.WEB-DL.DUAL', size: '2 GB', files: [unsizedFiles[1]] })];
  const episode = only(await ask('series', `${SHOW}:1:2`));
  assert.equal(episode.behaviorHints.duration, 60 * 60);
  assert.equal(episode.behaviorHints.videoSize, 2 * GB);
});

test('mesmo hash do índice com files e do multi sem files dá um stream só', async () => {
  indexed = [pack(hashOf(1), { files: unsizedFiles })];
  live = [pack(hashOf(1))];
  assert.equal(only(await ask('series', `${SHOW}:1:3`)).fileIdx, 2);
});

test('stream em cache sem tamanho no indexer sai com o total do TorBox já na primeira resposta', async () => {
  const [cached, other] = [hashOf(1), hashOf(2)];
  indexed = [movie(cached), movie(other)];
  torbox.items[cached] = { name: 'The.Matrix', size: 12 * GB };
  const response = await ask('movie', MOVIE, withTorbox());
  const byHash = new Map(response.streams.map((s) => [s.infoHash, s]));
  assert.equal(byHash.get(cached).behaviorHints.videoSize, 12 * GB);
  assert.equal(byHash.get(cached).behaviorHints.duration, 136 * 60);
  assert.equal(byHash.get(other).behaviorHints.videoSize, undefined, 'fora do cache continua sem tamanho');
  assert.deepEqual(torbox.listCalls, [], 'filme não pede lista de arquivos');
});

test('tamanho errado do site perde para o total do TorBox; diferença de arredondamento não muda nada', async () => {
  const [wrong, rounded] = [hashOf(1), hashOf(2)];
  indexed = [movie(wrong, { size: '1.65 GB' }), movie(rounded, { size: '12 GB' })];
  torbox.items[wrong] = { name: 'The.Matrix', size: 11.7 * GB };
  torbox.items[rounded] = { name: 'The.Matrix', size: 11.9 * GB };
  const response = await ask('movie', MOVIE, withTorbox());
  const sizeOf = (hash) => response.streams.find((s) => s.infoHash === hash).behaviorHints.videoSize;
  assert.equal(sizeOf(wrong), 11.7 * GB);
  assert.equal(sizeOf(rounded), 12 * GB);
});

test('pack sem files: tamanho e nome do episódio pela lista do TorBox, sem fileIdx', async () => {
  const hash = hashOf(1);
  indexed = [pack(hash)];
  torbox.items[hash] = { name: RELEASE, size: 8 * GB, files: sizedFiles() };
  const id = `${SHOW}:1:2`;
  const response = await ask('series', id, withTorbox());
  const stream = only(response);
  assert.equal(stream.behaviorHints.videoSize, 2 * GB);
  assert.equal(stream.behaviorHints.folderSize, 8 * GB);
  assert.equal(stream.behaviorHints.folderName, RELEASE);
  assert.match(stream.behaviorHints.filename, /^The\.Boys\.S01E02\./);
  assert.match(stream.title, /The\.Boys\.S01E02\./);
  assert.equal(stream.fileIdx, undefined, 'a ordem da lista do TorBox não é garantida');
  assert.equal(stream.behaviorHints.duration, undefined);
  assert.notEqual(cacheControl(response, 'series', id), 'no-store');
});

test('episódio 2 e depois o 3 do mesmo pack: uma chamada só de list_files', async () => {
  const hash = hashOf(1);
  indexed = [pack(hash)];
  torbox.items[hash] = { name: RELEASE, size: 8 * GB, files: sizedFiles() };
  const second = only(await ask('series', `${SHOW}:1:2`, withTorbox()));
  const third = only(await ask('series', `${SHOW}:1:3`, withTorbox()));
  assert.deepEqual([second, third].map((s) => s.behaviorHints.videoSize), [2 * GB, 3 * GB]);
  assert.match(third.behaviorHints.filename, /^The\.Boys\.S01E03\./);
  assert.deepEqual(torbox.listCalls, [[hash]]);
});

test('pack sem files e sem total: os dois saem do TorBox', async () => {
  const hash = hashOf(1);
  indexed = [pack(hash, { size: '' })];
  torbox.items[hash] = { name: RELEASE, size: 8 * GB, files: sizedFiles() };
  const stream = only(await ask('series', `${SHOW}:1:2`, withTorbox()));
  assert.equal(stream.behaviorHints.videoSize, 2 * GB);
  assert.equal(stream.behaviorHints.folderSize, 8 * GB);
});

test('pack com files do indexer sem tamanho: fileIdx do indexer e tamanho do TorBox, achado pelo nome', async () => {
  const hash = hashOf(1);
  indexed = [pack(hash, { files: unsizedFiles })];
  // Ordem, pasta e caixa diferentes das do indexer
  torbox.items[hash] = {
    name: RELEASE,
    size: 8 * GB,
    files: sizedFiles().map((f) => ({ ...f, name: f.name.replace(/^.*\//, 'Outra Pasta/').toUpperCase() })),
  };
  const stream = only(await ask('series', `${SHOW}:1:2`, withTorbox()));
  assert.equal(stream.fileIdx, 1);
  assert.equal(stream.behaviorHints.videoSize, 2 * GB);
  assert.equal(stream.behaviorHints.folderSize, 8 * GB);
});

test('nome repetido em pastas diferentes: vale o caminho; arquivo que não aparece não preenche nada', async () => {
  const hash = hashOf(1);
  const missing = hashOf(2);
  indexed = [
    pack(hash, { files: ['S02/01.mkv', 'S01/01.mkv', 'S01/02.mkv'].map((f) => ({ path: `The Boys/${f}` })) }),
    pack(missing, { files: unsizedFiles }),
  ];
  torbox.items[hash] = {
    size: 8 * GB,
    files: [{ name: 'The Boys/S01/01.mkv', size: 1 * GB }, { name: 'The Boys/S01/02.mkv', size: 3 * GB }, { name: 'The Boys/S02/01.mkv', size: 2 * GB }],
  };
  torbox.items[missing] = { size: 8 * GB, files: [{ name: 'outro nome.mkv', size: GB }] };
  const id = `${SHOW}:1:1`;
  const response = await ask('series', id, withTorbox());
  const byHash = new Map(response.streams.map((s) => [s.infoHash, s]));
  const chosen = indexed[0].files[byHash.get(hash).fileIdx].path;
  const expected = torbox.items[hash].files.find((f) => f.name === chosen).size;
  assert.equal(byHash.get(hash).behaviorHints.videoSize, expected);
  assert.equal(byHash.get(missing).behaviorHints.videoSize, undefined);
  assert.equal(byHash.get(missing).behaviorHints.folderSize, 8 * GB);
  assert.equal(byHash.get(missing).fileIdx, 0);
  assert.notEqual(cacheControl(response, 'series', id), 'no-store', 'a lista veio: nada mais a esperar');
});

test('list_files lento: a resposta sai na espera própria da lista, sem ficar guardada, e o pedido seguinte traz o episódio', async () => {
  const hash = hashOf(1);
  indexed = [pack(hash)];
  torbox.items[hash] = { name: RELEASE, size: 8 * GB, files: sizedFiles() };
  torbox.beforeLists = () => sleep(500);
  const id = `${SHOW}:1:2`;
  const started = Date.now();
  const first = await ask('series', id, withTorbox());
  assert.ok(Date.now() - started < 450, `levou ${Date.now() - started}ms`);
  assert.equal(only(first).behaviorHints.cached, true, 'o selo não espera a lista');
  assert.equal(only(first).behaviorHints.videoSize, undefined);
  assert.equal(only(first).behaviorHints.folderSize, 8 * GB);
  assert.equal(cacheControl(first, 'series', id), 'no-store');

  await sleep(500);
  const second = await ask('series', id, withTorbox());
  assert.equal(only(second).behaviorHints.videoSize, 2 * GB);
  assert.notEqual(cacheControl(second, 'series', id), 'no-store');
  assert.equal(torbox.listCalls.length, 1);
});

test('selo mais lento que a espera da lista: a resposta espera por ele e ainda pega a lista', async () => {
  const hash = hashOf(1);
  indexed = [pack(hash)];
  torbox.items[hash] = { name: RELEASE, size: 8 * GB, files: sizedFiles() };
  torbox.beforeCheck = () => sleep(400);
  torbox.beforeLists = () => sleep(50);
  const id = `${SHOW}:1:2`;
  const response = await ask('series', id, withTorbox());
  assert.equal(only(response).behaviorHints.cached, true);
  assert.equal(only(response).behaviorHints.videoSize, 2 * GB);
  assert.notEqual(cacheControl(response, 'series', id), 'no-store');
});

for (const [name, beforeLists] of [
  ['falha', async () => { throw new Error('TorBox fora do ar'); }],
  ['volta vazia', async () => {}],
]) {
  test(`list_files que ${name}: resposta completa com o total, e só pede de novo depois de 10 min`, async (t) => {
    const hash = hashOf(1);
    indexed = [pack(hash)];
    torbox.items[hash] = { name: RELEASE, size: 8 * GB, files: [] };
    torbox.beforeLists = beforeLists;
    const id = `${SHOW}:1:2`;
    const response = await ask('series', id, withTorbox());
    assert.equal(only(response).behaviorHints.videoSize, undefined);
    assert.equal(only(response).behaviorHints.folderSize, 8 * GB);
    assert.notEqual(cacheControl(response, 'series', id), 'no-store');

    await ask('series', `${SHOW}:1:3`, withTorbox());
    assert.equal(torbox.listCalls.length, 1, 'dentro dos 10 min não pede de novo');

    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 10 * 60 * 1000 + 1000);
    await TorboxService.fetchFileLists([hash], token());
    assert.equal(torbox.listCalls.length, 2);
  });
}

test('dois pedidos juntos do mesmo pack fazem uma consulta só da lista', async () => {
  const hash = hashOf(1);
  indexed = [pack(hash)];
  torbox.items[hash] = { name: RELEASE, size: 8 * GB, files: sizedFiles() };
  torbox.beforeLists = () => sleep(50);
  const responses = await Promise.all([1, 2].map((ep) => ask('series', `${SHOW}:1:${ep}`, withTorbox())));
  assert.deepEqual(responses.map((r) => only(r).behaviorHints.videoSize), [1 * GB, 2 * GB]);
  assert.equal(torbox.listCalls.length, 1);
});

test('stream da busca que está na conta: tamanhos do item da conta, sem consulta nova', async () => {
  const [film, season] = [hashOf(1), hashOf(2)];
  torbox.account = [
    { id: 1, hash: film, name: 'The.Matrix.1999', size: 7 * GB, download_finished: true, files: [] },
    { id: 2, hash: season, name: RELEASE, size: 8 * GB, download_finished: true, files: sizedFiles() },
  ];
  indexed = [movie(film)];
  assert.equal(only(await ask('movie', MOVIE, withTorbox())).behaviorHints.videoSize, 7 * GB);

  indexed = [pack(season)];
  const stream = only(await ask('series', `${SHOW}:1:2`, withTorbox()));
  assert.equal(stream.behaviorHints.videoSize, 2 * GB);
  assert.equal(stream.behaviorHints.folderSize, 8 * GB);
  assert.match(stream.behaviorHints.filename, /^The\.Boys\.S01E02\./);
  assert.deepEqual(torbox.listCalls, []);
});

test('Real-Debrid: pack em cache fica com o total, sem chamada nova', async (t) => {
  const hash = hashOf(1);
  indexed = [pack(hash)];
  t.mock.method(RealDebridService, 'checkCachedInfoHashes', async () => new Set([hash]));
  const id = `${SHOW}:1:2`;
  const response = await ask('series', id, { debridProvider: 'realdebrid', realdebridToken: token() });
  assert.equal(only(response).behaviorHints.videoSize, undefined);
  assert.equal(only(response).behaviorHints.folderSize, 8 * GB);
  assert.notEqual(cacheControl(response, 'series', id), 'no-store');
  assert.deepEqual(torbox.listCalls, []);
});

test('o formato do checkcached vai para o log uma vez, só com nomes de campos', async (t) => {
  TorboxService.loggedShapes.clear();
  const lines = [];
  t.mock.method(console, 'info', (line) => lines.push(String(line)));
  for (const n of [1, 2]) {
    const hash = hashOf(n);
    torbox.items[hash] = { name: RELEASE, size: 8 * GB, files: sizedFiles() };
    await TorboxService.checkCachedInfoHashes([hash], token());
    await TorboxService.fetchFileLists([hash], token());
  }
  const shapes = lines.filter((line) => line.includes('campos do checkcached'));
  assert.equal(shapes.length, 2, 'uma linha por tipo de consulta');
  assert.match(shapes[1], /hash, name, size, files; de cada arquivo: name, size$/);
  assert.ok(!shapes.join().includes(token()));
});
