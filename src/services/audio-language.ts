/**
 * Idioma de áudio de releases BR.
 *
 * A fonte confiável é o audio[] estruturado do torrent-indexer. Texto livre só
 * entra como fallback e só com marcadores fortes: nomes em inglês, códigos de
 * 3 letras e as marcas BR (PT-BR, DUBLADO, NACIONAL). Códigos de 2 letras e
 * adjetivos em português ficam de fora porque aparecem em títulos: "Tropa de
 * Elite" virava alemão, "Já Era" japonês, "Casamento Grego" grego.
 */

function normalizeLanguageText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function tokenize(value: string): string {
  return normalizeLanguageText(value).replace(/[^a-z0-9]+/g, ' ').trim();
}

// Valor exato de um campo estruturado (já tokenizado) → nome canônico.
// Cobre os nomes que o torrent-indexer emite em schema/audio.go.
const AUDIO_VALUE_NAMES: Record<string, string> = {
  portugues: 'Portuguese',
  portuguese: 'Portuguese',
  'pt br': 'Portuguese',
  ptbr: 'Portuguese',
  brazilian: 'Portuguese',
  'brazilian portuguese': 'Portuguese',
  dublado: 'Portuguese',
  dublada: 'Portuguese',
  dub: 'Portuguese',
  nacional: 'Portuguese',
  'audio nacional': 'Portuguese',
  ingles: 'English',
  english: 'English',
  eng: 'English',
  espanhol: 'Spanish',
  espanol: 'Spanish',
  spanish: 'Spanish',
  castellano: 'Spanish',
  latino: 'Spanish',
  spa: 'Spanish',
  frances: 'French',
  french: 'French',
  fre: 'French',
  alemao: 'German',
  german: 'German',
  ger: 'German',
  italiano: 'Italian',
  italian: 'Italian',
  ita: 'Italian',
  japones: 'Japanese',
  japanese: 'Japanese',
  jpn: 'Japanese',
  coreano: 'Korean',
  korean: 'Korean',
  kor: 'Korean',
  mandarim: 'Chinese',
  mandarin: 'Chinese',
  chines: 'Chinese',
  chinese: 'Chinese',
  cantones: 'Cantonese',
  cantonese: 'Cantonese',
  russo: 'Russian',
  russian: 'Russian',
  rus: 'Russian',
  sueco: 'Swedish',
  swedish: 'Swedish',
  servio: 'Serbian',
  serbian: 'Serbian',
  ucraniano: 'Ukrainian',
  ukrainian: 'Ukrainian',
  polaco: 'Polish',
  polones: 'Polish',
  polish: 'Polish',
  tailandes: 'Thai',
  thai: 'Thai',
  turco: 'Turkish',
  turkish: 'Turkish',
  hindi: 'Hindi',
  hungaro: 'Hungarian',
  hungarian: 'Hungarian',
  persa: 'Persian',
  farsi: 'Persian',
  iraniano: 'Persian',
  persian: 'Persian',
  malaio: 'Malay',
  malay: 'Malay',
  holandes: 'Dutch',
  dutch: 'Dutch',
  finlandes: 'Finnish',
  finnish: 'Finnish',
  dinamarques: 'Danish',
  danish: 'Danish',
  noruegues: 'Norwegian',
  norwegian: 'Norwegian',
  islandes: 'Icelandic',
  icelandic: 'Icelandic',
  grego: 'Greek',
  greek: 'Greek',
  arabe: 'Arabic',
  arabic: 'Arabic',
  hebraico: 'Hebrew',
  hebrew: 'Hebrew',
  vietnamita: 'Vietnamese',
  vietnamese: 'Vietnamese',
  indonesio: 'Indonesian',
  indonesian: 'Indonesian',
  filipino: 'Filipino',
  bengali: 'Bengali',
  tamil: 'Tamil',
  telugu: 'Telugu',
  gujarati: 'Gujarati',
  marathi: 'Marathi',
};

