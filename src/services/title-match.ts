/**
 * Conferências do nome do release que o título e o IMDb não pegam: a continuação
 * ("Matrix 3 Revolutions" no pedido de "Matrix"), o filme de nome parecido e o
 * número de episódio solto dos animes ("One Piece - 809 [720p]").
 *
 * As regex são fixas: nada do pedido vira padrão, só comparação de palavras.
 */

const SEQUEL_WORDS: Record<string, number> = {
  '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9,
  i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8,
  um: 1, dois: 2, tres: 3, quatro: 4, cinco: 5,
  one: 1, two: 2, three: 3, four: 4, five: 5,
};
const PART_WORDS = new Set(['parte', 'part', 'volume', 'vol', 'capitulo', 'chapter', 'episodio', 'episode']);
/** Vários filmes no mesmo torrent: o arquivo certo é escolhido no play. */
const COLLECTION_REGEX =
  /\b(?:trilogia|trilogy|colecao|collection|quadrilogia|tetralogia|pentalogia|hexalogia|duologia|antologia|anthology|filmografia|saga|box|pack|todos os filmes)\b|\b(?:19|20)\d\d\s*(?:-|a|ao|ate|e|,)\s*(?:19|20)\d\d\b|(?<![\d.])[1-9]\s*(?:-|a|ao|ate|e|,|&)\s*[2-9](?![\d.])/;
/** "5.1" e "5 1" são áudio, não a continuação número 5. */
const AUDIO_CHANNELS_REGEX = /(?<!\d)[257][. ][01](?!\d)/g;
/** Daqui em diante o nome fala do arquivo, não do filme. */
const TECH_WORD_REGEX =
  /^(?:(?:19|20)\d\d|\d{3,4}[pi]|4k|uhd|hd|fhd|fullhd|full|sd|dublad[oa]|legendad[oa]|dual|multi|nacional|audio|web|webdl|webrip|bluray|blu|bdrip|brrip|bdremux|remux|dvdrip|dvd|dvdscr|hdrip|hdtv|hdcam|camrip|cam|ts|hdts|telesync|xvid|divx|x26[45]|h26[45]|hevc|avc|ac3|aac|dts|mkv|mp4|avi|torrent|download|pt|br|ptbr|brazilian|eng|by|3d|hsbs)$/;
/** Palavras que descrevem a versão e não trocam o filme. */
const EDITION_WORDS = new Set([
  'versao', 'estendida', 'estendido', 'extendida', 'extendido', 'extended', 'remasterizado', 'remasterizada', 'remastered',
  'masterizado', 'imax', 'open', 'matte', 'edicao', 'edition', 'especial', 'special', 'definitiva', 'diretor', 'director',
  'directors', 'cut', 'corte', 'final', 'unrated', 'theatrical', 'cinema', 'filme', 'movie', 'original', 'classico', 'completo',
  'animacao', 'live', 'action', 'anos', 'aniversario', 'anniversary', 'ultimate', 'collector', 'criterion', 'proper', 'repack',
]);
const STOP_WORDS = new Set([
  'o', 'a', 'os', 'as', 'um', 'uma', 'de', 'da', 'do', 'das', 'dos', 'e', 'em', 'no', 'na', 'para', 'com', 'the', 'an', 'of', 'and',
  'in', 'to', 'www', 'com', 'br', 'net', 'org',
]);

