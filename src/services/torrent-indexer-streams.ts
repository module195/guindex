import type { DebridFile, DebridTorrentDetails } from '../models/debrid-model.js';
import type { SourceStream, StreamContext } from '../models/source-model.js';
import { BoundedMap } from '../utils/bounded-map.js';
import { magnetInfoHash, normalizeBtih, streamInfoHash } from '../utils/btih.js';
import { filenameLanguageTag, isSubtitledRelease } from './audio-language.js';
import { MIN_VIDEO_BYTES, filesLackEpisode, isVideoFile, selectBestFile } from './file-selection.js';
import type { TorboxTorrent } from './torbox-client.js';
import { LIBRARY_INDEXER_LABEL } from './torbox-library.js';
import { torboxFileList } from './torbox-service.js';
import type { IndexerCatalogClient } from './torrent-indexer-catalog.js';
import {
  MAX_COLLECT_PER_SOURCE,
  logReq,
  type TorrentLike,
  type IndexedTorrentFile,
  type MatchContext,
} from './torrent-indexer-shared.js';
import { normalizeQuality, type TorrentParser } from './torrent-parser.js';
import { is3dRelease, isCamRelease, isNameless, mentionsTitle, stripSiteIntro } from './title-match.js';

/** Teto de streams novos vindos só da conta, por pedido */
const MAX_LIBRARY_STREAMS = 20;

/**
 * Diferença a partir da qual o total do debrid vale mais que o da página: o mesmo
 * torrent saía com 1,65 GB por um site e 11,7 GB por outro. Abaixo dela é arredondamento.
 */
const SIZE_TOLERANCE = 0.05;

/** Torrent de origem de um stream em que falta um tamanho que o debrid pode informar, ou conferir. */
interface UnsizedTorrent {
  builder: TorrentStreamBuilder;
  torrent: TorrentLike;
  fallbackTitle: string;
  context: MatchContext;
  /** Pack em que o arquivo do episódio não tem tamanho */
  episodeFile: boolean;
  /** Esse arquivo, quando o indexer mandou a lista sem tamanhos */
  indexerFilePath?: string;
}

/** Fora do SourceStream porque é estado interno: o stream é serializado inteiro. */
const unsizedStreams = new WeakMap<SourceStream, UnsizedTorrent>();

/** Campos do stream que dependem do arquivo escolhido no torrent e do tamanho dele. */
const FILE_FIELDS = [
  'name', 'title', 'fileName', 'rawFileName', 'folderName', 'folderSize', 'filenameLanguageTag', 'size', 'packSize', 'quality', 'context',
] as const satisfies ReadonlyArray<keyof SourceStream>;

/** Número corrido do episódio na série, só quando difere do número na temporada. */
function runningEpisode(context: MatchContext): number | undefined {
  return context.absoluteEpisode === context.parsed.episode ? undefined : context.absoluteEpisode;
}

/** Pack cujo arquivo do episódio ainda está sem tamanho. */
export function needsEpisodeSize(stream: SourceStream): boolean {
  return unsizedStreams.get(stream)?.episodeFile === true;
}

/**
 * Preenche o tamanho que falta no stream com o que o debrid informou do torrent. O
 * stream é remontado por mapTorrentToStream, como se o indexer tivesse mandado o
 * dado. O fileIdx fica como está: a ordem da lista do debrid não é garantida.
 */
export function applyTorrentDetails(stream: SourceStream, details: DebridTorrentDetails): void {
  fillTorrentSizes(stream, details);
  if (!stream.quality) stream.quality = debridQuality(details);
  const { season, episode } = stream.context ?? {};
  if (season !== undefined && episode !== undefined && details.files) {
    const paths = details.files.map((file) => file.path);
    stream.lacksEpisode = filesLackEpisode(paths, season, episode, stream.absoluteEpisode);
  }
}

