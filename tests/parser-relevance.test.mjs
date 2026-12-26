// Relevância de torrents sem IMDb: ano dentro do título, títulos curtos,
// número por extenso e episódio duplo. Roda contra o build: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';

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
