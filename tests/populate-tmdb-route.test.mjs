// Os scripts populate:* rodam num processo à parte, com a rede trocada por respostas falsas.
// IF-04 (auditoria de 09/11/2026): o populate:tmdb chamava /indexers/all, rota que não existe
// (o torrent-indexer responde 200 com a documentação), e contava como sucesso.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Roda dist/scripts/<nome> com `reply(url)` no lugar do fetch e sem as pausas entre buscas. */
function runScript(name, reply) {
  const preload = `
    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      console.log('PEDIDO ' + url.host + url.pathname + url.search);
      const { status = 200, body } = (${reply})(url);
      return new Response(JSON.stringify(body), { status });
    };
    const wait = globalThis.setTimeout;
    globalThis.setTimeout = (fn, _ms, ...args) => wait(fn, 0, ...args);`;
  const script = fileURLToPath(new URL(`../dist/scripts/${name}.js`, import.meta.url));
  const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, script], {
    env: { PATH: process.env.PATH, TMDB_API_KEY: 'chave-de-teste', TMDB_PAGES: '1', TORRENT_INDEXER_URL: 'http://indexer.test' },
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, output })));
}

/** TMDB com um filme só; o torrent-indexer responde o que `indexer` disser. */
const withOneMovie = (indexer) => `(url) => {
  if (url.host === 'indexer.test') return ${indexer};
  if (url.pathname === '/3/trending/movie/week') return { body: { results: [{ id: 1, title: 'Filme', original_title: 'Movie', release_date: '2020-01-01' }] } };
  if (url.pathname === '/3/movie/1') return { body: { title: 'Movie', imdb_id: 'tt0000001' } };
  return { body: { results: [] } };
}`;

test('populate:tmdb busca em /indexers/multi com o IMDb e os títulos', async () => {
  const { code, output } = await runScript('populate-tmdb', withOneMovie('{ body: { results: [{}], count: 1 } }'));
  assert.equal(code, 0, output);
  const [call] = output.match(/PEDIDO indexer\.test\S+/) ?? [];
  assert.equal(call, 'PEDIDO indexer.test/indexers/multi?q=tt0000001&q=Filme&q=Filme+2020&q=Movie&q=Movie+2020');
  assert.match(output, /1 de 1 buscas/);
});

test('populate:tmdb em que nenhuma busca funcionou sai com erro', async () => {
  for (const indexer of ['{ body: { indexer_names: [] } }', '{ status: 502, body: {} }', "{ body: { results: [], calls: [{ indexer: 'a', state: 'error' }, { indexer: 'b', state: 'skipped' }] } }"]) {
    const { code, output } = await runScript('populate-tmdb', withOneMovie(indexer));
    assert.match(output, /0 de 1 buscas/);
    assert.equal(code, 1, output);
  }
});

test('populate:latest só sai com sucesso se leu alguma página', async () => {
  const sources = "if (url.pathname === '/') return { body: { indexer_names: ['betor'] } };";
  const ok = await runScript('fetch-latest', `(url) => { ${sources} return { body: { results: url.searchParams.get('page') === '1' ? [{}] : [] } }; }`);
  assert.equal(ok.code, 0, ok.output);
  const down = await runScript('fetch-latest', `(url) => { ${sources} return { status: 502, body: {} }; }`);
  assert.equal(down.code, 1, down.output);
  const none = await runScript('fetch-latest', '() => ({ body: {} })');
  assert.equal(none.code, 1, none.output);
});
