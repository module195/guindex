/**
 * Source Models
 */
export interface StreamContext {
  type?: string;
  season?: number;
  episode?: number;
  episodeTitle?: string;
  title?: string;
  year?: number;
  episodeList?: number[];
  /** Número corrido do episódio na série (anime), quando difere do número na temporada */
  absoluteEpisode?: number;
}
export interface SourceStream {
  cached?: boolean;
  /** O torrent já está na conta do debrid do usuário (biblioteca TorBox) */
  inLibrary?: boolean;
  name?: string;
  title?: string;
  description?: string;
  fileName?: string;
  /** Nome cru do arquivo (ou do release, sem lista de arquivos), com extensão; vai para behaviorHints.filename */
  rawFileName?: string;
  /** Nome do torrent quando o stream é um arquivo dentro dele */
  folderName?: string;
  /** Tamanho total do torrent em bytes quando o stream é um arquivo dentro dele */
  folderSize?: number;
  /** Data de publicação no indexador (ISO 8601) */
  publishDate?: string;
  detailUrl?: string;
  languages?: string[];
  source?: string;
  /** Indexer slug that produced this result (e.g. 'torrent-dos-filmes') */
  indexer?: string;
  /** Nome legível do indexador (e.g. 'Torrent dos Filmes'); vai para behaviorHints.indexer */
  indexerLabel?: string;
  /** Marca de idioma ("PT-BR", "Subs") anexada só ao behaviorHints.filename */
  filenameLanguageTag?: string;
  /** Duração do vídeo em segundos; vai para behaviorHints.duration */
  durationSeconds?: number;
  url?: string;
  /** Link de um addon de link direto: toca do servidor dele, sem passar pelo debrid */
  direct?: boolean;
  /** O player precisa de transcodificação/streaming server (behaviorHints do addon) */
  notWebReady?: boolean;
  magnet?: string;
  infoHash?: string;
  /** Trackers do release (os do magnet e os que o indexer listou) */
  trackers?: string[];
  fileIdx?: number;
  size?: number;
  seeders?: number;
  quality?: string;
  /** Gravação de cinema (CAM, TS): a resolução do nome não vale para a imagem */
  cam?: boolean;
  /** Vídeo 3D (HSBS, HOU): numa TV comum aparecem duas imagens */
  is3d?: boolean;
  /** Legendado e sem áudio em português, pelo nome do release ou da página */
  subtitled?: boolean;
  /** O nome não garante o episódio pedido ("Dragon Ball Z - Saga de Freeza") */
  uncertainEpisode?: boolean;
  /** Episódios que o torrent junta num arquivo ou num pacote pequeno ("S03E01-02-03") */
  coveredEpisodes?: number[];
  /** Número corrido do episódio pedido, sem reiniciar por temporada (anime) */
  absoluteEpisode?: number;
  /** A lista de arquivos do debrid prova que o episódio pedido não está no torrent */
  lacksEpisode?: boolean;
  /** O tamanho é o do pack inteiro, não o do episódio */
  packSize?: boolean;
  releaseGroup?: string;
  context?: StreamContext;
  /** Pacote sem a lista de arquivos: o episódio pedido é escolhido ao tocar */
  opensEpisode?: boolean;
  /** Obra em que o português é o idioma original */
  originalPortuguese?: boolean;
  similarity?: number;
  
  // Extended Metadata from Torrent Indexer API
  videoQuality?: string;
  audioQuality?: string;
  genres?: string[];
  subtitles?: string[];
  duration?: string;
  classification?: string;
  contextString?: string;
}