/** A resolução que o nome do torrent, ou o do maior arquivo dele, diz no debrid. */
function debridQuality(details: DebridTorrentDetails): string | undefined {
  const largest = (details.files ?? []).reduce<DebridFile | undefined>(
    (best, file) => (!best || (file.size ?? 0) > (best.size ?? 0) ? file : best),
    undefined,
  );
  for (const name of [largest?.path, details.name]) {
    const found = /(?<![a-z0-9])(2160p|1440p|1080p|720p|480p|4k)(?![a-z0-9])/i.exec(name ?? '');
    if (found) return normalizeQuality(found[1]);
  }
  return undefined;
}

function fillTorrentSizes(stream: SourceStream, details: DebridTorrentDetails): void {
  const unsized = unsizedStreams.get(stream);
  if (!unsized) return;
  const { builder, fallbackTitle, context } = unsized;
  let { torrent, episodeFile } = unsized;

  const file = episodeFile && details.files ? builder.findEpisodeFile(details.files, unsized) : undefined;
  if (file) {
    torrent = { ...torrent, files: [{ path: unsized.indexerFilePath ?? file.path, size: file.size }] };
    episodeFile = false;
  }
  const totalMissing = !builder.hasTotalSize(torrent);
  const fillsTotal = details.size !== undefined && details.size > 0 && !builder.hasAboutSize(torrent, details.size);
  if (fillsTotal) torrent = { ...torrent, size: details.size };
  if (!file && !fillsTotal) return;

  const filled = builder.mapTorrentToStream(torrent, fallbackTitle, context);
  if (!filled) return;
  if (file && !filled.folderName && details.name && details.name !== filled.rawFileName) filled.folderName = details.name;
  Object.assign(stream, Object.fromEntries(FILE_FIELDS.map((field) => [field, filled[field]])));

  if (episodeFile || (totalMissing && !fillsTotal)) unsizedStreams.set(stream, { ...unsized, torrent, episodeFile });
  else unsizedStreams.delete(stream);
}

/**
 * O arquivo da lista com o mesmo nome, sem a pasta e sem diferença de maiúsculas.
 * Nome repetido em pastas diferentes ("S01/01.mkv", "S02/01.mkv") só vale com o
 * caminho batendo também; sem isso, nenhum.
 */
function findFileByName(files: DebridFile[], path: string): DebridFile | undefined {
  const normalize = (value: string) => value.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  const wanted = normalize(path);
  const baseName = (value: string) => value.slice(value.lastIndexOf('/') + 1);
  const named = files.filter((file) => baseName(normalize(file.path)) === baseName(wanted));
  if (named.length <= 1) return named[0];
  const samePath = named.filter((file) => {
    const candidate = normalize(file.path);
    return candidate === wanted || candidate.endsWith(`/${wanted}`) || wanted.endsWith(`/${candidate}`);
  });
  return samePath.length === 1 ? samePath[0] : undefined;
}

/** Torrent da conta TorBox no formato de resultado do torrent-indexer. */
export function accountTorrentToTorrentLike(item: TorboxTorrent): TorrentLike {
  const hash = item.hash.toLowerCase();
  const name = item.name ?? hash;
  return {
    title: name,
    info_hash: hash,
    magnet_link: `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(name)}`,
    size: item.size,
    files: (item.files ?? []).map((file) => ({
      path: file.name ?? file.short_name ?? '',
      size: file.size,
    })),
    indexer: 'torbox',
    indexerName: 'TorBox',
  };
}

/** Melhor cópia conhecida de cada torrent, por título pedido. */
const MAX_KNOWN_COPIES = 3000;

/** Campos que mudam com o tempo: valem os da resposta de agora, não os da cópia guardada. */
const LIVE_FIELDS = ['seed_count', 'seeders', 'leech_count', 'leechers', 'similarity'];

const describeFile = (file: DebridFile) => ({ path: file.path, bytes: file.size ?? 0 });

