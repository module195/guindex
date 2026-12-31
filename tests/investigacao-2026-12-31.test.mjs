// Falhas achadas na investigação de 31/12/2026: cada teste falha sem a correção.
// Roda contra o build: npm test
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockAgent, setGlobalDispatcher } from 'undici';

process.env.TORRENT_INDEXER_URL = 'http://indexer.test';
process.env.STREMIO_ADDON_SOURCES = JSON.stringify([
  { name: 'Torto', url: 'https://torto.example' },
  { name: 'Bom', url: 'https://bom.example' },
]);
process.env.STREAM_CACHE_TTL_MS = '0';
process.env.TORRENT_INDEXER_REQUEST_BUDGET_MS = '1500';

let mockAgent = new MockAgent();
mockAgent.disableNetConnect();
setGlobalDispatcher(mockAgent);
beforeEach(() => {
  mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
});

const { setupRoutes } = await import('../dist/routes/routes.js');
const { selectBestFile } = await import('../dist/services/file-selection.js');
const { StremioAddonProvider } = await import('../dist/services/stremio-addon-provider.js');
const { StreamService } = await import('../dist/services/stream-service.js');
const { TorboxClient } = await import('../dist/services/torbox-client.js');
const { TorboxService } = await import('../dist/services/torbox-service.js');
const { RealDebridService } = await import('../dist/services/realdebrid-service.js');
const { TitleMetadata, nextEpisodeId } = await import('../dist/services/torrent-indexer-metadata.js');
const { TorrentParser } = await import('../dist/services/torrent-parser.js');
const { parseSingleValueQuery, pathSegment } = await import('../dist/utils/url-parts.js');

// ---------- Episódio certo dentro do pack ----------
const two = (n) => String(n).padStart(2, '0');
const three = (n) => String(n).padStart(3, '0');
const NAMES = {
  'EP01': (s, e) => `Nosferatu.EP${two(e)}.1080p.mkv`,
  'E001': (s, e) => `Nosferatu E${three(e)}.mkv`,
  'Capitulo 001': (s, e) => `Nosferatu Capítulo ${three(e)} 720p.mkv`,
  '[Grupo] Nome - 01 [1080p]': (s, e) => `[Grupo] Nosferatu - ${two(e)} [1080p].mkv`,
  '01 - Título com número': (s, e) => `${two(e)} - Chapter ${13 - e}.mkv`,
  'Nome 01': (s, e) => `Nosferatu ${two(e)}.mkv`,
  '24 - 01, título que é número': (s, e) => `24 - ${two(e)}.mkv`,
  'Nome 001 Dublado 1080p': (s, e) => `Nosferatu ${three(e)} Dublado 1080p x264 5.1.mkv`,
  '101': (s, e) => `Nosferatu.${s}${two(e)}.hdtv.avi`,
};
// Tamanhos em que o arquivo errado sempre é maior que o pedido
const pack = (paths, wanted) => paths.map((p) => ({ path: p, bytes: p === wanted ? 3e8 : 2e9 }));
const pick = (paths, wanted, context) =>
  selectBestFile(pack(paths, wanted), (file) => file, { type: 'series', ...context })?.path;

for (const [label, name] of Object.entries(NAMES)) {
  test(`pack com arquivos "${label}": sai o episódio pedido`, () => {
    const episodes = Array.from({ length: 12 }, (_, i) => i + 1);
    for (const folder of ['', 'Nosferatu S02 1080p/']) {
      const paths = episodes.map((e) => folder + name(2, e));
      for (const e of episodes) {
        assert.equal(pick(paths, folder + name(2, e), { season: 2, episode: e }), folder + name(2, e));
      }
    }
  });
}

test('pack de várias temporadas em pastas: sai o episódio da temporada pedida', () => {
  const paths = [1, 2, 3].flatMap((s) => [1, 2, 3].map((e) => `Nosferatu Completo/${s}ª Temporada/Episódio ${two(e)}.mkv`));
  for (const s of [1, 2, 3]) {
    const wanted = `Nosferatu Completo/${s}ª Temporada/Episódio 02.mkv`;
    assert.equal(pick(paths, wanted, { season: s, episode: 2 }), wanted);
  }
});

