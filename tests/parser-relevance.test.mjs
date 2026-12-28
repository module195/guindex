// Relevância de torrents sem IMDb: ano dentro do título, títulos curtos,
// número por extenso e episódio duplo. Roda contra o build: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { TorrentParser } = await import('../dist/services/torrent-parser.js');
const parser = new TorrentParser();

const movie = (targetTitles, releaseYear) => ({
  parsed: { imdbId: 'tt0000001' },
  type: 'movie',
  targetTitles,
  releaseYear,
});
const episode = (targetTitles, season, ep) => ({
  parsed: { imdbId: 'tt0000002', season, episode: ep },
  type: 'series',
  targetTitles,
});

test('ano que faz parte do nome não descarta o filme (Blade Runner 2049)', () => {
  assert.equal(parser.isRelevantTorrent({ title: 'Blade Runner 2049 (2017) 1080p' }, movie(['Blade Runner 2049'], 2017)), true);
  assert.equal(parser.isRelevantTorrent({ title: 'Blade Runner 2049 2017 1080p Dublado' }, movie(['Blade Runner 2049'], 2017)), true);
});

test('ano errado continua descartando', () => {
  assert.equal(parser.isRelevantTorrent({ title: 'Blade Runner 1982 1080p' }, movie(['Blade Runner'], 2017)), false);
  assert.equal(parser.isRelevantTorrent({ title: 'Duna 1984 1080p' }, movie(['Duna'], 2021)), false);
});

test('título curto casa como palavra inteira no começo (Up)', () => {
  assert.equal(parser.isRelevantTorrent({ title: 'Up 2009 1080p' }, movie(['Up'], 2009)), true);
  assert.equal(parser.isRelevantTorrent({ title: 'Up Altas Aventuras 2009 1080p' }, movie(['Up'], 2009)), true);
  assert.equal(parser.isRelevantTorrent({ title: 'Upgrade 2009 1080p' }, movie(['Up'], 2009)), false);
  assert.equal(parser.isRelevantTorrent({ title: 'Superman 2009 1080p' }, movie(['Up'], 2009)), false);
});

test('título de uma palavra casa só como palavra inteira (Dark)', () => {
  // Sem IMDb, "Dark" casava por substring com "Darkland" e "Darkness Falls"
  assert.equal(parser.isRelevantTorrent({ title: 'Darkland: O Retorno (2023) Torrent Dual Áudio' }, episode(['Dark'], 3, 1)), false);
  assert.equal(parser.isRelevantTorrent({ title: 'Anderson.Falls.2020.1080p.WEBRip.Dublado.mkv', original_title: 'Darkness Falls' }, episode(['Dark'], 3, 1)), false);
  assert.equal(parser.isRelevantTorrent({ title: 'Dark S03 WEB-DL 1080p DUAL' }, episode(['Dark'], 3, 1)), true);
  assert.equal(parser.isRelevantTorrent({ title: 'DARK 3ª Temporada (2020) Dublado WEB-DL 720p' }, episode(['Dark'], 3, 1)), true);
  assert.equal(parser.isRelevantTorrent({ title: 'Dark.S03E01.1080p.WEB' }, episode(['Dark'], 3, 1)), true);
  // Título de várias palavras segue por substring compacta (Spider-Man = Spiderman)
  assert.equal(parser.isRelevantTorrent({ title: 'Spiderman 2002 1080p' }, movie(['Spider-Man'], 2002)), true);
});

test('"Parte Dois" casa com "Parte 2"', () => {
  assert.equal(parser.isRelevantTorrent({ title: 'Duna Parte 2 2024 1080p' }, movie(['Duna: Parte Dois'], 2024)), true);
  assert.equal(parser.isRelevantTorrent({ title: 'Dune Part Two 2024 1080p' }, movie(['Dune: Part 2'], 2024)), true);
});

test('episódio duplo S04E01E02 extrai temporada e episódio', () => {
  const t = { title: 'The Boys S04E01E02 1080p' };
  assert.equal(parser.extractSeasonFromTorrent(t), 4);
  assert.equal(parser.extractEpisodeFromTorrent(t), 1);
  assert.equal(parser.isRelevantTorrent(t, episode(['The Boys'], 4, 1)), true);
  assert.equal(parser.isRelevantTorrent(t, episode(['The Boys'], 3, 1)), false);
});