/** Monta os SourceStream a partir dos torrents: filtro, dedup, tetos e metadados. */
export class TorrentStreamBuilder {
  private readonly knownCopies = new BoundedMap<string, { torrent: TorrentLike; score: number }>(MAX_KNOWN_COPIES);

  constructor(
    private readonly name: string,
    private readonly parser: TorrentParser,
    private readonly catalog: IndexerCatalogClient,
  ) {}

  collectStreamsFromTorrents(
    torrents: TorrentLike[],
    fallbackTitle: string,
    context: MatchContext,
    seen: Set<string>,
    sourceCounts: Map<string, number>,
    maxStreams: number,
  ): SourceStream[] {
    const streams: SourceStream[] = [];
    if (maxStreams <= 0) return streams;

    for (const torrent of torrents) {
      if (!this.parser.isRelevantTorrent(torrent, context)) continue;
      const stream = this.mapTorrentToStream(this.bestCopy(torrent, context), fallbackTitle, context);
      if (!stream) continue;

      // Um hash, um stream: a cópia do índice pode vir com files[] (e fileIdx) e a
      // raspada ao vivo não, e a chave hash:fileIdx das duas é diferente.
      const dedupeKeys = [this.parser.getDedupeKey(stream), streamInfoHash(stream)].filter(
        (key): key is string => Boolean(key),
      );
      if (dedupeKeys.some((key) => seen.has(key))) continue;

      const sourceKey = (stream.source ?? 'unknown').toLowerCase();
      const sourceCount = sourceCounts.get(sourceKey) ?? 0;
      // O teto por fonte não corta a primeira ocorrência de cada qualidade: um
      // dump cheio de 1080p não pode esconder o único 4K da mesma fonte.
      const qualityKey = `${sourceKey}|${stream.quality ?? 'unknown'}`;
      const firstOfQuality = !sourceCounts.has(qualityKey);
      if (sourceCount >= MAX_COLLECT_PER_SOURCE && !firstOfQuality) continue;

      streams.push(stream);
      sourceCounts.set(sourceKey, sourceCount + 1);
      sourceCounts.set(qualityKey, (sourceCounts.get(qualityKey) ?? 0) + 1);
      for (const key of dedupeKeys) seen.add(key);

      if (streams.length >= maxStreams) break;
    }

    return streams;
  }

  /**
   * A cópia mais completa do mesmo torrent. Vários sites publicam o mesmo hash, e a
   * resposta traz ora um, ora outro: entre duas aberturas a opção trocava de nome, de
   * site e de idioma, e perdia a resolução.
   */
  private bestCopy(torrent: TorrentLike, context: MatchContext): TorrentLike {
    const magnet = this.parser.extractMagnet(torrent);
    const hash = magnetInfoHash(magnet);
    if (!hash) return torrent;
    const key = `${context.parsed.imdbId ?? ''}|${hash.toLowerCase()}`;
    const known = this.knownCopies.get(key);
    const score = this.copyScore(torrent, context);
    if (!known || score > known.score) {
      this.knownCopies.set(key, { torrent, score });
      return torrent;
    }
    if (known.torrent === torrent || !this.parser.isRelevantTorrent(known.torrent, context)) return torrent;
    const live = Object.fromEntries(
      LIVE_FIELDS.map((field) => [field, (torrent as Record<string, unknown>)[field]]).filter(([, value]) => value !== undefined),
    );
    return { ...known.torrent, ...live };
  }

  /** O que a cópia traz de útil, em ordem: arquivos, tamanho, nome legível, resolução e idioma. */
  private copyScore(torrent: TorrentLike, context: MatchContext): number {
    const title = this.parser.ownNames(torrent)[0] ?? '';
    return (
      (this.parser.extractFilesFromTorrent(torrent).length > 0 ? 16 : 0) +
      (this.hasTotalSize(torrent) ? 8 : 0) +
      (title && !isNameless(title, context.targetTitles) ? 4 : 0) +
      (this.parser.inferQualityFromTitle(title) ? 2 : 0) +
      (this.parser.extractAudioLanguages(torrent, context.originalLanguage).length > 0 ? 1 : 0)
    );
  }

