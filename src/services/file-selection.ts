/**
 * Escolha do arquivo dentro de um torrent: regra única para o provider (que
 * define o fileIdx mostrado no stream), o TorBox e o Real-Debrid (que definem
 * o arquivo que toca). Antes eram três cópias que podiam divergir: num pack
 * com DUBLADO e LEGENDADO do mesmo episódio, o stream mostrava o dublado e o
 * debrid tocava o legendado.
 */

import type { StreamContext } from '../models/source-model.js';
import { episodesInName } from '../utils/episode-chain.js';
import { isOtherSequel } from './title-match.js';

export type FileSelectionContext = StreamContext;

export interface SelectableFile {
  path: string;
  bytes: number;
}

/** Arquivo menor que isso é propaganda ou amostra, não o vídeo. */
export const MIN_VIDEO_BYTES = 5 * 1024 * 1024;

/**
 * Extensão de arquivo de vídeo, no fim do nome, para escolher arquivo dentro
 * do torrent. Num título de release vale RELEASE_FILE_EXTENSION (audio-language).
 */
const VIDEO_EXTENSIONS =
  /\.(mp4|mkv|mov|avi|ts|m4v|m2ts|wmv|flv|webm|divx|xvid|vob|iso|3gp|ogv|rmvb|mpg|mpeg)$/i;

const JUNK_EXTENSIONS =
  /\.(txt|url|nfo|jpg|jpeg|png|gif|bmp|ico|md|html?|exe|bat|lnk|srt|sub|ass|ssa|idx|sup|mka|rar|zip|7z|pdf|doc|docx|db|torrent)$/i;

const JUNK_CONTENT_REGEX =
  /\b(sample|trailer|extras?|bonus|featurette|behind.?the.?scenes|credits?|creditos|poster|rarbg|nfo|subs?|propaganda|anuncio|promo|preview|teaser|1xbet|banner|ad[s_]|screener|watermark)\b/i;

const DUBBED_REGEX = /\b(dublado|dublada|dual|ptbr|pt[\s._-]?br|nacional)\b/i;
const SUBBED_REGEX = /\b(legendado|leg)\b/i;
const EPISODIC_REGEX = /\bS\d{1,3}E\d{1,3}\b|\b\d{1,2}[x\u00d7]\d{1,3}\b/i;

export function isVideoFile(path: string): boolean {
  return VIDEO_EXTENSIONS.test(path);
}

export function isJunkFile(path: string, bytes: number): boolean {
  if (JUNK_EXTENSIONS.test(path)) return true;
  if (JUNK_CONTENT_REGEX.test(path)) return true;
  if (bytes > 0 && bytes < MIN_VIDEO_BYTES) return true;
  return false;
}

function normalizePath(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/gi, '')
    .toLowerCase();
}

function fileNameOf(path: string): string {
  return path.replace(/^.*[\\/]/, '');
}

/**
 * O ano do nome do arquivo vale mais que o da pasta: em "Halloween.1978-2022/" a pasta
 * dá o ponto do ano a todos os filmes, e tocava o maior deles.
 */
function mentionsYear(path: string, year: number): boolean {
  const own = fileNameOf(path).match(/(?<!\d)(?:19|20)\d\d(?!\d)/g);
  return own ? own.includes(String(year)) : path.includes(String(year));
}

/**
 * Todos os vídeos dizem temporada e episódio ("S02E03") e nenhum é o pedido. Um só nome
 * sem código já deixa a dúvida. absoluteEpisode é o número corrido, comum em anime:
 * "S01E26" pode ser o primeiro da temporada 2.
 */
export function filesLackEpisode(paths: string[], season: number, episode: number, absoluteEpisode?: number): boolean {
  const names = paths
    .filter((path) => isVideoFile(path) && !/\b(?:sample|trailer)\b/i.test(path))
    .map((path) => fileNameOf(path).replace(/[._]/g, ' '));
  if (names.length === 0) return false;
  for (const name of names) {
    const ownSeason = /\bS(\d{1,2})\s?E\d/i.exec(name);
    const episodes = episodesInName(name);
    if (!ownSeason || episodes.size === 0) return false;
    if (Number(ownSeason[1]) === season && episodes.has(episode)) return false;
    if (absoluteEpisode !== undefined && episodes.has(absoluteEpisode)) return false;
  }
  return true;
}