test('anime com o número corrido da série: o ctx do play leva o número e o arquivo sai certo', () => {
  const paths = Array.from({ length: 40 }, (_, i) => `[Grupo] Nosferatu - ${three(i + 1)} [1080p].mkv`);
  const ctx = StreamService.decodeStreamContext(
    StreamService.encodeStreamContext({ type: 'series', season: 2, episode: 5, absoluteEpisode: 30 }),
  );
  assert.equal(ctx.absoluteEpisode, 30);
  assert.equal(pick(paths, paths[29], ctx), paths[29]);
  // Pasta com a temporada escrita: o número é o da temporada
  const own = paths.map((p) => `Nosferatu S02/${p}`);
  assert.equal(pick(own, own[4], ctx), own[4]);
});

test('o nome do episódio no arquivo continua valendo mais que um número solto', () => {
  const paths = ['01 - Prólogo.mkv', '02 - A Chegada.mkv', '03 - O Castelo.mkv'];
  assert.equal(pick(paths, paths[2], { season: 1, episode: 2, episodeTitle: 'O Castelo' }), paths[2]);
});

// ---------- Addon externo com dado torto ----------
const HASH = 'a'.repeat(40);
const GOOD = { title: 'Night of the Living Dead 1968 1080p.mkv', infoHash: HASH };

function mockSources(tortoStreams) {
  const json = (origin, match, body) =>
    mockAgent.get(origin).intercept({ path: match, method: 'GET' }).reply(200, body).persist();
  json('https://torto.example', () => true, { streams: tortoStreams });
  json('https://bom.example', () => true, { streams: [GOOD] });
  json('http://indexer.test', (p) => p.startsWith('/sources'), { indexer_names: [], indexers: [], api_version: 2 });
  json('http://indexer.test', (p) => !p.startsWith('/sources'), { results: [], count: 0 });
  json('https://v3-cinemeta.strem.io', () => true, { meta: { name: 'Night of the Living Dead', year: '1968' } });
}

const BAD = {
  'url numérica': { url: 5 }, 'magnet numérico': { magnet: 5 }, 'infoHash numérico': { infoHash: 5 },
  'fileName numérico': { fileName: 9, infoHash: 'b'.repeat(40) }, 'quality numérica': { quality: 1080, infoHash: 'b'.repeat(40) },
  'source numérica': { source: 4, infoHash: 'b'.repeat(40) }, 'behaviorHints torto': { behaviorHints: { filename: 7, bingeGroup: 4 } },
  'trackers que não são lista': { trackers: 5, infoHash: 'b'.repeat(40) }, 'genres e subtitles tortos': { genres: 5, subtitles: 'x', infoHash: 'b'.repeat(40) },
  'releaseGroup numérico': { releaseGroup: 5, indexer: 5, indexerLabel: 5, infoHash: 'b'.repeat(40) },
};
for (const [label, bad] of Object.entries(BAD)) {
  test(`addon com ${label} não derruba os outros streams`, async () => {
    const sameAddon = 'c'.repeat(40);
    mockSources([bad, { title: 'Night of the Living Dead 1968 720p.mkv', infoHash: sameAddon }]);
    const response = await setupRoutes().inject('/stream/movie/tt0063350.json');
    const hashes = response.json().streams.map((stream) => stream.infoHash);
    assert.ok(hashes.includes(HASH), 'o da outra fonte');
    assert.ok(hashes.includes(sameAddon), 'o do mesmo addon');
  });
}

test('addon não decide os campos internos do GuIndex', async () => {
  mockAgent.get('https://torto.example').intercept({ path: () => true }).reply(200, {
    streams: [{ ...GOOD, cached: true, inLibrary: true, direct: true, lacksEpisode: true, context: { episode: 9 }, uncertainEpisode: true }],
  });
  const [stream] = await new StremioAddonProvider('Torto', 'https://torto.example').getStreams('movie', 'tt0063350');
  for (const field of ['cached', 'inLibrary', 'direct', 'lacksEpisode', 'context', 'uncertainEpisode']) {
    assert.equal(stream[field], undefined, field);
  }
  assert.equal(stream.infoHash, HASH);
});