  /**
   * Junta a biblioteca TorBox aos streams da busca. Hash que a busca já trouxe
   * ganha o selo de cacheado e "na conta"; torrent da conta que casa com o título
   * e a busca não achou vira stream novo, pelo mesmo filtro e montagem dos
   * resultados do indexer. O tamanho que falta (do torrent ou do episódio) sai do
   * item da conta, sem consulta nova. O play reaproveita o torrent da conta (sem createtorrent).
   */
  mergeAccountLibrary(
    items: TorboxTorrent[],
    streams: SourceStream[],
    fallbackTitle: string,
    context: MatchContext,
    seen: Set<string>,
    sourceCounts: Map<string, number>,
  ): SourceStream[] {
    if (items.length === 0) return [];
    const libraryItems = new Map(items.map((item) => [item.hash.toLowerCase(), item]));
    const foundHashes = new Set<string>();
    let marked = 0;
    for (const stream of streams) {
      const hash = stream.infoHash?.toLowerCase();
      if (!hash) continue;
      foundHashes.add(hash);
      const item = libraryItems.get(hash);
      if (item) {
        stream.cached = true;
        stream.inLibrary = true;
        applyTorrentDetails(stream, { size: item.size, name: item.name, files: torboxFileList(item.files) });
        unsizedStreams.delete(stream);
        marked++;
      }
    }

    const candidates = items
      .filter((item) => !foundHashes.has(item.hash.toLowerCase()))
      .map((item) => accountTorrentToTorrentLike(item));
    const added = this.collectStreamsFromTorrents(
      candidates,
      fallbackTitle,
      context,
      seen,
      sourceCounts,
      MAX_LIBRARY_STREAMS,
    );
    for (const stream of added) {
      stream.cached = true;
      stream.inLibrary = true;
      unsizedStreams.delete(stream);
      // Só veio da conta: no AIOStreams o indexer aparece como o Library dele
      stream.indexerLabel = LIBRARY_INDEXER_LABEL;
    }
    if (marked > 0 || added.length > 0) {
      logReq(
        context,
        `🗃️ Biblioteca TorBox: ${items.length} itens na conta; ${marked} já vindos da busca, ${added.length} novos`,
      );
    }
    return added;
  }