/** Pontua um arquivo contra o pedido (temporada, episódio, título, ano, idioma). */
export function scoreFile(file: SelectableFile, context: FileSelectionContext): number {
  const rawPath = file.path;
  const normalizedPath = normalizePath(rawPath);
  if (!normalizedPath) return 0;

  let score = 0;

  if (isJunkFile(rawPath, file.bytes)) score -= 50;

  if (context.year && mentionsYear(rawPath, context.year)) score += 4;

  if (context.title) {
    const normalizedTitle = normalizePath(context.title);
    if (normalizedTitle && normalizedPath.includes(normalizedTitle)) score += 6;
  }

  // Título do episódio é o sinal mais forte
  if (context.episodeTitle) {
    const normalizedEpisodeTitle = normalizePath(context.episodeTitle);
    if (normalizedEpisodeTitle && normalizedPath.includes(normalizedEpisodeTitle)) score += 14;
  }

  if (context.episode !== undefined) {
    score += scoreEpisode(rawPath, normalizedPath, context);
  }

  // Coletânea: "Matrix 2 Reloaded.mkv" não serve no pedido de "Matrix"
  if (context.type === 'movie' && context.title && isOtherSequel(fileNameOf(rawPath), [context.title])) score -= 12;

  if (context.type === 'movie' && EPISODIC_REGEX.test(rawPath)) score -= 20;

  // Conteúdo brasileiro: dublado > legendado > sem marca
  if (DUBBED_REGEX.test(rawPath)) score += 8;
  else if (SUBBED_REGEX.test(rawPath)) score += 3;

  // Desempate por tamanho (log, para não passar por cima do conteúdo)
  return score + Math.log10(file.bytes + 1);
}

/**
 * Escolhe o arquivo a tocar. Sem nenhum vídeo, devolve o maior arquivo. Entre
 * os vídeos, tira o lixo (se sobrar algum) e fica com a maior pontuação; em
 * empate, o maior arquivo.
 */
export function selectBestFile<T>(
  files: T[],
  describe: (file: T) => SelectableFile,
  context?: FileSelectionContext,
): T | undefined {
  if (files.length === 0) return undefined;
  const entries = files.map((file) => ({ file, info: describe(file) }));
  const bySizeDesc = (a: { info: SelectableFile }, b: { info: SelectableFile }) => b.info.bytes - a.info.bytes;

  const videos = entries.filter((entry) => isVideoFile(entry.info.path));
  if (videos.length === 0) {
    return [...entries].sort(bySizeDesc)[0]?.file;
  }

  const clean = videos.filter((entry) => !isJunkFile(entry.info.path, entry.info.bytes));
  const pool = clean.length > 0 ? clean : videos;
  if (!context) {
    return [...pool].sort(bySizeDesc)[0]?.file;
  }

  return narrowToEpisode(pool, context)
    .map((entry) => ({ ...entry, score: scoreFile(entry.info, context) }))
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : b.info.bytes - a.info.bytes))[0]?.file;
}

/** O que o nome do arquivo diz: os episódios e, quando está escrita, a temporada. */
interface NamedEpisodes {
  season?: number;
  episodes: Set<number>;
}