// Marcadores aceitos em texto livre (nome de release já tokenizado).
const RELEASE_MARKERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(pt ?br|brazilian|portuguese|portugues|dublado|dublada|nacional)\b/, 'Portuguese'],
  [/\b(english|eng)\b/, 'English'],
  [/\b(spanish|castellano|latino|spa)\b/, 'Spanish'],
  [/\b(french|fre)\b/, 'French'],
  [/\b(italian|ita)\b/, 'Italian'],
  [/\b(german|ger)\b/, 'German'],
  [/\b(japanese|jpn)\b/, 'Japanese'],
  [/\b(korean|kor)\b/, 'Korean'],
  [/\b(chinese|mandarin)\b/, 'Chinese'],
  [/\b(russian|rus)\b/, 'Russian'],
  [/\bhindi\b/, 'Hindi'],
];

const DUAL_AUDIO_MARKER = /\b(dual|multi) ?audio\b/;

/** Idiomas de um nome de release usando só marcadores fortes. */
export function detectReleaseLanguages(releaseName: string): string[] {
  const text = tokenize(releaseName);
  if (!text) {
    return [];
  }

  const found = new Set<string>();
  for (const [pattern, language] of RELEASE_MARKERS) {
    if (pattern.test(text)) {
      found.add(language);
    }
  }

  // Em indexadores BR, "Dual Áudio" é quase sempre PT + EN.
  if (DUAL_AUDIO_MARKER.test(text)) {
    found.add('Portuguese');
    found.add('English');
  }

  return Array.from(found);
}

/** Primeiro país do Cinemeta → idioma original. Os países de vários idiomas ficam de fora. */
const COUNTRY_LANGUAGES: Record<string, string> = {
  'united states': 'English',
  usa: 'English',
  'united kingdom': 'English',
  uk: 'English',
  australia: 'English',
  'new zealand': 'English',
  ireland: 'English',
  brazil: 'Portuguese',
  portugal: 'Portuguese',
  japan: 'Japanese',
  'south korea': 'Korean',
  france: 'French',
  spain: 'Spanish',
  mexico: 'Spanish',
  argentina: 'Spanish',
  colombia: 'Spanish',
  chile: 'Spanish',
  italy: 'Italian',
  germany: 'German',
  'west germany': 'German',
  russia: 'Russian',
  'soviet union': 'Russian',
  denmark: 'Danish',
  sweden: 'Swedish',
  norway: 'Norwegian',
  poland: 'Polish',
  turkey: 'Turkish',
  thailand: 'Thai',
  china: 'Chinese',
};

/** Idioma original do título pelo campo country do Cinemeta ("Brazil, France"). */
export function originalLanguageOf(country: unknown): string | undefined {
  if (typeof country !== 'string') return undefined;
  return COUNTRY_LANGUAGES[(country.split(',')[0] ?? '').trim().toLowerCase()];
}

// Marcas de áudio em português e de legenda, para conferir o audio[] contra o nome do release.
const PT_AUDIO_MARKER = /\b(pt ?br|brazilian|portuguese|portugues|dublado|dublada|dub|nacional|(dual|multi)( ?audio)?)\b/;
const DUAL_MARKER = /\b(dual|multi)( ?audio)?\b/;
/** Só dublado: sem o DUAL que diz que o áudio original vem junto. */
const DUBBED_ONLY_MARKER = /\b(dublado|dublada)\b/;
/** "Multi Sub" são várias legendas, não vários áudios. */
const MULTI_SUBS = /\bmulti ?(?:sub|subs|subtitles?|legendas?)\b/g;
const SUBTITLE_MARKER = /\b(legendado|legendada|leg|subbed)\b/;
const NATIONAL_MARKER = /\bnacional\b/;
/**
 * Grupos internacionais que publicam o áudio original. Num release deles sem marca de
 * áudio em português, o "Português" do audio[] é da página (o DUAL do mesmo post).
 */