  mapTorrentToStream(
    torrent: TorrentLike,
    fallbackTitle: string,
    context: MatchContext
  ): SourceStream | undefined {
    if (!torrent || typeof torrent !== 'object') {
      return undefined;
    }

    const magnet = this.parser.extractMagnet(torrent);
    if (!magnet) {
      return undefined;
    }

    const totalSize = this.parser.extractSize(torrent);
    if (typeof totalSize === 'number' && totalSize > 0 && totalSize < MIN_VIDEO_BYTES) {
      return undefined;
    }

    const rawTitle = this.parser.namedTitle(torrent, fallbackTitle, context.targetTitles) || fallbackTitle || `${this.name} Torrent`;
    const detailUrl = this.parser.extractDetailUrl(torrent);

    const siteName =
      this.parser.extractSourceDomain(torrent) ||
      this.parser.extractIndexerName(torrent) ||
      this.parser.titleize(this.name);
    // Na tela, o mesmo site tem sempre a mesma grafia
    const sourceLabel = this.catalog.siteLabel(torrent) || siteName;

    const selectedFile = this.selectBestTorrentFile(torrent, context);
    const selectedFileName = selectedFile?.path;
    const fileIdx = selectedFile?.originalIndex;
    const isSeries = context.type.toLowerCase() !== 'movie';
    // files[] sem tamanhos (dump do betor): num pack, o total não é o tamanho do
    // episódio. O stream sai como um pack sem lista: tamanho total e sem duração.
    const unsizedEpisode = isSeries && selectedFile !== undefined && !selectedFile.size && this.isMultiVideo(torrent);

    let displayTitle: string;
    if (selectedFileName) {
      const basename = selectedFileName.replace(/^.*[\\/]/, '');
      displayTitle = this.parser.cleanIndexerTitle(stripSiteIntro(basename, context.targetTitles));
    } else {
      displayTitle = this.parser.cleanIndexerTitle(
        stripSiteIntro(this.parser.buildDisplayTitle(torrent, rawTitle, context.targetTitles), context.targetTitles),
      );
    }

    const rawSize = selectedFile?.size ?? this.parser.extractSize(torrent);
    const size = typeof rawSize === 'number' ? rawSize : this.parser.parseSizeString(rawSize);

    const releaseYear = this.parser.extractYear(torrent);

    const seeds = this.parser.extractSeeders(torrent);
    const seedCount = seeds !== undefined ? Math.max(0, Math.floor(seeds)) : 0;

    const infoSegments: string[] = [`Seeders: ${seedCount}`];
    if (size !== undefined && size > 0) {
      infoSegments.push(`Size: ${this.parser.formatSize(size)}`);
    }
    infoSegments.push(`[${sourceLabel}]`);

    const rawQuality =
      (torrent as Record<string, unknown>).quality ||
      (torrent as Record<string, unknown>).resolution ||
      this.parser.inferQualityFromTitle(displayTitle) ||
      this.parser.inferQualityFromTitle(rawTitle) ||
      this.pageQuality(torrent);
    const quality = normalizeQuality(rawQuality);
    const releaseGroup =
      (torrent as Record<string, unknown>).releaseGroup ||
      (torrent as Record<string, unknown>).group ||
      (torrent as Record<string, unknown>).uploader ||
      (torrent as Record<string, unknown>).source;

    const audioLine = this.parser.formatAudioLine(torrent, context.originalLanguage);
    const languages = this.parser.extractAudioLanguages(torrent, context.originalLanguage);

    const headline = displayTitle;
    const titleLines = [headline];
    if (infoSegments.some((segment) => segment.trim().length > 0)) {
      titleLines.push(infoSegments.join(' | '));
    }
    if (audioLine) {
      titleLines.push(audioLine);
    }

    const qualityLabel = quality ?? 'Unknown';
  const nameLines = [`GuIndex`];
  if (qualityLabel !== 'Unknown') {
    nameLines.push(qualityLabel);
  } else {
    nameLines.push('Auto');
  }

  const rawIndexer = this.catalog.extractIndexerRawName(torrent);
  const indexerSlug = rawIndexer ? this.parser.normalizeIndexerSlug(rawIndexer) : undefined;
  // As duas grafias seguem aqui: filtros prontos do AIOStreams comparam este nome (README)
  const indexerLabel = (indexerSlug && this.catalog.indexerLabel(indexerSlug)) || siteName;

  const stream: SourceStream = {
    name: nameLines.join('\n'),
    title: titleLines.join('\n'),
    fileName: this.parser
      .buildStreamFileName(selectedFileName, rawTitle, displayTitle, torrent)
      .split('/')
      .map((part) => stripSiteIntro(part, context.targetTitles))
      .join('/'),
    source: sourceLabel,
    indexer: indexerSlug,
    indexerLabel,
    magnet
    // `cached` fica indefinido até a checagem do debrid (no StreamController)
  };

  if (detailUrl) {
    stream.detailUrl = detailUrl;
  }

  // Nome cru com extensão para behaviorHints.filename; fileName acima é só exibição.
  const publishedName = this.parser.extractReleaseName(torrent, magnet);
  const releaseName =
    publishedName && isNameless(publishedName, context.targetTitles) ? displayTitle : publishedName && stripSiteIntro(publishedName, context.targetTitles);
  const rawFileName = selectedFileName
    ? stripSiteIntro(selectedFileName.replace(/^.*[\\/]/, ''), context.targetTitles)
    : releaseName;
  if (rawFileName) {
    stream.rawFileName = rawFileName;
  }
  // Pasta só existe quando o stream é um arquivo dentro do torrent.
  if (selectedFile) {
    if (releaseName && releaseName !== rawFileName) {
      stream.folderName = releaseName;
    }
    if (typeof totalSize === 'number' && totalSize > 0 && !unsizedEpisode) {
      stream.folderSize = totalSize;
    }
  }

  const publishDate = this.parser.extractPublishDate(torrent);
  if (publishDate) {
    stream.publishDate = publishDate;
  }

  if (languages.length > 0) {
    stream.languages = languages;
  }

  const record = torrent as Record<string, unknown>;
  const hints = [record.title, record.original_title].filter((value): value is string => typeof value === 'string');
  // O nome da página fica de fora: ela junta o CAM e o WEB-DL do mesmo filme
  const ownNames = [...this.parser.ownNames(torrent), selectedFileName];
  if (isCamRelease(ownNames, context.targetTitles)) stream.cam = true;
  if (is3dRelease(ownNames, context.targetTitles)) stream.is3d = true;
  if (!languages.includes('Portuguese') && isSubtitledRelease([rawFileName, ...hints])) stream.subtitled = true;
  if (this.parser.hasUncertainEpisode(torrent, context)) stream.uncertainEpisode = true;
  if (languages.includes('Portuguese') && context.originalLanguage === 'Portuguese') stream.originalPortuguese = true;
  const covered = isSeries && !selectedFile ? this.parser.coveredEpisodes(torrent) : undefined;
  if (covered) stream.coveredEpisodes = covered;
  if (isSeries && context.absoluteEpisode !== undefined) stream.absoluteEpisode = context.absoluteEpisode;

  if (rawFileName) {
    const tag = filenameLanguageTag(rawFileName, languages, hints);
    if (tag) {
      stream.filenameLanguageTag = tag;
    }
  }

  const infoHash =
    (torrent as Record<string, unknown>).infoHash ||
    (torrent as Record<string, unknown>).info_hash ||
    (torrent as Record<string, unknown>).hash ||
    (torrent as Record<string, unknown>).btih ||
    magnetInfoHash(magnet);

  if (typeof infoHash === 'string' && infoHash) {
    stream.infoHash = normalizeBtih(infoHash);
  }

  const trackers = (torrent as Record<string, unknown>).trackers;
  if (Array.isArray(trackers)) {
    const list = trackers.filter((value): value is string => typeof value === 'string' && value.trim() !== '');
    if (list.length > 0) stream.trackers = list;
  }

  // fileIdx só vem de files[] (selectBestTorrentFile). Sem a lista, não há como saber
  // a posição do episódio no torrent: um índice chutado gera a chave hash:fileIdx errada
  // no deduplicador do AIOStreams e pode abrir o arquivo errado no debrid. O resolve do
  // GuIndex escolhe o arquivo pelo contexto (temporada/episódio), não pelo fileIdx.
  if (fileIdx !== undefined && fileIdx >= 0) {
    stream.fileIdx = fileIdx;
  } else if (
    context.parsed.season !== undefined &&
    context.parsed.episode !== undefined &&
    context.parsed.episode > 0 &&
    this.parser.looksLikeSeasonPack(torrent, context)
  ) {
    // Pacote sem a lista de arquivos: a tela diz qual episódio abre, sem inventar um nome de arquivo
    stream.opensEpisode = true;
  }

  if (size !== undefined) {
    stream.size = size;
  }

  // O runtime do Cinemeta é o do filme ou de um episódio: só vale para um arquivo
  // só, nunca para um pack inteiro (o bitrate sairia multiplicado pelos episódios).
  if (
    context.runtimeSeconds !== undefined &&
    (!isSeries || (Boolean(selectedFile) && !unsizedEpisode))
  ) {
    stream.durationSeconds = context.runtimeSeconds;
  }

  if (seeds !== undefined) {
    stream.seeders = seeds;
  }

  if (quality) {
    stream.quality = quality;
  }

  if (typeof releaseGroup === 'string' && releaseGroup.trim()) {
    stream.releaseGroup = releaseGroup.trim();
  }

  const episodeList = this.parser.extractEpisodeList(torrent);
  const streamContext: StreamContext = {};

  if (context.type) {
    streamContext.type = context.type;
  }

  if (context.parsed.season !== undefined) {
    streamContext.season = context.parsed.season;
  }

  if (context.parsed.episode !== undefined) {
    streamContext.episode = context.parsed.episode;
  }

  const absoluteEpisode = isSeries ? runningEpisode(context) : undefined;
  if (absoluteEpisode !== undefined) streamContext.absoluteEpisode = absoluteEpisode;

  if (context.episodeTitle) {
    streamContext.episodeTitle = context.episodeTitle;
  }

  // Filme: o título pedido, o mesmo de fileSelectionContext, para tocar o arquivo mostrado
  const contextTitle = isSeries ? displayTitle : this.requestedTitle(torrent, context) ?? displayTitle;
  if (contextTitle) {
    streamContext.title = contextTitle;
  }

  // Filme: o ano pedido escolhe o arquivo numa coletânea ("Halloween 1978-2022")
  const combinedYear = isSeries ? releaseYear ?? context.releaseYear : context.releaseYear ?? releaseYear;
  if (combinedYear !== undefined) {
    streamContext.year = combinedYear;
  }

  if (episodeList && episodeList.length > 0) {
    streamContext.episodeList = episodeList;
  }

  if (Object.keys(streamContext).length > 0) {
    stream.context = streamContext;
  }

  // Restore extended metadata from Torrent Indexer API
  if (typeof (torrent as any).video_quality === 'string' && (torrent as any).video_quality.trim()) {
    stream.videoQuality = (torrent as any).video_quality.trim();
  }

  if (typeof (torrent as any).audio_quality === 'string' && (torrent as any).audio_quality.trim()) {
    stream.audioQuality = (torrent as any).audio_quality.trim();
  }

  if (Array.isArray((torrent as any).genres) && (torrent as any).genres.length > 0) {
    stream.genres = (torrent as any).genres;
  }
  if (Array.isArray((torrent as any).subtitles) && (torrent as any).subtitles.length > 0) {
    stream.subtitles = (torrent as any).subtitles;
  }
  if (typeof (torrent as any).duration === 'string' && (torrent as any).duration.trim()) {
    stream.duration = (torrent as any).duration.trim();
  }
  if (typeof (torrent as any).classification === 'string' && (torrent as any).classification.trim()) {
    stream.classification = (torrent as any).classification.trim();
  }
  if (typeof (torrent as any).context === 'string' && (torrent as any).context.trim()) {
    stream.contextString = (torrent as any).context.trim();
  }

  const similarity = this.parser.toNumber((torrent as Record<string, unknown>).similarity);
  if (similarity !== undefined && similarity > 0) {
    stream.similarity = similarity;
  }

  const episodeFile = unsizedEpisode || this.isPackWithoutFiles(torrent, context);
  if (episodeFile) stream.packSize = true;
  if (episodeFile || !selectedFile?.size) {
    unsizedStreams.set(stream, {
      builder: this,
      torrent,
      fallbackTitle,
      context,
      episodeFile,
      indexerFilePath: unsizedEpisode ? selectedFileName : undefined,
    });
  }

  return stream;
}