test('o id do pedido não troca o endereço chamado no addon', async () => {
  const paths = [];
  mockAgent.get('https://torto.example').intercept({ path: (p) => { paths.push(p); return true; } }).reply(200, { streams: [] }).persist();
  const provider = new StremioAddonProvider('Torto', 'https://torto.example/chave');
  await provider.getStreams('movie', '../../admin?x=1#');
  assert.ok(paths[0].startsWith('/chave/stream/movie/'), paths[0]);
  assert.ok(!paths[0].includes('?'), paths[0]);
  await provider.getStreams('series', 'tt0944947:1:2');
  assert.ok(paths.includes('/chave/stream/series/tt0944947:1:2.json'));
  await assert.rejects(provider.getStreams('..', 'x'));
  assert.equal(pathSegment('kitsu:1:2'), 'kitsu:1:2');
});

// ---------- Play no TorBox ----------
test('torrent apagado da conta é criado de novo em vez de cair no vídeo de espera', async () => {
  for (const [index, missing] of [{ statusCode: 200, data: { success: true, data: null } }, { statusCode: 500, data: { success: false, error: 'DATABASE_ERROR' } }].entries()) {
    const hash = String(index + 1).repeat(40);
    const torbox = mockAgent.get('https://api.torbox.app');
    const query = (p) => new URL(p, 'https://x').searchParams;
    const on = (match, reply) => torbox.intercept({ path: match, method: 'GET' }).reply(...reply).persist();
    on((p) => p.includes('/mylist') && !query(p).has('id'), [200, { success: true, data: [{ id: 70 + index, hash }] }]);
    on((p) => p.includes('/mylist') && query(p).get('id') === String(70 + index), [missing.statusCode, missing.data]);
    torbox.intercept({ path: '/v1/api/torrents/createtorrent', method: 'POST' }).reply(200, { success: true, data: { torrent_id: 80 + index, hash } });
    on((p) => p.includes('/mylist') && query(p).get('id') === String(80 + index), [200, { success: true, data: { id: 80 + index, download_present: true, files: [{ id: 0, name: 'Filme.mkv', size: 2e9 }] } }]);
    on((p) => p.includes('/requestdl') && query(p).get('torrent_id') === String(80 + index), [200, { success: true, data: `https://cdn.example/novo${index}.mkv` }]);
    const result = await new TorboxService(`token-apagado-${index}`).processMagnetToDirectUrl(`magnet:?xt=urn:btih:${hash}`);
    assert.equal(result.url, `https://cdn.example/novo${index}.mkv`);
  }
});

test('o link de download não vai para o log', async () => {
  const written = [];
  const levels = ['debug', 'log', 'info', 'warn', 'error'];
  const originals = levels.map((level) => console[level]);
  for (const level of levels) console[level] = (...args) => written.push(JSON.stringify(args));
  try {
    mockAgent.get('https://api.torbox.app').intercept({ path: (p) => p.includes('/requestdl') }).reply(200, { success: true, data: 'https://cdn.example/segredo.mkv' });
    assert.equal(await new TorboxClient({ token: 't' }).requestDownloadLink({ torrentId: 1 }), 'https://cdn.example/segredo.mkv');
  } finally {
    levels.forEach((level, i) => { console[level] = originals[i]; });
  }
  assert.ok(written.length > 0, 'o log do pedido continua existindo');
  assert.ok(!written.join('\n').includes('segredo.mkv'), written.join('\n'));
});

test('resposta sem fim do debrid e do Cinemeta para no teto', async () => {
  const { readTextCapped } = await import('../dist/utils/read-capped.js');
  async function* endless() { for (;;) yield Buffer.alloc(1024); }
  await assert.rejects(readTextCapped(endless(), 10_000), /teto/);
  const big = 'x'.repeat(65 * 1024 * 1024);
  mockAgent.get('https://api.torbox.app').intercept({ path: () => true }).reply(200, big);
  await assert.rejects(new TorboxClient({ token: 't' }).listTorrents(), /teto/);
  mockAgent.get('https://api.real-debrid.com').intercept({ path: () => true }).reply(200, big);
  await assert.rejects(new RealDebridService('t').getTorrentInfo('1'), /teto/);
});