const INTERNATIONAL_GROUP = /[-[](yts|yify|rarbg|tgx|galaxyrg|eztv|ethel|flux|ntb|psa|evo|sparks|aoc|cmrg|ion10|ggez|nogrp|megusta|qxr|tigole|ghd|successfulcrab|rartv|kogi|stuttershit|cm)\b|\bkorsub\b/i;
/** Fansubs e batches de anime: a lista de códigos entre colchetes é de legendas, o áudio é japonês. */
const SUBTITLE_LIST_MARKER = /\b(erai raws|subsplease|horriblesubs|multiple subtitles?)\b/;
const DUBBED_MARKER = /\b(dublado|dublada|dub|multi dub|dual|multi ?audio)\b/;
// Códigos que o torrent-indexer anexa ao título (AppendAudioTags, schema/audio.go): "Nome (brazilian, eng)".
const AUDIO_SUFFIX_CODES = new Set([
  'brazilian', 'eng', 'spa', 'fra', 'deu', 'ita', 'jpn', 'kor', 'chi', 'yue', 'rus', 'swe', 'srb', 'ukr',
  'pol', 'tha', 'tur', 'hin', 'hun', 'fas', 'msa', 'nld', 'fin', 'dan', 'nor', 'isl', 'ell', 'ara', 'heb',
  'vie', 'ind', 'fil', 'ben', 'tam', 'tel', 'guj', 'mar',
]);

/** Tira o sufixo de áudio "(brazilian, eng)" do fim de um título do torrent-indexer, mesmo repetido. */
export function stripAudioSuffix(title: string): string {
  // Sem regex: /\s*\(...\)\s*$/ era quadrática numa sequência longa de espaços (auditoria 18/11).
  let stripped = title;
  for (;;) {
    const trimmed = stripped.trimEnd();
    if (!trimmed.endsWith(')')) return stripped;
    const open = trimmed.lastIndexOf('(');
    if (open < 0) return stripped;
    const inner = trimmed.slice(open + 1, -1);
    const codes = inner.split(',').map((code) => code.trim()).filter(Boolean);
    if (codes.length === 0 || !codes.every((code) => AUDIO_SUFFIX_CODES.has(code))) return stripped;
    stripped = trimmed.slice(0, open).trimEnd();
  }
}

/**
 * Confere idiomas vindos do audio[] com o nome do release. O audio[] das fontes
 * às vezes repete o idioma da página inteira: um release "LEGENDADO" ou "ENG"
 * aparecia como Português. Sem marca de áudio PT no nome, legenda ou outro
 * idioma nomeado tiram Português; NACIONAL fica só com Português.
 */
export function reconcileAudioWithRelease(languages: string[], releaseName: string, originalLanguage?: string): string[] {
  const text = tokenize(stripAudioSuffix(releaseName)).replace(MULTI_SUBS, 'subbed');
  if (!text || languages.length === 0) {
    return languages;
  }
  const checked = checkPortuguese(languages, releaseName, text, originalLanguage);
  return checked.includes('Portuguese')
    ? checkDubbedPair(checked, text, originalLanguage)
    : checkOriginal(checked, text, originalLanguage);
}

/** Dublado sozinho, dublado com o original ("DUAL") ou filme brasileiro. */
function checkDubbedPair(languages: string[], text: string, originalLanguage: string | undefined): string[] {
  // Filme brasileiro: o "dual" e o inglês são da página
  if (originalLanguage === 'Portuguese') return ['Portuguese'];
  const named = detectReleaseLanguages(text).some((language) => language !== 'Portuguese');
  if (DUAL_MARKER.test(text)) {
    if (!originalLanguage) return languages;
    if (languages.length === 1) return ['Portuguese', originalLanguage];
    // O inglês do DUAL é suposição da fonte quando a obra é de outro país
    const english = languages.length === 2 && languages.includes('English') && !/\b(english|eng|ingles)\b/.test(text);
    return english ? ['Portuguese', originalLanguage] : languages;
  }
  return DUBBED_ONLY_MARKER.test(text) && !named ? ['Portuguese'] : languages;
}

/** Legendado de obra que não é em inglês: o inglês do audio[] é o padrão da fonte. */
function checkOriginal(languages: string[], text: string, originalLanguage: string | undefined): string[] {
  const assumed = languages.length === 1 && languages[0] === 'English' && !/\b(english|eng|ingles)\b/.test(text);
  return assumed && SUBTITLE_MARKER.test(text) && originalLanguage ? [originalLanguage] : languages;
}

function checkPortuguese(languages: string[], releaseName: string, text: string, originalLanguage: string | undefined): string[] {

  if (SUBTITLE_LIST_MARKER.test(text) && !DUBBED_MARKER.test(text)) {
    return ['Japanese'];
  }

  const named = detectReleaseLanguages(text).filter((language) => language !== 'Portuguese');
  if (NATIONAL_MARKER.test(text) && named.length === 0) {
    return ['Portuguese'];
  }
  // "MULTi 1080p HDTS LEGENDADO": o MULTi sozinho não diz que um dos áudios é português
  const subtitledMulti = SUBTITLE_MARKER.test(text) && !PT_AUDIO_MARKER.test(text.replace(/\bmulti\b(?! ?audio)/g, ''));
  if ((PT_AUDIO_MARKER.test(text) && !subtitledMulti) || !languages.includes('Portuguese')) {
    return languages;
  }
  if (!SUBTITLE_MARKER.test(text) && named.length === 0 && !INTERNATIONAL_GROUP.test(releaseName)) {
    return languages;
  }

  const withoutPt = languages.filter((language) => language !== 'Portuguese');
  if (withoutPt.length > 0) {
    return withoutPt;
  }
  return named.length > 0 ? named : [originalLanguage ?? 'English'];
}

/** Algum dos nomes (release ou página) diz que é legendado. */
export function isSubtitledRelease(names: Array<string | undefined>): boolean {
  return names.some((name) => name !== undefined && SUBTITLE_MARKER.test(tokenize(stripAudioSuffix(name))));
}

/** Idiomas de campos estruturados como o audio[] do torrent-indexer; valores desconhecidos são ignorados. */
export function languagesFromAudioValues(values: unknown): string[] {
  const found = new Set<string>();

  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (typeof value !== 'string') {
      return;
    }

    const exact = AUDIO_VALUE_NAMES[tokenize(value)];
    if (exact) {
      found.add(exact);
      return;
    }
    detectReleaseLanguages(value).forEach((language) => found.add(language));
  };

  visit(values);
  return Array.from(found);
}