  /** A resolução do nome da página, quando ela fala de uma só. */
  private pageQuality(torrent: TorrentLike): string | undefined {
    const page = (torrent as Record<string, unknown>).original_title;
    if (typeof page !== 'string') return undefined;
    const found = new Set([...page.matchAll(/2160p|1440p|1080p|720p|480p|4k/gi)].map((match) => normalizeQuality(match[0])));
    return found.size === 1 ? [...found][0] : undefined;
  }

  hasTotalSize(torrent: TorrentLike): boolean {
    return (this.parser.extractSize(torrent) ?? 0) > 0;
  }

  /** O total que o site deu bate com o do debrid. */
  hasAboutSize(torrent: TorrentLike, bytes: number): boolean {
    return Math.abs((this.parser.extractSize(torrent) ?? 0) - bytes) <= bytes * SIZE_TOLERANCE;
  }

  private isMultiVideo(torrent: TorrentLike): boolean {
    return this.parser.extractFilesFromTorrent(torrent).filter((file) => isVideoFile(file.path)).length > 1;
  }

  /** Pedido de episódio atendido por um torrent de vários episódios, sem files[] do indexer. */
  private isPackWithoutFiles(torrent: TorrentLike, context: MatchContext): boolean {
    const { season, episode } = context.parsed;
    if (context.type.toLowerCase() === 'movie' || season === undefined || !episode) return false;
    if (this.parser.extractFilesFromTorrent(torrent).length > 0) return false;
    return this.parser.looksLikeSeasonPack(torrent, context) || (this.parser.extractEpisodeList(torrent)?.length ?? 0) > 1;
  }