// Stick S02E05 no bludv: o post publica o magnet com "&dnStick.S02E05..." (sem
// "="), o torrent-indexer perde o nome e o título vira o do post, "2ª Temporada".
// Sem olhar o dn, o torrent passava como pack da temporada e tocava o E05 no E06.
const stickE05 = {
  title: '[UNSAFE] Stick 2ª Temporada Torrent (2026) Dual Áudio 5.1 WEB-DL 1080p (brazilian, eng)',
  original_title: 'Stick 2ª Temporada Torrent (2026) Dual Áudio 5.1 WEB-DL 1080p (brazilian, eng)',
  imdb: 'https://www.imdb.com/title/tt31710249/',
  magnet_link:
    'magnet:?xt=urn:btih:00313d8a73fa29ad6898b0e0d3ae6bd8a8f4f7f6&dnStick.S02E05.1080p.DUAL.5.1+%5D&tr=udp://tracker.opentrackr.org:1337/announce',
};
const stick = (ep) => ({ parsed: { imdbId: 'tt31710249', season: 2, episode: ep }, type: 'series', targetTitles: ['Stick'] });

test('pack de temporada pelo título, mas o dn diz o episódio: só vale nele (Stick S02E05)', () => {
  assert.equal(parser.isRelevantTorrent(stickE05, stick(6)), false);
  assert.equal(parser.isRelevantTorrent(stickE05, stick(5)), true);
});

test('dn sem "=" é lido; o primeiro dn do link vale', () => {
  assert.equal(parser.extractMagnetDisplayName(stickE05.magnet_link), 'Stick.S02E05.1080p.DUAL.5.1 ]');
  assert.equal(
    parser.extractMagnetDisplayName('magnet:?xt=urn:btih:abc&dnShow.S01E05&tr=x&dn=SITE.COM-.EPISODIO-05'),
    'Show.S01E05',
  );
  assert.equal(parser.extractMagnetDisplayName('magnet:?xt=urn:btih:abc&dn=Show.S01E02+1080p'), 'Show.S01E02 1080p');
  assert.equal(parser.extractMagnetDisplayName('magnet:?xt=urn:btih:abc&tr=x'), undefined);
});

test('pack de temporada de verdade continua valendo para qualquer episódio', () => {
  const pack = { ...stickE05, magnet_link: 'magnet:?xt=urn:btih:abc&dn=Stick.S02.1080p.WEB-DL' };
  assert.equal(parser.isRelevantTorrent(pack, stick(6)), true);
  const noDn = { ...stickE05, magnet_link: 'magnet:?xt=urn:btih:abc' };
  assert.equal(parser.isRelevantTorrent(noDn, stick(6)), true);
});

// Série "Harry Potter" (2026): sem IMDb, os filmes de mesmo nome passavam pelo título.
const harryPotter = (season, ep) => ({
  parsed: { imdbId: 'tt13918446', season, episode: ep },
  type: 'series',
  targetTitles: ['Harry Potter'],
  releaseYear: 2026,
  imdbAliases: [],
});

test('filme de mesmo nome sem IMDb não entra na série (Harry Potter)', () => {
  const ctx = harryPotter(1, 1);
  assert.equal(parser.isRelevantTorrent({ title: 'Harry Potter e a Pedra Filosofal (2001) 1080p Dublado', year: '2001' }, ctx), false);
  assert.equal(parser.isRelevantTorrent({ title: 'Harry.Potter.e.o.Prisioneiro.de.Azkaban.2004.BluRay.1080p' }, ctx), false);
  assert.equal(parser.isRelevantTorrent({ title: 'Harry Potter toda sua jornada (dublado pt)', original_title: 'Harry Potter - Todos os Filmes', year: '2001' }, ctx), false);
  // Item de "Listão de filmes": sem ano e sem nada de série
  assert.equal(parser.isRelevantTorrent({ title: 'Harry Potter e a Camara Secreta(...', original_title: 'Listão De Filmes Dublado', year: '' }, ctx), false);
  // IMDb de um filme continua descartado
  assert.equal(parser.isRelevantTorrent({ title: 'Harry Potter e a Pedra Filosofal 4K', imdb: 'tt0241527' }, ctx), false);
});

