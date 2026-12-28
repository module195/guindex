/**
 * Streams de addons de link direto (`"direct": true` em STREMIO_ADDON_SOURCES):
 * tocam do servidor do addon, sem debrid. O addon não manda nome de release, e o
 * AIOStreams tira os metadados do nome do arquivo, então ele é montado aqui só com
 * o que se sabe: título, ano, episódio e resolução. Codec, HDR, fonte (WEB-DL...) e
 * extensão ficam de fora: inventá-los faria os filtros errarem.
 */

import type { SourceStream } from '../models/source-model.js';
import { filenameLanguageTag, languagesFromAudioValues } from './audio-language.js';

const MAX_TITLE_CHARS = 150;
/** Emojis, variações e espaços do começo da linha; dígitos e letras ficam. */
const LEADING_SYMBOLS = /^[^\p{L}\p{N}]+/u;
const NOT_A_TITLE = /\b(\d{3,4}p|4k|dublad[oa]|legendad[oa]|dual|audio)\b/i;
/** Linhas que não são o nome do servidor: idioma, áudio, legenda. */
const LANGUAGE_LINE = /\b(dublad[oa]|legendad[oa]|dual|multi|audio|nacional|portugues|ingles)\b/i;
const SERVER_LINE = /^(?!\p{Regional_Indicator})\p{Extended_Pictographic}[^\p{L}\p{N}]*(\p{L}[\p{L} ._-]{1,29})$/u;

export interface DirectTitleInfo {
  /** Nome no Cinemeta, para quando o addon não manda um título aproveitável. */
  name?: string;
  /** Ano do filme; série vai sem ano. */
  year?: number;
  season?: number;
  episode?: number;
}

/** Link direto de verdade: https e sem torrent (com torrent, o caminho é o do debrid). */
export function isDirectLink(stream: SourceStream): boolean {
  return !stream.infoHash && !stream.magnet && /^https:\/\//i.test(stream.url ?? '');
}

/** Temporada e episódio do pedido. Fora do IMDb (kitsu:7442:1) só o episódio: o 2º campo é o id da obra. */
export function requestedEpisode(type: string, id: string): Pick<DirectTitleInfo, 'season' | 'episode'> {
  if (type.toLowerCase() === 'movie') return {};
  const parts = id.split(':');
  const numberAt = (index: number) => (/^\d{1,5}$/.test(parts[index] ?? '') ? Number(parts[index]) : undefined);
  return /^tt\d+$/.test(parts[0] ?? '')
    ? { season: numberAt(1), episode: numberAt(2) }
    : { episode: numberAt(2) };
}

/** Completa um stream já normalizado; `lines` são as linhas do título do addon. */
export function describeDirectStream(
  stream: SourceStream,
  addonName: string,
  lines: string[],
  info: DirectTitleInfo,
): SourceStream {
  const result: SourceStream = { ...stream, direct: true };
  const server = pickServer(lines);
  result.source = server ? `${addonName} ${server}` : addonName;
  result.indexer = undefined;

  const declared = declaredLanguages((stream as { audioLanguages?: unknown }).audioLanguages);
  if (declared.length > 0) {
    result.languages = declared;
  }

  const fileName = buildFileName(lines[0], stream.quality, info);
  if (fileName) {
    result.fileName = fileName;
    result.rawFileName = fileName;
    result.filenameLanguageTag = filenameLanguageTag(fileName, result.languages ?? [], lines);
  }
  return result;
}

const LANGUAGE_NAMES = new Intl.DisplayNames(['en'], { type: 'language' });

/** `audioLanguages` do addon: códigos ("pt-BR", "en") ou nomes. */
function declaredLanguages(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return languagesFromAudioValues(
    values.slice(0, 20).map((value: unknown) => {
      const code = typeof value === 'string' ? value.match(/^([a-z]{2})(-[a-z]{2,4})?$/i)?.[1] : undefined;
      return code ? LANGUAGE_NAMES.of(code) : value;
    }),
  );
}

function buildFileName(titleLine: string | undefined, quality: string | undefined, info: DirectTitleInfo): string | undefined {
  const fromAddon = titleLine && !NOT_A_TITLE.test(stripAccents(titleLine)) ? dotted(titleLine) : '';
  const title = fromAddon || dotted(info.name ?? '');
  if (!title) return undefined;
  const pad = (value: number) => String(value).padStart(2, '0');
  const episode =
    (info.season !== undefined ? `S${pad(info.season)}` : '') + (info.episode !== undefined ? `E${pad(info.episode)}` : '');
  const resolution = quality === '4K' ? '2160p' : quality;
  return [title, info.year, episode, resolution].filter(Boolean).join('.');
}

function pickServer(lines: string[]): string | undefined {
  for (const line of lines.slice(1)) {
    const match = line.match(SERVER_LINE);
    if (match?.[1] && !LANGUAGE_LINE.test(stripAccents(match[1]))) return match[1].trim();
  }
  return undefined;
}

function stripAccents(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/** O "%" fica: sem ele a série "3%" virava "3". */
function dotted(value: string): string {
  return stripAccents(value)
    .replace(LEADING_SYMBOLS, '')
    .slice(0, MAX_TITLE_CHARS)
    .split(/[^A-Za-z0-9%]+/)
    .filter(Boolean)
    .join('.');
}
