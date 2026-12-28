// Token recusado pelo debrid: aviso na lista, vídeo no play e página de configuração
// aberta a partir do addon instalado. Roda contra o build: npm test
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { MockAgent, setGlobalDispatcher } from 'undici';

process.env.BASE_URL = 'https://guindex.example';
process.env.STREMIO_ADDON_SOURCES = '[]';

const mockAgent = new MockAgent();
mockAgent.disableNetConnect();
setGlobalDispatcher(mockAgent);
const torbox = mockAgent.get('https://api.torbox.app');
const realdebrid = mockAgent.get('https://api.real-debrid.com');

const { SourceService } = await import('../dist/services/source-service.js');
const { StreamController } = await import('../dist/controllers/stream-controller.js');
const { TorboxService } = await import('../dist/services/torbox-service.js');
const { setupRoutes } = await import('../dist/routes/routes.js');

const app = setupRoutes();
const originalFetch = SourceService.fetchStreamsFromAllSources;
afterEach(() => { SourceService.fetchStreamsFromAllSources = originalFetch; });

const HASH = 'c'.repeat(40);
const MAGNET = `magnet:?xt=urn:btih:${HASH}`;
const BAD = JSON.stringify({ success: false, error: 'BAD_TOKEN', detail: 'Your token is invalid or has expired.', data: null });
const source = () => [{ magnet: MAGNET, infoHash: HASH, fileName: 'Filme 1080p', quality: '1080p' }];
const ask = (id, extra) => new StreamController().handleStreamRequest({ type: 'movie', id, extra });

test('TorBox recusa o token: a primeira linha avisa e abre a configuração', async () => {
  SourceService.fetchStreamsFromAllSources = async () => source();
  torbox.intercept({ path: /./, method: () => true }).reply(401, BAD).persist();
  const { streams } = await ask('tt9000001', { debridProvider: 'torbox', torboxToken: 'token errado' });
  assert.equal(streams.length, 2);
  assert.match(streams[0].title, /TorBox recusou o seu token/);
  assert.equal(streams[0].externalUrl, 'https://guindex.example/torbox/token%20errado/configure');
  assert.equal(streams[0].url, undefined);
});

test('token recusado só na lista da conta (disponibilidade já em memória) também é notado', async () => {
  torbox.intercept({ path: /./, method: () => true }).reply(401, BAD).persist();
  await assert.rejects(TorboxService.accountLibrary('outro token errado'));
  assert.equal(TorboxService.isTokenRefused('outro token errado'), true);
});

test('Real-Debrid recusa o token: o mesmo aviso', async () => {
  SourceService.fetchStreamsFromAllSources = async () => source();
  realdebrid.intercept({ path: /torrents/, method: 'GET' }).reply(401, '{"error":"bad_token","error_code":8}').persist();
  const { streams } = await ask('tt9000002', { debridProvider: 'realdebrid', realdebridToken: 'TOKENDOREALDEBRIDQUEVENCEU' });
  assert.match(streams[0].title, /Real-Debrid recusou o seu token/);
});

test('token curto demais: a lista sai em P2P, com o aviso no topo', async () => {
  SourceService.fetchStreamsFromAllSources = async () => source();
  const { streams } = (await app.inject('/realdebrid/abc/stream/movie/tt9000004.json')).json();
  assert.match(streams[0].title, /Real-Debrid recusou o seu token/);
  assert.match(streams[1].url, /^magnet:/);
  const semToken = (await app.inject('/stream/movie/tt9000004.json')).json();
  assert.equal(semToken.streams.length, 1);
});

test('403 de plano sem o recurso não é token recusado', async () => {
  const other = new MockAgent();
  other.disableNetConnect();
  setGlobalDispatcher(other);
  other.get('https://api.torbox.app').intercept({ path: /./, method: () => true })
    .reply(403, '{"success":false,"error":"PLAN_RESTRICTED_FEATURE","detail":"x"}').persist();
  SourceService.fetchStreamsFromAllSources = async () => source();
  const { streams } = await ask('tt9000003', { debridProvider: 'torbox', torboxToken: 'token-de-plano-gratis' });
  setGlobalDispatcher(mockAgent);
  assert.equal(streams.length, 1);
});

test('play com token recusado leva ao vídeo que explica, e os dois vídeos existem', async () => {
  const play = await app.inject(`/torbox/token-errado/resolve?magnet=${encodeURIComponent(MAGNET)}`);
  assert.equal(play.statusCode, 302);
  assert.equal(play.headers.location, 'https://guindex.example/placeholder/token-invalido.mp4');
  for (const name of ['downloading.mp4', 'token-invalido.mp4']) {
    const video = await app.inject(`/placeholder/${name}`);
    assert.equal(video.statusCode, 200, name);
    assert.equal(video.headers['content-type'], 'video/mp4');
    assert.equal(video.rawPayload.subarray(4, 8).toString(), 'ftyp', `${name} é um MP4`);
  }
});

test('o addon instalado abre a configuração com o provedor e o token dele', async () => {
  const manifest = (await app.inject('/realdebrid/TOKENDOUSUARIODOREALDEBRID1234/manifest.json')).json();
  assert.equal(manifest.behaviorHints.configurable, true);
  assert.equal(manifest.behaviorHints.configurationRequired, false);

  const page = await app.inject('/realdebrid/TOKENDOUSUARIODOREALDEBRID1234/configure');
  assert.equal(page.statusCode, 200);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.match(page.body, /id="rdToken"[^>]*value="TOKENDOUSUARIODOREALDEBRID1234"/);
  assert.match(page.body, /<option value="realdebrid" selected>/);

  const evil = await app.inject(`/torbox/${encodeURIComponent('"><script>alert(1)</script>')}/configure`);
  assert.doesNotMatch(evil.body, /<script>alert/);
});

test('a página não manda o token a ninguém: QR feito no navegador e sem referrer', async () => {
  const page = await app.inject('/configure');
  const script = await app.inject('/config-page.js');
  assert.doesNotMatch(page.body + script.body, /qrserver/);
  assert.match(page.body, /<meta name="referrer" content="no-referrer">/);
  assert.match(page.body, /src="\/qrcode\.js\?v=[0-9a-f]{12}"/);
  assert.equal((await app.inject('/qrcode.js')).statusCode, 200);
});