// ---------- Rotas ----------
test('parâmetro repetido no /resolve responde 400 ou segue com o primeiro, nunca 500', async () => {
  const app = setupRoutes();
  assert.equal((await app.inject('/resolve?token=abc&magnet=&magnet=b')).statusCode, 400);
  assert.deepEqual({ ...parseSingleValueQuery('magnet=a&magnet=b&x=1%262') }, { magnet: 'a', x: '1&2' });
  mockAgent.get('https://api.real-debrid.com').intercept({ path: () => true, method: () => true }).reply(401, { error: 'bad_token', error_code: 8 }).persist();
  const repeated = await app.inject(`/resolve?token=abc&magnet=magnet:?xt=urn:btih:${HASH}&magnet=b&ctx=a&ctx=b`);
  assert.equal(repeated.statusCode, 302);
});

test('busca com "&" no catálogo Minha TorBox chega inteira', async () => {
  mockAgent.get('https://api.torbox.app').intercept({ path: () => true }).reply(200, {
    success: true,
    data: ['Tom & Jerry 1945.mkv', 'Tom Sawyer 1938.mkv'].map((name, id) => ({
      id: id + 1, hash: String(id + 1).repeat(40), name, download_present: true, download_finished: true, size: 2e9,
      files: [{ id: 0, name, short_name: name, size: 2e9 }],
    })),
  }).persist();
  const search = encodeURIComponent('Tom & Jerry');
  const response = await setupRoutes().inject(`/torbox/${'x'.repeat(36)}/catalog/other/guindex.torbox.library/search=${search}.json`);
  const names = response.json().metas.map((meta) => meta.name).join('|');
  assert.match(names, /Jerry/);
  assert.doesNotMatch(names, /Sawyer/);
});

test('o /configure escapa o Host do pedido', async () => {
  const response = await setupRoutes().inject({ url: '/configure', headers: { host: 'a"onx=y.example' } });
  assert.doesNotMatch(response.body, /a"onx/);
});

test('servidor aberto em outra pasta acha os arquivos de public/', () => {
  const elsewhere = mkdtempSync(path.join(tmpdir(), 'guindex-pasta-'));
  const routes = fileURLToPath(new URL('../dist/routes/routes.js', import.meta.url));
  const script = `
    const { setupRoutes } = await import(${JSON.stringify(routes)});
    const app = setupRoutes();
    const codes = [];
    for (const url of ['/logo.png', '/config-page.js', '/placeholder/downloading.mp4']) codes.push((await app.inject(url)).statusCode);
    const page = (await app.inject('/configure')).body;
    process.stdout.write('RESULTADO ' + JSON.stringify([...codes, /config-page\\.js\\?v=/.test(page)]));
    process.exit(0);`;
  try {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: elsewhere, encoding: 'utf8' });
    assert.match(run.stdout, /RESULTADO \[200,200,200,true\]/, run.stdout + run.stderr);
  } finally {
    rmSync(elsewhere, { recursive: true });
  }
});

// ---------- Cinemeta ----------
test('entrada nula nos vídeos do Cinemeta não derruba a busca nem o próximo episódio', async () => {
  mockAgent.get('https://v3-cinemeta.strem.io').intercept({ path: () => true }).reply(200, {
    meta: { name: 'X', videos: [null, 5, { season: 1, episode: 1, released: '2001-01-01' }, { season: 1, episode: 2, released: '2001-01-08' }] },
  });
  const parser = new TorrentParser();
  const meta = await new TitleMetadata(parser).fetchCinemetaMeta('series', 'tt7777777');
  assert.equal(parser.absoluteEpisode(meta, 1, 2), 2);
  assert.equal(nextEpisodeId('tt7777777:1:1'), 'tt7777777:1:2');
});

// ---------- torrent-indexer ----------
test('entrada nula na resposta do torrent-indexer não derruba a busca', () => {
  const good = { title: 'Night of the Living Dead 1968', info_hash: HASH };
  assert.deepEqual(new TorrentParser().normalizeTorrentPayload({ results: [null, 5, 'x', good] }), [good]);
});