// Marcas de português que o parser do AIOStreams (FileParser) reconhece num nome de arquivo.
// NACIONAL e LEGENDADO não estão aqui: ele ignora o primeiro e lê o segundo como áudio em português.
const AIOSTREAMS_PT_MARKER = /\b(pt ?br|brazilian|portuguese|portugues|dublado|dublada|dual|multi|por)\b/;
const AIOSTREAMS_SUBS_MARKER = /\b(subs?|subbed)\b/;
// Marcas de inglês que o parser do AIOStreams reconhece (DUAL/MULTI ele lê como multi-áudio).
const AIOSTREAMS_EN_MARKER = /\b(eng|english|dual|multi)\b/;

/**
 * Marca de idioma para anexar ao behaviorHints.filename, que é onde o AIOStreams
 * lê idioma e legenda de um addon custom:
 * - áudio em português sem marca que ele entenda (NACIONAL, ou só o audio[]): "PT-BR";
 * - áudio em inglês sem marca no nome (release scene, comum no 4K): "ENG". Sem ela o
 *   stream sai sem idioma e o requiredLanguages do AIOStreams o descarta;
 * - sem áudio em português e com LEGENDADO no release ou na página: "Subs", que ele
 *   lê como {stream.subbed} sem somar idioma. Qualquer marca com PT-BR/Portuguese/
 *   Brazilian viraria idioma de áudio (🇧🇷) ou engoliria o grupo do release.
 * As duas últimas podem vir juntas ("ENG Subs").
 * O PT-BR também faz o parser somar Portuguese genérico (🇵🇹) ao Portuguese (Brazil).
 */
export function filenameLanguageTag(fileName: string, languages: string[], hints: string[] = []): string | undefined {
  const name = tokenize(fileName);
  if (languages.includes('Portuguese')) {
    return AIOSTREAMS_PT_MARKER.test(name) ? undefined : 'PT-BR';
  }
  const tags: string[] = [];
  if (languages.includes('English') && !AIOSTREAMS_EN_MARKER.test(name)) {
    tags.push('ENG');
  }
  if (!AIOSTREAMS_SUBS_MARKER.test(name)) {
    const subtitled = [fileName, ...hints].some((text) => SUBTITLE_MARKER.test(tokenize(stripAudioSuffix(text))));
    if (subtitled) tags.push('Subs');
  }
  return tags.length > 0 ? tags.join(' ') : undefined;
}

