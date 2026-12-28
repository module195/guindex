// Addon externo que perde a janela: entra no pedido seguinte do mesmo título.
// Roda contra o build: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.SOURCE_GRACE_MS = '40';

const { SourceService } = await import('../dist/services/source-service.js');
const { SOURCES } = await import('../dist/config/sources.js');
const { isLateResultsPending, onLateResults } = await import('../dist/services/torrent-indexer-shared.js');
const { TorrentIndexerProvider } = await import('../dist/services/torrent-indexer-provider.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const main = (count) => ({
  name: 'GuIndex',
  primary: true,
  getStreams: async () => Array.from({ length: count }, (_, i) => ({ title: `principal ${i}` })),
});
function addon(delayMs) {
  const source = { name: 'Addon', calls: 0, async getStreams() { source.calls++; await sleep(delayMs); return [{ title: 'do addon' }]; } };
  return source;
}
const titles = async (id, options) =>
  (await SourceService.fetchStreamsFromAllSources('movie', id, options)).map((stream) => stream.title);

test('addon atrasado: fora da primeira resposta, dentro da segunda, sem outra consulta', async () => {
  const slow = addon(150);
  SOURCES.splice(0, SOURCES.length, main(5), slow);
  const notified = [];
  const stop = onLateResults((type, id) => notified.push(`${type}|${id}`));

  assert.equal((await titles('tt1')).includes('do addon'), false);
  assert.equal(isLateResultsPending('movie', 'tt1'), true, 'a resposta não fica guardada no cliente');
  await sleep(200);
  assert.deepEqual(notified, ['movie|tt1'], 'o cache do /stream descarta a resposta sem o addon');
  assert.equal(isLateResultsPending('movie', 'tt1'), false);

  assert.equal((await titles('tt1')).includes('do addon'), true);
  assert.equal(slow.calls, 1);
  await titles('tt1', { forceFresh: true });
  assert.equal(slow.calls, 2, 'fresh=1 consulta de novo');
  await sleep(200);
  stop();
});

test('com poucos streams na fonte principal, a janela é maior', async () => {
  SOURCES.splice(0, SOURCES.length, main(2), addon(70));
  assert.equal((await titles('tt2')).includes('do addon'), true);
});

test('id sem IMDb não vira busca por texto', async () => {
  const provider = new TorrentIndexerProvider('GuIndex', 'http://127.0.0.1:9');
  assert.deepEqual(await provider.getStreams('movie', 'banana'), []);
  assert.deepEqual(await provider.getStreams('series', 'kitsu:7442:1'), []);
});