  /** O arquivo do episódio na lista do debrid, se ela disser o tamanho dele. */
  findEpisodeFile(files: DebridFile[], unsized: UnsizedTorrent): DebridFile | undefined {
    const { torrent, context, indexerFilePath } = unsized;
    const file = indexerFilePath
      ? findFileByName(files, indexerFilePath)
      : selectBestFile(files, describeFile, this.fileSelectionContext(torrent, context));
    return file?.size !== undefined && file.size >= MIN_VIDEO_BYTES ? file : undefined;
  }

  selectBestTorrentFile(torrent: TorrentLike, context: MatchContext): IndexedTorrentFile | undefined {
    const files = this.parser.extractFilesFromTorrent(torrent);
    if (files.length === 0) {
      return undefined;
    }

    // Mesma regra e mesmo contexto que o TorBox e o RD usam no play (ver
    // file-selection.ts), para o fileIdx mostrado ser o arquivo que toca.
    const best = selectBestFile(files, describeFile, this.fileSelectionContext(torrent, context));

    // Melhor arquivo pequeno demais: propaganda ou NFO, sem fileIdx
    if (best && best.size !== undefined && best.size < MIN_VIDEO_BYTES) {
      return undefined;
    }

    return best;
  }

  /** O título pedido no idioma em que o torrent o escreve; os arquivos dele costumam seguir. */
  private requestedTitle(torrent: TorrentLike, context: MatchContext): string | undefined {
    const names = this.parser.ownNames(torrent);
    return context.targetTitles.find((title) => names.some((name) => mentionsTitle(name, title))) ?? context.targetTitles[0];
  }

  private fileSelectionContext(torrent: TorrentLike, context: MatchContext): StreamContext {
    const episodeList = this.parser.extractEpisodeList(torrent);
    const isMovie = context.type.toLowerCase() === 'movie';
    return {
      type: context.type,
      title: isMovie ? this.requestedTitle(torrent, context) : undefined,
      season: context.parsed.season,
      episode: context.parsed.episode,
      absoluteEpisode: runningEpisode(context),
      episodeTitle: context.episodeTitle,
      year: isMovie
        ? context.releaseYear ?? this.parser.extractYear(torrent)
        : this.parser.extractYear(torrent) ?? context.releaseYear,
      episodeList: episodeList && episodeList.length > 0 ? episodeList : undefined,
    };
  }
}
