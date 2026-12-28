// Conferência do nome do release (outro filme da série, episódio solto de anime, CAM...).
// Os nomes são de releases reais do índice (28/12/2026). Roda contra o build: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { TorrentParser } = await import('../dist/services/torrent-parser.js');
const match = await import('../dist/services/title-match.js');
const { selectBestFile } = await import('../dist/services/file-selection.js');
const { reconcileAudioWithRelease } = await import('../dist/services/audio-language.js');

const parser = new TorrentParser();
const IMDB = 'tt0000001';
const relevant = (context, title, extra = {}) => parser.isRelevantTorrent({ title, imdb: IMDB, ...extra }, context);
const movie = (targetTitles, releaseYear) => ({ parsed: { imdbId: IMDB }, type: 'movie', targetTitles, releaseYear });
const series = (targetTitles, season, episode, extra = {}) => ({
  parsed: { imdbId: IMDB, season, episode },
  type: 'series',
  targetTitles,
  ...extra,
});

test('continuação com o IMDb do primeiro filme não entra', () => {
  const matrix = movie(['The Matrix', 'Matrix'], 1999);
  assert.equal(relevant(matrix, 'Matrix 1999 1080p BluRay DUAL'), true);
  assert.equal(relevant(matrix, 'Matrix 1 Dublado'), true);
  assert.equal(relevant(matrix, 'Matrix 3 Revolutions'), false);
  assert.equal(relevant(matrix, 'Matrix 2 Reloaded (1999) 1080p'), false);
  const godfather = movie(['The Godfather', 'O Poderoso Chefão'], 1972);
  assert.equal(relevant(godfather, 'O Poderoso Chefão Parte III 1080p'), false);
  assert.equal(relevant(godfather, 'O Poderoso Chefão 1972 5.1 1080p'), true, '5.1 é áudio');
});

test('pedido da continuação aceita o número por extenso, em romano ou "Parte"', () => {
  const dune = movie(['Dune: Part Two', 'Duna: Parte Dois'], 2024);
  assert.equal(relevant(dune, 'Duna Parte 2 2024 1080p'), true);
  assert.equal(relevant(dune, 'Dune Part Two 2024 2160p'), true);
  assert.equal(relevant(movie(['Mortal Kombat II', 'Mortal Kombat 2'], 2026), 'Mortal Kombat II (2026) 1080p'), true);
});

test('coletânea entra, e o arquivo é o do filme pedido', () => {
  assert.equal(relevant(movie(['Halloween'], 1978), 'Halloween 1978-2022 Coleção 1080p'), true);
  const pick = (names, context) =>
    selectBestFile(names, (path) => ({ path, bytes: 4e9 + names.indexOf(path) }), { type: 'movie', ...context });
  assert.equal(
    pick(['Halloween 1978.mkv', 'Halloween Ends 2022.mkv'], { title: 'Halloween', year: 1978 }),
    'Halloween 1978.mkv',
  );
  assert.equal(
    pick(['Halloween.1978-2022/Halloween.1978.mkv', 'Halloween.1978-2022/Halloween.2022.mkv'], { title: 'Halloween', year: 1978 }),
    'Halloween.1978-2022/Halloween.1978.mkv',
    'o ano da pasta não conta quando o arquivo diz o dele',
  );
  assert.equal(pick(['Matrix.mkv', 'Matrix 2 Reloaded.mkv'], { title: 'Matrix' }), 'Matrix.mkv');
  assert.equal(pick(['Matrix.mkv', 'Matrix 2.mkv'], { title: 'Matrix 2' }), 'Matrix 2.mkv');
});

test('sem IMDb, outro subtítulo é outro filme', () => {
  const batman = movie(['Batman'], 1989);
  const noImdb = { imdb: undefined };
  assert.equal(relevant(batman, 'Batman O Cavaleiro das Trevas Ressurge 1080p', noImdb), false);
  assert.equal(relevant(batman, 'Batman 1989 Remasterizado 1080p', noImdb), true);
});