test('release da série sem IMDb continua entrando (Harry Potter)', () => {
  const ctx = harryPotter(1, 1);
  assert.equal(parser.isRelevantTorrent({ title: 'Harry.Potter.e.a.Pedra.Filosofal.S01E01.1080p.WEB-DL.DUAL' }, ctx), true);
  assert.equal(parser.isRelevantTorrent({ title: 'Harry Potter 1ª Temporada Completa (2026) WEB-DL', year: '2026' }, ctx), true);
  assert.equal(parser.isRelevantTorrent({ title: 'Harry Potter (2026) WEB-DL', magnet_link: 'magnet:?xt=urn:btih:abc&dn=Harry.Potter.S01E01.1080p' }, ctx), true);
  assert.equal(parser.isRelevantTorrent({ title: 'Harry Potter Série (2026) 1080p Dual' }, ctx), true);
  // Com o IMDb da série, o nome não precisa ter marca de série
  assert.equal(parser.isRelevantTorrent({ title: 'Harry Potter e a Pedra Filosofal 1080p', imdb: 'tt13918446' }, ctx), true);
});

// Resposta real do /indexers/multi (28/12/2026): páginas "Todas as Temporadas" e
// "Todas 1ª a 5ª Temporada" com um torrent por temporada.
const { results: breakingBad } = JSON.parse(
  readFileSync(new URL('./fixtures/breaking-bad-multi-2026-12-28.json', import.meta.url), 'utf8'),
);
const FAN_MOVIE = '354e18fe'; // filme de fã com o IMDb da série e sem temporada no nome
for (const [season, ep, expected] of [
  [1, 1, ['bbd4d315', 'e5979154', 'e9876a16', 'c1f61689', 'abde0d9e']],
  [2, 1, ['f32eb77f', '8bc586d0']],
  [5, 9, ['525f80c8', '76beedd3', 'bd965697']],
]) {
  test(`Breaking Bad S${season}E${ep}: só os packs da temporada pedida`, () => {
    const context = { parsed: { imdbId: 'tt0903747', season, episode: ep }, type: 'series', targetTitles: ['Breaking Bad'] };
    const kept = breakingBad.filter((t) => parser.isRelevantTorrent(t, context)).map((t) => t.info_hash.slice(0, 8));
    assert.deepEqual(kept.sort(), [...expected, FAN_MOVIE].sort());
  });
}

const ALL_SEASONS = 'Breaking Bad – Todas as Temporadas Completas';
const seasonsKept = (torrent, titles = ['Breaking Bad']) =>
  [1, 2, 3, 4, 5, 6].filter((season) => parser.isRelevantTorrent({ imdb: 'tt0000002', ...torrent }, episode(titles, season, 1)));

test('pack da série inteira continua valendo em qualquer temporada', () => {
  for (const title of ['Breaking Bad Série Completa 1080p', 'Breaking Bad Todas as Temporadas 720p']) {
    assert.deepEqual(seasonsKept({ title, original_title: ALL_SEASONS }), [1, 2, 3, 4, 5, 6], title);
  }
  // Mais de uma temporada no nome: vale a regra da página, como antes
  for (const title of ['Breaking Bad S01-S05 1080p', 'Breaking Bad S01-05 1080p', 'Breaking Bad 1ª e 2ª Temporada', 'Breaking Bad 5 Temporadas', 'Breaking Bad Temporada 1, 2 e 3']) {
    assert.deepEqual(seasonsKept({ title, original_title: ALL_SEASONS }), [1, 2, 3, 4, 5, 6], title);
  }
  assert.deepEqual(seasonsKept({ title: 'Breaking Bad S01-S05 1080p' }), [1, 2, 3, 4, 5]);
});