const LEGENDADO_WORD = /(^|[\s._-])legendad[oa](?=$|[\s._-])/i;

/** Anexa a marca ao nome, antes da extensão, no separador que o nome já usa. */
export function appendFilenameTag(fileName: string, tag: string | undefined): string {
  if (!tag) {
    return fileName;
  }
  const extension = fileName.match(RELEASE_FILE_EXTENSION)?.[0] ?? '';
  const base = extension ? fileName.slice(0, -extension.length) : fileName;
  const separator = /\s/.test(base) ? ' ' : '.';
  const text = tag.split(' ').join(separator);
  // O AIOStreams lê LEGENDADO como áudio em português (bandeira): no lugar dele vai a marca.
  if (tag.split(' ').includes('Subs') && LEGENDADO_WORD.test(fileName)) {
    return fileName.replace(LEGENDADO_WORD, `$1${text}`);
  }
  return `${base}${separator}${text}${extension}`;
}

/** Bandeira de cada idioma, pelo nome em minúsculas (português ou inglês). */
export const LANGUAGE_FLAG_MAP: Record<string, string> = {
  portugues: '🇧🇷',
  portuguese: '🇧🇷',
  'brazilian portuguese': '🇧🇷',
  ingles: '🇺🇸',
  english: '🇺🇸',
  espanhol: '🇪🇸',
  spanish: '🇪🇸',
  frances: '🇫🇷',
  french: '🇫🇷',
  italiano: '🇮🇹',
  italian: '🇮🇹',
  alemao: '🇩🇪',
  german: '🇩🇪',
  japones: '🇯🇵',
  japanese: '🇯🇵',
  coreano: '🇰🇷',
  korean: '🇰🇷',
  chines: '🇨🇳',
  chinese: '🇨🇳',
  mandarim: '🇨🇳',
  mandarin: '🇨🇳',
  cantones: '🇭🇰',
  cantonese: '🇭🇰',
  russo: '🇷🇺',
  russian: '🇷🇺',
  hindi: '🇮🇳',
  arabe: '🇸🇦',
  arabic: '🇸🇦',
  turco: '🇹🇷',
  turkish: '🇹🇷',
  polones: '🇵🇱',
  polish: '🇵🇱',
  sueco: '🇸🇪',
  swedish: '🇸🇪',
  noruegues: '🇳🇴',
  norwegian: '🇳🇴',
  dinamarques: '🇩🇰',
  danish: '🇩🇰',
  finlandes: '🇫🇮',
  finnish: '🇫🇮',
  tcheco: '🇨🇿',
  czech: '🇨🇿',
  hungaro: '🇭🇺',
  hungarian: '🇭🇺',
  ucraniano: '🇺🇦',
  ukrainian: '🇺🇦',
  tailandes: '🇹🇭',
  thai: '🇹🇭',
  vietnamita: '🇻🇳',
  vietnamese: '🇻🇳',
  holandes: '🇳🇱',
  dutch: '🇳🇱',
  grego: '🇬🇷',
  greek: '🇬🇷',
  hebraico: '🇮🇱',
  hebrew: '🇮🇱',
  romeno: '🇷🇴',
  romanian: '🇷🇴',
  bulgaro: '🇧🇬',
  bulgarian: '🇧🇬',
  croata: '🇭🇷',
  croatian: '🇭🇷',
  islandes: '🇮🇸',
  icelandic: '🇮🇸',
  persa: '🇮🇷',
  persian: '🇮🇷',
  farsi: '🇮🇷',
  latin: '🇻🇦',
  latim: '🇻🇦',
};

/**
 * Extensão de arquivo no fim de um título ou nome de release. Lista curta de
 * propósito: ".XviD" ou ".mpeg" no fim de um release é rótulo de codec.
 */
export const RELEASE_FILE_EXTENSION = /\.(mkv|mp4|avi|m4v|ts|m2ts|iso)$/i;