test('série: filme, legendas avulsas e extras com o IMDb dela ficam de fora', () => {
  assert.equal(relevant(series(['Breaking Bad'], 3, 6), 'Breaking Bad The Movie 2017 Bluray 720p Legendado'), false);
  assert.equal(relevant(series(['The Office'], 3, 10), 'The Office Legendas 1-9'), false);
  assert.equal(relevant(series(['Chernobyl'], 1, 1), 'Chernobyl Extras 2019 (720p)'), false);
  // "Legendas 720p" num pack é a descrição dele
  assert.equal(relevant(series(['Friends'], 2, 1), 'Friends 2ª Temporada (1995) Dual Áudio Legendas 720p'), true);
});

test('temporada com erro de digitação é lida', () => {
  assert.equal(relevant(series(['Friends'], 5, 14), 'Friends 7 temporda dublada'), false);
  assert.equal(relevant(series(['Friends'], 7, 1), 'Friends 7 temporda dublada'), true);
  assert.equal(relevant(series(['Friends'], 1, 1), 'FriendsS06 DUAL 720p'), false);
  assert.equal(relevant(series(['Friends'], 6, 1), 'FriendsS06 DUAL 720p'), true);
});

test('lista de episódios separada por espaço vale para todos eles', () => {
  const name = 'Wandinha S02E01 02 03 04 1080p WEB-DL DUAL';
  for (const episode of [1, 2, 4]) assert.equal(relevant(series(['Wandinha'], 2, episode), name), true, `E${episode}`);
  assert.equal(relevant(series(['Wandinha'], 2, 5), name), false);
});

test('anime: o número solto é o episódio da série inteira ou da temporada', () => {
  const onePiece = (season, episode, absoluteEpisode) => series(['One Piece'], season, episode, { absoluteEpisode });
  assert.equal(relevant(onePiece(2, 1, 9), 'One Piece - 809 [720p]'), false);
  assert.equal(relevant(onePiece(19, 30, 809), 'One Piece - 809 [720p]'), true);
  assert.equal(relevant(onePiece(2, 1, 9), 'OpEx_590_HD.mkv'), false);
  assert.equal(relevant(onePiece(2, 1, 9), '1 - East Blue [1 ao 47]'), true);
  assert.equal(relevant(onePiece(4, 1, 78), '1 - East Blue [1 ao 47]'), false);
  // O número depois do "_" num nome de quem publicou não é episódio
  assert.equal(relevant(series(['Game of Thrones'], 5, 1), 'Game of Thrones - 5ª Temporada 720p Dual Áudio - Alan_680 Bluray'), true);
});

test('saga sem episódios no nome entra marcada como incerta', () => {
  const ctx = series(['Dragon Ball Z'], 1, 10, { absoluteEpisode: 10 });
  const saga = { title: 'Dragon Ball Z - Saga de Freeza 720p dublado', imdb: IMDB };
  assert.equal(parser.isRelevantTorrent(saga, ctx), true);
  assert.equal(parser.hasUncertainEpisode(saga, ctx), true);
  assert.equal(parser.hasUncertainEpisode({ title: 'Dragon Ball Z 1ª Temporada' }, ctx), false);
});

test('refilmagem com o IMDb do original entra marcada como incerta', () => {
  const videos = [
    { season: 1, episode: 1, released: '1999-10-20T00:00:00.000Z' },
    { season: 2, episode: 1, released: '2001-03-21T00:00:00.000Z' },
  ];
  assert.equal(parser.seasonYear({ videos }, 2), 2001);
  assert.equal(parser.seasonYear({ videos: [{ season: 2, episode: 1 }] }, 2), undefined, 'sem data');
  const ctx = series(['One Piece'], 2, 1, { seasonYear: 2001 });
  assert.equal(parser.hasUncertainEpisode({ title: 'ONE.PIECE.A.Série.S02.2026.WEB-DL.1080p' }, ctx), true);
  assert.equal(parser.hasUncertainEpisode({ title: 'One Piece S02 1999 1080p' }, ctx), false);
  assert.equal(parser.hasUncertainEpisode({ title: 'One Piece S02 1080p' }, ctx), false);
});