test('nome próprio sem temporada numa página de todas as temporadas continua passando', () => {
  assert.deepEqual(seasonsKept({ title: 'Breaking Bad 1080p Dual Áudio 5.1', original_title: ALL_SEASONS }), [1, 2, 3, 4, 5, 6]);
});

test('a temporada do nome próprio vence a da página', () => {
  for (const title of ['Breaking Bad S02E01 1080p', 'Breaking Bad 2 Temporada BDRip', 'Breaking.Bad.2.Temporada.1080p', 'Breaking Bad Temporada 2', 'Breaking Bad 2 Temporada 5.1 Dual']) {
    assert.deepEqual(seasonsKept({ title, original_title: ALL_SEASONS }), [2], title);
  }
  const dn = (name) => `magnet:?xt=urn:btih:${'a'.repeat(40)}&dn=${encodeURIComponent(name)}`;
  assert.deepEqual(seasonsKept({ title: 'Breaking Bad 1080p', original_title: ALL_SEASONS, magnet_link: dn('Breaking.Bad.S03.1080p') }), [3]);
  // title e dn em desacordo: não há uma temporada só, vale a regra de antes
  assert.deepEqual(
    seasonsKept({ title: 'Breaking Bad 2ª Temporada', original_title: ALL_SEASONS, magnet_link: dn('Breaking.Bad.S03.1080p') }),
    [1, 2, 3, 4, 5, 6],
  );
});

test('número que faz parte do título pedido não é temporada (Round 6, Station 19)', () => {
  const round = ['Squid Game', 'Round 6'];
  assert.deepEqual(seasonsKept({ title: 'Round 6 Temporada Completa 1080p' }, round), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(seasonsKept({ title: 'Round 6 2 Temporada Completa', original_title: 'Round 6 Todas as Temporadas' }, round), [2]);
  const station = { original_title: 'Station 19 Todas as Temporadas' };
  assert.deepEqual(seasonsKept({ title: 'Station 19 Temporada 2 1080p', ...station }, ['Station 19']), [2]);
  assert.deepEqual(seasonsKept({ title: 'Estação.19.3.Temporada.1080p', ...station }, ['Station 19', 'Estacao 19']), [3]);
});

test('ano ou resolução colados na temporada não formam faixa', () => {
  for (const [name, season] of [
    ['Smallville 2001 - 5ª Temporada', 5],
    ['Smallville 2005 - 8ª Temporada Completa', 8],
    ['Show Temporada 2 - 720p Dual', 2],
    ['Show Season 2 - 1080p WEB-DL', 2],
    ['Show Temp. 2 - 720p', 2],
    ['Show Temporada 2 e 720p', 2],
    ['Show Temporada 2 - 1080i', 2],
    ['Show Temporada 2 - 4K Dual', 2],
    ['Show Temporada 2 - 2009', 2],
  ]) {
    const titles = [name.split(' ')[0]];
    const kept = (torrent) =>
      Array.from({ length: 12 }, (_, i) => i + 1).filter((s) =>
        parser.isRelevantTorrent({ imdb: 'tt0000002', ...torrent }, episode(titles, s, 1)),
      );
    assert.deepEqual(kept({ title: name }), [season], name);
    // Só no nome da página, a regra antiga também lê a temporada certa
    assert.deepEqual(kept({ title: `${titles[0]} Dual Áudio`, original_title: name }), [season], `página: ${name}`);
  }
});

test('faixa de temporadas de verdade não muda', () => {
  for (const [name, start, end] of [
    ['Breaking Bad 1ª até 5ª Temporada Completa', 1, 5],
    ['Breaking Bad (2008) 1ª a 5ª Temporada', 1, 5],
    ['Show Temporada 1 a 3', 1, 3],
    ['Show Temporada 1 e 2 1080p', 1, 2],
    ['Show Temporadas 1-3 720p', 1, 3],
    ['Show S01-S05 1080p', 1, 5],
    ['Show T1-T5', 1, 5],
    ['Show Seasons 1-3', 1, 3],
    ['Show Temp. 1 a 10', 1, 10],
  ]) {
    assert.deepEqual(parser.extractSeasonRangeFromTexts([name]), { start, end }, name);
  }
});
