/**
 * Ordem da lista do /stream. O Stremio mostra os streams como chegam, e quase todo
 * mundo toca o primeiro: no topo ficam os que tocam na hora, em português e com
 * imagem de verdade. Antes a ordem era só o tamanho, e um CAM de 9 GB, um 3D ou um
 * release sem áudio em português saía na frente do dublado.
 */

import type { SourceStream } from '../models/source-model.js';
import type { StremioStream } from '../models/stream-model.js';

export interface OrderedStream {
  source: SourceStream;
  meta: StremioStream;
}

const RESOLUTION_RANK: Record<string, number> = {
  '4k': 6, '2160p': 6, '1440p': 5, '1080p': 4, '720p': 3, '576p': 2, '480p': 2, '360p': 1, '240p': 1,
};

/** Dublado, depois idioma desconhecido, depois os que com certeza não têm português. */
function audioRank(languages: string[] | undefined): number {
  if (!languages || languages.length === 0) return 1;
  return languages.includes('Portuguese') ? 2 : 0;
}

/**
 * Chaves em ordem de importância; a maior ganha. O CAM, o 3D e o que talvez nem seja o
 * episódio vão para o fim, mesmo tocando na hora. Entre os que prestam, primeiro os
 * prontos, depois o idioma, depois a alta definição: um torrent 720p não passa na frente
 * de um link direto 1080p, mas na mesma faixa o torrent ganha.
 */
function sortKeys(entry: OrderedStream, ready: number): number[] {
  const { source, meta } = entry;
  const resolution = RESOLUTION_RANK[(source.quality ?? '').toLowerCase()] ?? 0;
  return [
    source.cam || source.is3d || source.uncertainEpisode ? 0 : 1,
    ready,
    audioRank(meta.languages),
    resolution >= RESOLUTION_RANK['1080p']! ? 1 : 0,
    source.direct ? 0 : 1,
    resolution,
    // Fora do debrid, torrent sem ninguém semeando não baixa
    playsNow(entry) || source.seeders !== 0 ? 1 : 0,
    meta.behaviorHints?.videoSize ?? 0,
  ];
}

/** Toca sem baixar nada: está no debrid, ou é link direto. */
function playsNow({ source, meta }: OrderedStream): boolean {
  return Boolean(source.direct || meta.behaviorHints?.realDebridReady || meta.behaviorHints?.torboxReady);
}

/**
 * Ordena os streams. `directCounts` diz se o link direto sobe junto dos prontos:
 * vale no TorBox, que marca o que falta baixar. No Real-Debrid e sem debrid quase
 * nada vem marcado como pronto, e os links diretos tomariam o topo inteiro: ali eles
 * entram no meio dos torrents, pelo idioma e pela resolução.
 */
export function orderStreams(streams: OrderedStream[], directCounts: boolean): OrderedStream[] {
  const ready = (entry: OrderedStream) => (playsNow(entry) && (directCounts || !entry.source.direct) ? 1 : 0);
  return streams
    .map((entry) => ({ entry, keys: sortKeys(entry, ready(entry)) }))
    .sort((a, b) => {
      const index = a.keys.findIndex((key, i) => key !== b.keys[i]);
      return index < 0 ? 0 : b.keys[index]! - a.keys[index]!;
    })
    .map(({ entry }) => entry);
}

/** Cópias do mesmo vídeo por link direto: a primeira e uma reserva. */
const MAX_DIRECT_COPIES = 2;

/**
 * O addon de link direto lista o mesmo arquivo em cada servidor dele, e a tela
 * enchia de linhas iguais. Mesma qualidade, tamanho e idioma é o mesmo vídeo: ficam
 * duas, para a segunda servir se o servidor da primeira cair. Sem tamanho não dá
 * para saber, e todas ficam.
 */
export function limitDirectCopies(streams: SourceStream[]): SourceStream[] {
  const copies = new Map<string, number>();
  return streams.filter((stream) => {
    if (!stream.direct || !stream.size) return true;
    const key = [stream.quality ?? '', stream.size, [...(stream.languages ?? [])].sort().join(',')].join('|');
    const count = (copies.get(key) ?? 0) + 1;
    copies.set(key, count);
    return count <= MAX_DIRECT_COPIES;
  });
}