test('posição do episódio na série, sem contar os especiais', () => {
  const videos = [[0, 1], [1, 1], [1, 2], [2, 1], [2, 2]].map(([season, episode]) => ({ season, episode }));
  assert.equal(parser.absoluteEpisode({ videos }, 2, 1), 3);
  assert.equal(parser.absoluteEpisode({ videos }, 3, 1), undefined);
  assert.equal(parser.absoluteEpisode(undefined, 1, 1), undefined);
});

test('CAM e 3D saem do nome, sem confundir com palavra do título nem com a extensão .ts', () => {
  for (const name of ['Filme 2026 HDCAM 1080p', 'Filme.2026.CAMRip.1080p', 'Filme 2026 HDTS', 'Filme 2026 CAM 720p']) {
    assert.equal(match.isCamRelease([name]), true, name);
  }
  for (const name of ['Filme 2026 1080p WEB-DL', 'Cam Girl 2018 1080p', 'filme.2020.ts', 'Filme 1080p DTS']) {
    assert.equal(match.isCamRelease([name], ['Cam Girl']), false, name);
  }
  assert.equal(match.is3dRelease(['Titanic 1997 3D HSBS 1080p']), true);
  assert.equal(match.is3dRelease(['Titanic 1997 1080p']), false);
});

test('resolução: HDR não é HD, a dos colchetes vence, e o CAM não vira 720p', () => {
  assert.equal(parser.inferQualityFromTitle('Duna 2024 2160p HDR'), '2160p');
  assert.equal(parser.inferQualityFromTitle('Filme HDR WEB-DL'), '720p');
  assert.equal(parser.inferQualityFromTitle('480P MP4 LEGENDADO [Erai-raws] Show [1080p]'), '1080p');
  assert.equal(parser.inferQualityFromTitle('Filme 4K 1080p'), '1080p');
  assert.equal(parser.inferQualityFromTitle('Filme HDCAM'), 'CAM');
  assert.equal(parser.inferQualityFromTitle('Naruto (SD)'), '480p');
});

test('nome só com a resolução ganha o título, e o carimbo do site sai', () => {
  assert.equal(match.isNameless('1080p (brazilian, eng)'), true);
  assert.equal(
    parser.namedTitle({ title: '1080p (brazilian, eng)', original_title: 'Matrix (1999)' }, 'Matrix'),
    'Matrix (1999) 1080p',
  );
  assert.equal(
    match.stripSiteIntro('COMOEUBAIXO COM BLURAY MKV DUBLADO Matrix 1999 4K', ['Matrix']),
    'Matrix 1999 4K',
  );
  assert.equal(match.decodeHtmlLetters('Vers&atilde;o Estendida'), 'Versão Estendida');
});

test('áudio: grupo internacional sem marca em português não é dublado', () => {
  const page = ['Portuguese', 'English'];
  assert.deepEqual(reconcileAudioWithRelease(page, 'Filme (2024) [1080p] [YTS.MX]'), ['English']);
  assert.deepEqual(reconcileAudioWithRelease(page, 'It.Chapter.Two.2019.1080p.KORSUB.HDRip.x264.AAC2.0-STUTTERSHIT'), ['English']);
  assert.deepEqual(reconcileAudioWithRelease(page, 'Filme 2024 1080p WEB-DL DUAL-FLUX'), page);
  assert.deepEqual(reconcileAudioWithRelease(page, 'Filme 2024 1080p WEB-DL'), page);
  assert.deepEqual(reconcileAudioWithRelease(['English', 'French'], '[Erai-raws] Show - 01 [1080p][Multiple Subtitle]'), ['Japanese']);
});
