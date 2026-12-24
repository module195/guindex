import type { SourceStream, StreamContext } from '../models/source-model.js';
import { magnetInfoHash, normalizeBtih } from '../utils/btih.js';
import { filenameLanguageTag } from './audio-language.js';
import { MIN_VIDEO_BYTES, selectBestFile } from './file-selection.js';
import type { TorboxTorrent } from './torbox-client.js';
import { LIBRARY_INDEXER_LABEL } from './torbox-library.js';
import type { IndexerCatalogClient } from './torrent-indexer-catalog.js';
import {
  MAX_COLLECT_PER_SOURCE,
  logReq,
  type TorrentLike,
  type IndexedTorrentFile,
  type MatchContext,
} from './torrent-indexer-shared.js';
import { normalizeQuality, type TorrentParser } from './torrent-parser.js';

/** Teto de streams novos vindos só da conta, por pedido */
const MAX_LIBRARY_STREAMS = 20;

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

/** Monta os SourceStream a partir dos torrents: filtro, dedup, tetos e metadados. */
export class TorrentStreamBuilder {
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
      const stream = this.mapTorrentToStream(torrent, fallbackTitle, context);
      if (!stream) continue;

      const dedupeKey = this.parser.getDedupeKey(stream);
      if (dedupeKey && seen.has(dedupeKey)) continue;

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
      if (dedupeKey) seen.add(dedupeKey);

      if (streams.length >= maxStreams) break;
    }

    return streams;
  }

  /**
   * Junta a biblioteca TorBox aos streams da busca. Hash que a busca já trouxe
   * ganha o selo de cacheado e "na conta"; torrent da conta que casa com o título
   * e a busca não achou vira stream novo, pelo mesmo filtro e montagem dos
   * resultados do indexer. O play reaproveita o torrent da conta (sem createtorrent).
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
    const libraryHashes = new Set(items.map((item) => item.hash.toLowerCase()));
    const foundHashes = new Set<string>();
    let marked = 0;
    for (const stream of streams) {
      const hash = stream.infoHash?.toLowerCase();
      if (!hash) continue;
      foundHashes.add(hash);
      if (libraryHashes.has(hash)) {
        stream.cached = true;
        stream.inLibrary = true;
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

    const rawTitle = this.parser.extractTitle(torrent) || fallbackTitle || `${this.name} Torrent`;
    const detailUrl = this.parser.extractDetailUrl(torrent);

    const sourceLabel =
      this.parser.extractSourceDomain(torrent) ||
      this.parser.extractIndexerName(torrent) ||
      this.parser.titleize(this.name);

    const selectedFile = this.selectBestTorrentFile(torrent, context);
    const selectedFileName = selectedFile?.path;
    const fileIdx = selectedFile?.originalIndex;

    let displayTitle: string;
    if (selectedFileName) {
      const basename = selectedFileName.replace(/^.*[\\/]/, '');
      displayTitle = this.parser.cleanIndexerTitle(basename);
    } else {
      displayTitle = this.parser.cleanIndexerTitle(this.parser.buildDisplayTitle(torrent, rawTitle));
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
      this.parser.inferQualityFromTitle(rawTitle);
    const quality = normalizeQuality(rawQuality);
    const releaseGroup =
      (torrent as Record<string, unknown>).releaseGroup ||
      (torrent as Record<string, unknown>).group ||
      (torrent as Record<string, unknown>).uploader ||
      (torrent as Record<string, unknown>).source;

    const audioLine = this.parser.formatAudioLine(torrent);
    const languages = this.parser.extractAudioLanguages(torrent);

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
  const indexerLabel = (indexerSlug && this.catalog.indexerLabel(indexerSlug)) || sourceLabel;

  const stream: SourceStream = {
    name: nameLines.join('\n'),
    title: titleLines.join('\n'),
    fileName: this.parser.buildStreamFileName(selectedFileName, rawTitle, displayTitle, torrent),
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
  const releaseName = this.parser.extractReleaseName(torrent, magnet);
  const rawFileName = selectedFileName ? selectedFileName.replace(/^.*[\\/]/, '') : releaseName;
  if (rawFileName) {
    stream.rawFileName = rawFileName;
  }
  // Pasta só existe quando o stream é um arquivo dentro do torrent.
  if (selectedFile) {
    if (releaseName && releaseName !== rawFileName) {
      stream.folderName = releaseName;
    }
    if (typeof totalSize === 'number' && totalSize > 0) {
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

  if (rawFileName) {
    const record = torrent as Record<string, unknown>;
    const hints = [record.title, record.original_title].filter((value): value is string => typeof value === 'string');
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
    // Nome sintético só para exibição do episódio
    if (!selectedFileName) {
      const sPad = String(context.parsed.season).padStart(2, '0');
      const ePad = String(context.parsed.episode).padStart(2, '0');
      const cleanTitle = this.parser.cleanIndexerTitle(rawTitle);
      stream.fileName = `${cleanTitle}/S${sPad}E${ePad}.mkv`;
    }
  }

  if (size !== undefined) {
    stream.size = size;
  }

  // O runtime do Cinemeta é o do filme ou de um episódio: só vale para um arquivo
  // só, nunca para um pack inteiro (o bitrate sairia multiplicado pelos episódios).
  if (
    context.runtimeSeconds !== undefined &&
    (context.type.toLowerCase() === 'movie' || Boolean(selectedFile))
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

  if (context.episodeTitle) {
    streamContext.episodeTitle = context.episodeTitle;
  }

  if (displayTitle) {
    streamContext.title = displayTitle;
  }

  const combinedYear = releaseYear ?? context.releaseYear;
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
  } else {
    const matchVq = rawTitle.match(/\b(10|9|8)[^a-z0-9]/i);
    if (matchVq) stream.videoQuality = matchVq[1];
  }

  if (typeof (torrent as any).audio_quality === 'string' && (torrent as any).audio_quality.trim()) {
    stream.audioQuality = (torrent as any).audio_quality.trim();
  } else {
    const matchAq = rawTitle.match(/\baudio\s?(10|9|8)\b/i);
    if (matchAq) stream.audioQuality = matchAq[1];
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

  return stream;
}

  selectBestTorrentFile(torrent: TorrentLike, context: MatchContext): IndexedTorrentFile | undefined {
    const files = this.parser.extractFilesFromTorrent(torrent);
    if (files.length === 0) {
      return undefined;
    }

    // Mesma regra e mesmo contexto que o TorBox e o RD usam no play (ver
    // file-selection.ts), para o fileIdx mostrado ser o arquivo que toca.
    const episodeList = this.parser.extractEpisodeList(torrent);
    const best = selectBestFile(
      files,
      (file) => ({ path: file.path, bytes: file.size ?? 0 }),
      {
        type: context.type,
        season: context.parsed.season,
        episode: context.parsed.episode,
        episodeTitle: context.episodeTitle,
        year: this.parser.extractYear(torrent) ?? context.releaseYear,
        episodeList: episodeList && episodeList.length > 0 ? episodeList : undefined,
      }
    );

    // Melhor arquivo pequeno demais: propaganda ou NFO, sem fileIdx
    if (best && best.size !== undefined && best.size < MIN_VIDEO_BYTES) {
      return undefined;
    }

    return best;
  }
}