function plainText(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/** Nome do arquivo sem a pasta, a extensão e os acentos. */
function bareName(path: string): string {
  return plainText(fileNameOf(path)).replace(/\.[a-z0-9]{2,5}$/, '');
}

/** Temporada da pasta mais próxima do arquivo que cita uma só ("Season 2", "2ª Temporada", "T2", "Show.S02.1080p"). */
function folderSeason(path: string): number | undefined {
  for (const folder of plainText(path).split(/[\\/]/).slice(0, -1).reverse()) {
    const seasons = new Set(
      [...folder.matchAll(/(?<![a-z0-9])(?:season|temporada|temp|s|t)[\s._-]*(\d{1,2})(?!\d)|(?<!\d)(\d{1,2})\s*[aªº°]?\s*temporada/g)].map(
        (match) => Number(match[1] ?? match[2]),
      ),
    );
    if (seasons.size === 1) return [...seasons][0];
  }
  return undefined;
}

/** "S02E03", "2x03", "EP03", "Episódio 3", "Capítulo 003", "E003", "#03": o nome diz que o número é o episódio. */
function explicitEpisodes(path: string): NamedEpisodes | undefined {
  const name = bareName(path);
  const coded = episodesInName(name);
  if (coded.size > 0) {
    const season = /(?<![a-z0-9])s(\d{1,3})[\s._]*e[\s._]*\d/.exec(name)?.[1];
    return { season: season === undefined ? undefined : Number(season), episodes: coded };
  }
  const crossed = /(?<![a-z0-9])(\d{1,2})[x\u00d7](\d{1,3})(?!\d)/.exec(name);
  if (crossed) return { season: Number(crossed[1]), episodes: new Set([Number(crossed[2])]) };
  const marked =
    /(?<![a-z])(?:(?:episodios?|episode|eps?|capitulo|cap|folge)[\s._#-]*|e|#)(\d{1,4})(?:-e?(\d{1,4}))?(?![\dpi])/.exec(name);
  if (!marked) return undefined;
  const first = Number(marked[1]);
  const last = Number(marked[2] ?? first);
  const episodes = new Set([first]);
  if (last > first && last - first <= 10) for (let i = first + 1; i <= last; i++) episodes.add(i);
  return { episodes };
}

/** Números soltos do nome, na ordem, sem ano, resolução, codec nem canais de áudio. */
function looseNumbers(path: string): number[] {
  return [
    ...bareName(path)
      .replace(/(?<!\d)[257][. ][01](?!\d)|\bh[. ]?26[45]\b/g, ' ')
      .matchAll(/(?<![\da-z])(\d{1,4})(?:v\d)?(?![\da-z])/g),
  ]
    .map((match) => Number(match[1]))
    .filter((value) => !(value >= 1950 && value <= 2099) && ![480, 576, 720, 1080, 1440, 2160].includes(value));
}

/** Posições de número solto examinadas no nome ("24 - 05 - 2 Fast": 24, 5 e 2). */
const LOOSE_NUMBER_SLOTS = 4;

/**
 * Deixa só os arquivos que são o episódio pedido, quando os nomes permitem dizer. A
 * pontuação por pedaço de texto não basta: "e1" também está em "EP10" e em "E011", e
 * "[Grupo] Show - 05 [1080p]" não tem marca nenhuma. Sem essa certeza, devolve a lista
 * inteira e quem decide é a pontuação.
 */
function narrowToEpisode<T extends { info: SelectableFile }>(pool: T[], context: FileSelectionContext): T[] {
  const { season, episode, absoluteEpisode } = context;
  if (episode === undefined || pool.length < 2 || context.type === 'movie') return pool;

  const matching = (named: Array<{ entry: T; said: NamedEpisodes }>): T[] => {
    const inSeason = (said: NamedEpisodes, entry: T, unknown: boolean) => {
      const own = said.season ?? folderSeason(entry.info.path);
      return season === undefined || (own === undefined ? unknown : own === season);
    };
    const pick = (wanted: number, seasonKnown: boolean) =>
      named
        .filter(({ entry, said }) => said.episodes.has(wanted) && inSeason(said, entry, !seasonKnown))
        .map(({ entry }) => entry);
    const inOwnSeason = pick(episode, true);
    if (inOwnSeason.length > 0) return inOwnSeason;
    // Anime: o arquivo leva o número corrido da série, às vezes todo como temporada 1. Sem
    // temporada escrita, uma lista que chega ao número corrido é a série inteira.
    if (absoluteEpisode !== undefined) {
      const running = named.filter(({ entry, said }) => {
        const own = said.season ?? folderSeason(entry.info.path);
        return said.episodes.has(absoluteEpisode) && (own === undefined || own === 1 || own === season);
      });
      if (running.length > 0) return running.map(({ entry }) => entry);
    }
    return pick(episode, false);
  };

  const explicit: Array<{ entry: T; said: NamedEpisodes }> = [];
  const rest: T[] = [];
  for (const entry of pool) {
    const said = explicitEpisodes(entry.info.path);
    if (said) explicit.push({ entry, said });
    else rest.push(entry);
  }
  const certain = matching(explicit);
  if (certain.length > 0) return certain;
  if (rest.length < 2 || explicit.length > rest.length) return pool;

  // O nome do episódio no arquivo vale mais que um número solto
  const episodeTitle = context.episodeTitle ? normalizePath(context.episodeTitle) : '';
  const titled = episodeTitle ? rest.filter((entry) => normalizePath(fileNameOf(entry.info.path)).includes(episodeTitle)) : [];
  if (titled.length > 0 && titled.length < rest.length) return pool;

  const numbers = rest.map((entry) => ({ entry, values: looseNumbers(entry.info.path) }));
  for (let slot = 0; slot < LOOSE_NUMBER_SLOTS; slot++) {
    const filled = numbers.filter(({ values }) => values[slot] !== undefined);
    // O número do episódio muda de arquivo para arquivo; o do título ("24", "The 100") não
    const distinct = new Set(filled.map(({ entry, values }) => `${entry.info.path.replace(/[^\\/]*$/, '')}|${values[slot]}`));
    if (filled.length < rest.length * 0.8 || distinct.size < 2 || distinct.size < filled.length / 2) continue;
    const said = filled.map(({ entry, values }) => ({ entry, value: values[slot]! }));
    // "Show.205.avi": temporada e episódio juntos, quando todos os arquivos são assim
    const joined = season !== undefined && season > 0 && said.every(({ value }) => value > 100 && value % 100 > 0);
    const coded = joined
      ? matching(said.map(({ entry, value }) => ({ entry, said: { season: Math.floor(value / 100), episodes: new Set([value % 100]) } })))
      : [];
    const found = coded.length > 0 ? coded : matching(said.map(({ entry, value }) => ({ entry, said: { episodes: new Set([value]) } })));
    return found.length > 0 ? found : pool;
  }
  return pool;
}

/**
 * Pontua o episódio pelo nome do arquivo, sem a pasta. No TorBox o nome vem com
 * a pasta do torrent, e num pack "Show.S06E01-02-03/Show.S06E02.mkv" o S06E01 da
 * pasta anulava o episódio do arquivo: todos empatavam e tocava o maior. Só
 * quando o nome do arquivo não diz episódio nenhum ("Season 1/Dark.mkv") o
 * caminho inteiro conta.
 */
function scoreEpisode(rawPath: string, normalizedPath: string, context: FileSelectionContext): number {
  const fileName = fileNameOf(rawPath);
  if (fileName && fileName !== rawPath) {
    const own = scoreEpisodeMatch(fileName, normalizePath(fileName), context);
    if (own !== 0 || episodesInName(fileName).size > 0) return own;
  }
  return scoreEpisodeMatch(rawPath, normalizedPath, context);
}

/**
 * Pontua o episódio em todos os formatos de nome conhecidos. Recebe o caminho
 * cru (para ×, acentos) e o normalizado (para os tokens alfanuméricos).
 */
function scoreEpisodeMatch(rawPath: string, normalizedPath: string, context: FileSelectionContext): number {
  const episode = context.episode;
  if (episode === undefined) return 0;

  const ep = String(episode);
  const ep2 = ep.padStart(2, '0');
  const season = context.season;

  let matchScore = 0;

  // ────────────────────────────────────────────────────────────────────
  // 1) Normalized-path token matching
  // ────────────────────────────────────────────────────────────────────
  const normalizedTokens: string[] = [
    `e${ep}`, `e${ep2}`,
    `ep${ep}`, `ep${ep2}`,
    `episode${ep}`, `episode${ep2}`,
    `episodio${ep}`, `episodio${ep2}`,
    `capitulo${ep}`, `capitulo${ep2}`,
    `folge${ep}`, `folge${ep2}`,
    `part${ep}`, `part${ep2}`,
    `parte${ep}`, `parte${ep2}`,
    `cap${ep}`, `cap${ep2}`,
  ];

  if (season !== undefined) {
    const s = String(season);
    const s2 = s.padStart(2, '0');
    normalizedTokens.push(
      `s${s}e${ep}`, `s${s}e${ep2}`,
      `s${s2}e${ep}`, `s${s2}e${ep2}`,
      `season${s}episode${ep}`, `season${s2}episode${ep2}`,
      `temporada${s}episodio${ep}`, `temporada${s2}episodio${ep2}`,
      `${s}x${ep}`, `${s}x${ep2}`,
      `${s2}x${ep}`, `${s2}x${ep2}`,
      // Concatenated: normalize() strips × so 3×02 → "302"
      `${s}${ep2}`, `${s2}${ep2}`,
    );
  }

  const processedTokens = normalizedTokens.map((t) => normalizePath(t)).filter(Boolean);
  for (const token of processedTokens) {
    if (normalizedPath.includes(token)) {
      matchScore += token.length >= 5 ? 12 : token.length >= 3 ? 8 : 5;
    }
  }

  // ────────────────────────────────────────────────────────────────────
  // 2) Raw-path matching (for × and special chars)
  // ────────────────────────────────────────────────────────────────────
  const rawLower = rawPath.toLowerCase();

  // 2a) N×NN pattern (× = U+00D7)
  if (season !== undefined) {
    const s = String(season);
    const s2 = s.padStart(2, '0');
    const crossPatterns = [
      `${s}\u00d7${ep}`, `${s}\u00d7${ep2}`,
      `${s2}\u00d7${ep}`, `${s2}\u00d7${ep2}`,
    ];
    for (const cp of crossPatterns) {
      if (rawLower.includes(cp)) {
        matchScore += 14;
      }
    }
  }

  // 2b) Bare number at start of filename
  const bareEpRegex = new RegExp(`(?:^|[/\\\\])0*${episode}\\s*[-._\\s]+[a-z]`, 'i');
  if (bareEpRegex.test(rawPath)) {
    matchScore += 12;
  }

  // 2c) Bare number + extension: "02.mp4"
  const bareExtRegex = new RegExp(`(?:^|[/\\\\])0*${episode}\\.(mkv|mp4|avi|m4v|ts)$`, 'i');
  if (bareExtRegex.test(rawPath)) {
    matchScore += 10;
  }

  // 2d) Portuguese ordinal: "Episódio 2", "Capítulo 02"
  const ptRegex = new RegExp(`(?:epis[oó]dio|cap[ií]tulo|cap\\.?)\\s*0*${episode}\\b`, 'i');
  if (ptRegex.test(rawPath)) {
    matchScore += 12;
  }

  // 2e) Hash notation: #02
  if (rawLower.includes(`#${ep2}`) || rawLower.includes(`#${ep}`)) {
    matchScore += 8;
  }

  // ────────────────────────────────────────────────────────────────────
  // 3) Wrong-episode penalty: o nome cita episódios e nenhum é o pedido
  // ────────────────────────────────────────────────────────────────────
  if (season !== undefined && matchScore > 0) {
    const named = episodesInName(rawPath);
    for (const m of rawLower.matchAll(/\d{1,2}[x\u00d7](\d{1,3})/gi)) named.add(Number(m[1]));
    if (named.size > 0 && !named.has(episode)) {
      matchScore -= 20;
    }
  }

  // ────────────────────────────────────────────────────────────────────
  // 4) Episode list bonus
  // ────────────────────────────────────────────────────────────────────
  if (context.episodeList && context.episodeList.includes(episode)) {
    matchScore += 2;
  }

  return matchScore;
}