function plain(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function words(value: string): string[] {
  return plain(value).replace(AUDIO_CHANNELS_REGEX, ' ').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
}

/** Onde `part` começa dentro de `all`, palavra por palavra; -1 se não estiver. */
function indexOfWords(all: string[], part: string[]): number {
  if (part.length === 0) return -1;
  for (let i = 0; i + part.length <= all.length; i++) {
    if (part.every((word, j) => all[i + j] === word)) return i;
  }
  return -1;
}

/** Título sem o número da continuação, e o número (1 quando não há). */
function splitSequel(title: string[]): { base: string[]; number: number } {
  const last = title[title.length - 1];
  const number = last !== undefined ? SEQUEL_WORDS[last] : undefined;
  if (number === undefined || title.length < 2) return { base: title, number: 1 };
  const base = title.slice(0, -1);
  if (base.length > 1 && PART_WORDS.has(base[base.length - 1]!)) base.pop();
  return { base, number };
}

/** O nome traz o título, sem o número da continuação (coletânea não o repete)? */
export function mentionsTitle(name: string, title: string): boolean {
  return indexOfWords(words(name), splitSequel(words(title)).base) >= 0;
}

export function isMovieCollection(name: string): boolean {
  return COLLECTION_REGEX.test(plain(name).replace(AUDIO_CHANNELS_REGEX, ' ').replace(/[._]/g, ' '));
}

/**
 * O nome diz que é outro filme da mesma série? Compara o número logo depois do
 * título ("O Poderoso Chefão Parte III") com o do filme pedido. Coletânea ou nome
 * sem número não decide nada: devolve falso.
 */
export function isOtherSequel(name: string, targetTitles: string[]): boolean {
  if (isMovieCollection(name)) return false;
  const nameWords = words(name);
  let other = false;
  for (const title of targetTitles) {
    const { base, number } = splitSequel(words(title));
    const start = indexOfWords(nameWords, base);
    if (start < 0) continue;
    let next = start + base.length;
    if (PART_WORDS.has(nameWords[next] ?? '')) next++;
    const found = SEQUEL_WORDS[nameWords[next] ?? ''];
    if (found === undefined) continue;
    if (found === number) return false;
    other = true;
  }
  return other;
}

/**
 * Sem IMDb nem ano que confirme, o nome continua com outro título depois do pedido?
 * "Batman - O Cavaleiro das Trevas Ressurge" casa com "Batman", mas é outro filme.
 */
export function hasOtherSubtitle(name: string, targetTitles: string[]): boolean {
  const nameWords = words(name);
  const known = new Set(targetTitles.flatMap(words));
  let other = false;
  for (const title of targetTitles) {
    const target = words(title);
    const start = indexOfWords(nameWords, target);
    if (start < 0) continue;
    const rest = nameWords.slice(start + target.length);
    const end = rest.findIndex((word) => TECH_WORD_REGEX.test(word));
    // Sem marca técnica depois, não dá para saber onde o título acaba
    if (end < 0) continue;
    const extra = rest
      .slice(0, end)
      .filter((word) => !known.has(word) && !STOP_WORDS.has(word) && !EDITION_WORDS.has(word) && !/^\d+$/.test(word));
    if (extra.length < 2) return false;
    other = true;
  }
  return other;
}

/** Número de episódio solto do nome de um anime, ou a faixa dele. */
export interface BareEpisodes {
  start: number;
  end: number;
}

const RESOLUTIONS = new Set([240, 360, 480, 540, 576, 720, 1080, 1440, 2160, 4320]);
const SEASON_WITH_NUMBER_REGEX = /\b(?:s\d{1,2}|(?:temporadas?|seasons?|temp)\.?\s*\d|\d{1,2}\s*[ªºao]?\s*temporada)/;
const BARE_RANGE_REGEX = /(?:^|[\s[(_-])(\d{1,4})\s*(?:~|a|ao|ate|-)\s*(\d{1,4})\s*(?=[\])[(]|$)/;
const BARE_NUMBER_REGEX =
  /\s[-–]\s(\d{1,4})(?:v\d)?\s*(?=$|[[(]|-\s|\s[-–]\s|\.(?:mkv|mp4|avi)\b)|_(\d{1,4})(?:v\d)?(?=_|\.(?:mkv|mp4|avi)\b)/;

/**
 * "One Piece - 809 [720p]", "OpEx_590_HD.mkv" e "The Final Season - 01 ~ 16 [1080p]".
 * Anos e números colados a letras (1080p, x264) não contam.
 */
export function bareEpisodes(name: string): BareEpisodes | undefined {
  const text = plain(name).replace(/\s+/g, ' ');
  const isEpisode = (value: number) => value > 0 && !(value >= 1950 && value <= 2099) && !RESOLUTIONS.has(value);
  // "Temporadas 1 a 5" e "S01-05" são faixas de temporada
  const range = SEASON_WITH_NUMBER_REGEX.test(text) ? null : BARE_RANGE_REGEX.exec(text);
  if (range) {
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (end > start && isEpisode(start) && isEpisode(end)) return { start, end };
  }
  const single = BARE_NUMBER_REGEX.exec(text);
  const value = single ? Number(single[1] ?? single[2]) : 0;
  return isEpisode(value) ? { start: value, end: value } : undefined;
}

// "CAM" solto só em maiúsculas: em minúsculas pode ser palavra do título.
const CAM_REGEX = /\b(?:hd|new|hq)?[\s._-]?(?:camrip|hdcam|cam[\s._-]?rip)\b|\b(?:hd[\s._-]?ts|hd[\s._-]?tc|telesync|telecine|tsrip|ts[\s._-]?rip)\b/i;
const CAM_UPPER_REGEX = /(?:^|[\s._\-[(])(?:CAM|TS)(?=$|[\s._\-\])])/;
/** ".ts" no fim é a extensão do arquivo. */
const TS_EXTENSION_REGEX = /\.ts$/i;
const THREE_D_REGEX = /(?:^|[\s._\-[(])(?:3D|H-?SBS|H-?OU|Half[\s._-]?(?:SBS|OU))(?=$|[\s._\-\])])/i;

/** Gravação de cinema: a resolução do nome não diz nada da imagem. */
export function isCamRelease(names: Array<string | undefined>, targetTitles: string[] = []): boolean {
  const titled = targetTitles.some((title) => words(title).some((word) => word === 'cam' || word === 'ts'));
  return names.some((name) => name !== undefined && (CAM_REGEX.test(name) || (!titled && CAM_UPPER_REGEX.test(name.replace(TS_EXTENSION_REGEX, '')))));
}

export function is3dRelease(names: Array<string | undefined>, targetTitles: string[] = []): boolean {
  if (targetTitles.some((title) => words(title).includes('3d'))) return false;
  return names.some((name) => name !== undefined && THREE_D_REGEX.test(name));
}

/** O nome só fala do arquivo ("1080p (brazilian, eng)"), sem dizer o título. */
export function isNameless(name: string): boolean {
  return words(name).every((word) => TECH_WORD_REGEX.test(word) || /^\d+$/.test(word));
}

const SITE_INTRO_REGEX = /^[^a-z0-9]*(?:www[ .])?[a-z0-9-]{3,}[ .](?:com|net|org|info|tv|me|cc|to|xyz|site|online|top|club)(?:[ .]br)?(?![a-z0-9])/i;

/**
 * Tira o carimbo do site do começo do nome ("COMOEUBAIXO COM BLURAY MKV DUBLADO
 * Matrix 1999"), quando o título pedido vem depois dele.
 */
export function stripSiteIntro(name: string, targetTitles: string[]): string {
  if (!SITE_INTRO_REGEX.test(name)) return name;
  const found = [...name.matchAll(/[\p{L}\p{N}\p{M}]+/gu)].map((match) => ({ word: plain(match[0]), index: match.index }));
  const all = found.map((entry) => entry.word);
  const starts = targetTitles
    .map((title) => indexOfWords(all, plain(title).replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean)))
    .filter((index) => index > 0);
  if (starts.length === 0) return name;
  return name.slice(found[Math.min(...starts)]!.index);
}

const HTML_ACCENTS: Record<string, string> = {
  acute: '\u0301', grave: '\u0300', tilde: '\u0303', circ: '\u0302', uml: '\u0308', cedil: '\u0327',
};

/** "Vers&atilde;o" → "Versão": alguns sites põem entidades HTML no dn do magnet. */
export function decodeHtmlLetters(value: string): string {
  if (!value.includes('&')) return value;
  return value
    .replace(/&([a-z])(acute|grave|tilde|circ|uml|cedil);/gi, (_match, letter: string, accent: string) =>
      (letter + HTML_ACCENTS[accent.toLowerCase()]!).normalize('NFC'),
    )
    .replace(/&ordf;/g, 'ª')
    .replace(/&ordm;/g, 'º')
    .replace(/&(?:ndash|mdash);/g, '-')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, '&');
}
