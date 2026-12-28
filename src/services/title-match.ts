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
  /^(?:(?:19|20)\d\d|\d{3,4}[pi]|4k|uhd|hd|fhd|fullhd|full|sd|dublad[oa]|legendad[oa]|dual|multi|nacional|audio|web|webdl|webrip|bluray|blu|bdrip|brrip|bdremux|remux|dvdrip|dvd|dvdscr|hdrip|hdtv|hdcam|camrip|cam|ts|hdts|telesync|xvid|divx|x26[45]|h26[45]|hevc|avc|ac3|aac|dts|mkv|mp4|avi|torrent|download|pt|br|ptbr|brazilian|eng|by|3d|hsbs|rmvb|wmv|m4v|flv|mpg|hdr|hdr10|dv|sdr|imax)$/;
/** Em série, a temporada e o episódio também fecham o título. */
const SEASON_WORD_REGEX = /^(?:s\d{1,2}(?:e\d{1,3})*|e\d{1,3}|\d{1,2}[ao]|temporadas?|season|seasons|\d{1,2}x\d{1,3})$/;
/** Palavras que descrevem a versão e não trocam o filme. */
const EDITION_WORDS = new Set([
  'versao', 'estendida', 'estendido', 'extendida', 'extendido', 'extended', 'remasterizado', 'remasterizada', 'remastered',
  'masterizado', 'imax', 'open', 'matte', 'edicao', 'edition', 'especial', 'special', 'definitiva', 'diretor', 'director',
  'directors', 'cut', 'corte', 'complete', 'completa', 'serie', 'series', 'final', 'unrated', 'theatrical', 'cinema', 'filme', 'movie', 'original', 'classico', 'completo',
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
    const end = rest.findIndex((word) => TECH_WORD_REGEX.test(word) || SEASON_WORD_REGEX.test(word));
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

/** Palavra que, logo depois do título, emenda outro título: "Pânico na Floresta", "Bacurau no Mapa", "Alien vs Predador". */
const LINK_WORDS = new Set([
  'na', 'no', 'nas', 'nos', 'em', 'do', 'da', 'de', 'dos', 'das', 'e', 'of', 'in', 'on', 'and', 'vs', 'x', 'contra',
]);

/** Palavras do nome que dizem que obra é: sem as técnicas, as de edição, os artigos e os números. */
function titleWords(name: string): string[] {
  return words(name).filter(
    (word) => word.length > 1 && !TECH_WORD_REGEX.test(word) && !STOP_WORDS.has(word) && !EDITION_WORDS.has(word) && !/^\d+$/.test(word),
  );
}

/**
 * Sem IMDb que confirme, o título pedido é só um pedaço do nome de outra obra?
 * "Pânico na Neve", "Bacurau no Mapa" (emendado depois) e "Paul - O Alien Fugitivo"
 * (outro nome antes, no torrent e na página).
 */
export function isPartOfOtherTitle(name: string, page: string | undefined, targetTitles: string[]): boolean {
  if (isMovieCollection(name)) return false;
  const nameWords = words(name);
  const known = new Set(targetTitles.flatMap(words));
  let other = false;
  let first = Infinity;
  for (const title of targetTitles) {
    const target = words(title);
    const start = indexOfWords(nameWords, target);
    if (start < 0) continue;
    first = Math.min(first, start);
    const rest = nameWords.slice(start + target.length);
    const extra = LINK_WORDS.has(rest[0] ?? '') ? rest.slice(1).find((word) => !STOP_WORDS.has(word)) : undefined;
    const continues =
      extra !== undefined && !known.has(extra) && !TECH_WORD_REGEX.test(extra) && !EDITION_WORDS.has(extra) && !/^\d+$/.test(extra);
    if (!continues) {
      other = false;
      break;
    }
    other = true;
  }
  if (other) return true;
  if (first === Infinity || first === 0 || !page) return false;
  const lead = titleWords(name)[0];
  return lead !== undefined && !known.has(lead) && titleWords(page)[0] === lead;
}

/**
 * O torrent tem o IMDb pedido, mas nem o nome dele nem o da página têm uma palavra do
 * título: o site errou o IMDb ("Titanic" e "Bob's Burgers" com o de outra série). Só
 * vale quando se conhece o título em português.
 */
export function sharesNoTitleWord(names: string[], page: string | undefined, targetTitles: string[]): boolean {
  if (!page || names.length === 0) return false;
  const known = [...new Set(targetTitles.flatMap(words))].filter((word) => word.length > 1 && !STOP_WORDS.has(word));
  if (known.length === 0) return false;
  return [...names, page].every((name) => {
    if (titleWords(name).length === 0) return false;
    const nameWords = words(name);
    const compact = nameWords.join('');
    return !known.some((word) => (word.length >= 4 ? compact.includes(word) : nameWords.includes(word)));
  });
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
  /\s[-–]\s(\d{1,4})(?:v\d)?\s*(?:(?:final|end|fim)\s*)?(?=$|[[(]|-\s|\s[-–]\s|\.(?:mkv|mp4|avi)\b)|_(\d{1,4})(?:v\d)?(?=_|\.(?:mkv|mp4|avi)\b)/;

/** Nome sem separadores, com o episódio grudado na resolução: "BleachSennenKessenHen-KashinTan-081080pDSNP". */
const GLUED_EPISODE_REGEX = /[-_](\d{2,3})(?=(?:2160|1080|720|480)p)/;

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
  const single = BARE_NUMBER_REGEX.exec(text) ?? GLUED_EPISODE_REGEX.exec(text);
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

/** Palavras que não dizem que obra é: "Seriado", "EPISODIOS-01-E-02". */
const GENERIC_WORDS = new Set([
  'seriado', 'serie', 'series', 'temporada', 'temporadas', 'completo', 'completa', 'episodio', 'episodios', 'especial', 'filme', 'e', 'a', 'ao',
]);

/** Nome sem separador nenhum, com o ano grudado na resolução: "ToyStory520261080pAMZNWEB-DL". */
const GLUED_NAME_REGEX = /[a-z]\d{0,2}(?:19|20)\d{2}(?:2160|1080|720|480)p/i;

export function isGluedName(name: string): boolean {
  return GLUED_NAME_REGEX.test(name);
}

/**
 * O nome só fala do arquivo ("1080p (brazilian, eng)", "Seriado") ou não dá para ler
 * ("ToyStory520261080pAMZN"). Título feito de número ("300 (1080p)") é nome.
 */
export function isNameless(name: string, targetTitles: string[] = []): boolean {
  if (isGluedName(name)) return true;
  if (targetTitles.some((title) => indexOfWords(words(name), words(title)) >= 0)) return false;
  return words(name).every((word) => TECH_WORD_REGEX.test(word) || GENERIC_WORDS.has(word) || /^\d+$/.test(word));
}

/**
 * O nome começa com sobras da página ("480P MKV LEGENDADO Jujutsu Kaisen S02E05") ou é o da
 * página emendado no do release ("Arcane 2ª Temporada AO 03 1080P MKV Arcane S02E01")?
 */
export function hasPageLeftovers(name: string, targetTitles: string[]): boolean {
  const all = words(name);
  const twice = targetTitles.some((title) => {
    const base = splitSequel(words(title)).base;
    const first = indexOfWords(all, base);
    return first >= 0 && indexOfWords(all.slice(first + base.length), base) >= 0;
  });
  if (twice) return true;
  const starts = targetTitles.map((title) => indexOfWords(all, splitSequel(words(title)).base)).filter((index) => index >= 0);
  if (starts.length === 0) return false;
  const lead = all.slice(0, Math.min(...starts));
  return lead.some((word) => TECH_WORD_REGEX.test(word)) && isNameless(lead.join(' '));
}

const RESOLUTION_REGEX = /(?:2160|1440|1080|720|576|480)p/i;
const SITE_INTRO_REGEX = /^[^a-z0-9]*(?:www[ .])?[a-z0-9-]{3,}[ .](?:com|net|org|info|tv|me|cc|to|xyz|site|online|top|club)(?:[ .]br)?(?![a-z0-9])/i;

/**
 * Tira o carimbo do site, ou a ficha técnica da página, do começo do nome ("COMOEUBAIXO COM BLURAY MKV DUBLADO
 * Matrix 1999"), quando o título pedido vem depois dele.
 */
export function stripSiteIntro(name: string, targetTitles: string[]): string {
  const site = SITE_INTRO_REGEX.test(name);
  const found = [...name.matchAll(/[\p{L}\p{N}\p{M}]+/gu)].map((match) => ({ word: plain(match[0]), index: match.index }));
  const all = found.map((entry) => entry.word);
  const starts = targetTitles
    .map((title) => indexOfWords(all, plain(title).replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean)))
    .filter((index) => index > 0);
  if (starts.length === 0) return name;
  const start = Math.min(...starts);
  const rest = name.slice(found[start]!.index);
  // "BLURAY 2160P VERSAO ESTENDIDA MKV LEGENDADO The Lord of the Rings ... 2160p": a ficha da
  // página na frente do nome. Só sai quando a resolução dela está também no resto.
  const isSheet =
    start >= 3 &&
    all.slice(0, start).every((word) => TECH_WORD_REGEX.test(word) || EDITION_WORDS.has(word) || GENERIC_WORDS.has(word) || /^\d+$/.test(word) || word.length === 1) &&
    RESOLUTION_REGEX.test(rest);
  return site || isSheet ? rest : name;
}

const HTML_ACCENTS: Record<string, string> = {
  acute: '\u0301', grave: '\u0300', tilde: '\u0303', circ: '\u0302', uml: '\u0308', cedil: '\u0327',
};

/** "AnÃ©is" → "Anéis": UTF-8 lido como Latin-1 no site. Só troca se o resultado for UTF-8 válido. */
function fixMojibake(value: string): string {
  if (!/Ã[\u0080-\u00bf]/.test(value) || [...value].some((char) => char.charCodeAt(0) > 0xff)) return value;
  const fixed = Buffer.from(value, 'latin1').toString('utf8');
  return fixed.includes('\ufffd') ? value : fixed;
}

/** "Vers&atilde;o" → "Versão": alguns sites põem entidades HTML no nome do release. */
export function decodeHtmlLetters(value: string): string {
  if (!value.includes('&')) return fixMojibake(value);
  return fixMojibake(value
    .replace(/&([a-z])(acute|grave|tilde|circ|uml|cedil);/gi, (_match, letter: string, accent: string) =>
      (letter + HTML_ACCENTS[accent.toLowerCase()]!).normalize('NFC'),
    )
    .replace(/&ordf;/g, 'ª')
    .replace(/&ordm;/g, 'º')
    .replace(/&(?:ndash|mdash);/g, '-')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&copy;/g, '©')
    .replace(/&amp;/g, '&'));
}
