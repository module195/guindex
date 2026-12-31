import { parseNonNegativeInt, parsePositiveInt } from '../utils/env.js';
import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Tipos, configuração por env e helpers partilhados pelo provider do torrent-indexer
 * e pelo TorrentParser.
 */

export interface ParsedIdInfo {
  imdbId?: string;
  query?: string;
  season?: number;
  episode?: number;
}

export interface CinemetaVideo {
  season?: number | string;
  episode?: number | string;
  title?: string;
  name?: string;
  released?: string;
}

export interface CinemetaMeta {
  id?: string;
  name?: string;
  title?: string;
  originalTitle?: string;
  year?: number;
  releaseInfo?: string;
  aliases?: string[];
  alternativeTitles?: string[];
  alternative_titles?: string[];
  aka?: string[];
  videos?: CinemetaVideo[];
  translations?: Record<string, unknown>;
  infos?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Typed shape of a torrent result from the indexer API.
 * Both /search (Meilisearch) and /indexers/{name} return this shape.
 * Fields are optional because different sources may omit some of them.
 */
export interface TorrentResult {
  title?: string;
  original_title?: string;
  details?: string;
  year?: string | number;
  imdb?: string;
  audio?: string[];
  magnet_link?: string;
  date?: string;
  info_hash?: string;
  trackers?: string[] | null;
  size?: string | number;
  leech_count?: number;
  seed_count?: number;
  similarity?: number;
  /** Present on /indexers results but NOT on /search results */
  indexer?: string;
  indexerName?: string;
  indexer_name?: string;
  source?: string;
  provider?: string;
  origin?: string;
  site?: string;
  /** File list for multi-file torrents */
  files?: Array<{
    path?: string;
    name?: string;
    size?: number | string;
    length?: number;
    index?: number;
  }>;
  [key: string]: unknown;
}

/**
 * Keep the loose alias so the 200+ existing method signatures don't break.
 * New code should prefer TorrentResult for field access.
 */
export type TorrentLike = TorrentResult & Record<string, unknown>;

export interface IndexedTorrentFile {
  path: string;
  size?: number;
  originalIndex: number;
}

/** One entry of "indexers" in the torrent-indexer's /sources?v=2. */
export interface IndexerCapability {
  name: string;
  /** Nome para pessoas (v=2, torrent-indexer de 2026-12 em diante) */
  label?: string;
  /** URL base do site que o indexer raspa (v=2, idem) */
  site?: string;
  /** undefined = unknown (old /sources without v=2): try every query */
  supportsText?: boolean;
  supportsImdb?: boolean;
  healthy: boolean;
  /** primary | secondary | reserve (v=2); undefined = unknown */
  tier?: string;
  /** Median latency the torrent-indexer measured; seeds ordering before local history exists */
  p50Ms?: number;
}

export interface IndexerCatalog {
  ts: number;
  indexers: IndexerCapability[];
  /** /indexers/multi is available; undefined = unknown (try it once) */
  multi?: boolean;
}

/** One entry of "calls" in the /indexers/multi response. */
export interface MultiCall {
  indexer?: string;
  q?: string;
  state?: string; // ok | error | skipped | timeout | background
  status?: number;
  count?: number;
  duration_ms?: number;
  cache?: string;
  // timeout + not_started: ficou na fila, não rodou
  // background + settle: o multi respondeu sem esperar por ela (duration_ms 0: ainda na fila)
  reason?: string;
}

export interface SearchCacheEntry {
  ts: number;
  data: TorrentLike[];
}

export interface LocalizedTitleCacheEntry {
  ts: number;
  titles: string[];
  /** Consulta falhou (timeout, rede, HTTP fora de 2xx): vale o TTL curto. */
  failed?: boolean;
}

export interface IndexerFailureState {
  consecutiveFailures: number;
  cooldownUntil: number;
}

export interface IndexerPerformanceEntry {
  avgMs: number;
  samples: number;
  hits: number;
  emptyHits: number;
  lastDurationMs: number;
  lastSeenAt: number;
}

export const normalizeIndexerValue = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_-]+/g, '');

export const parseCsvSet = (value: string | undefined, defaults: string[] = []): Set<string> => {
  const raw = value ?? defaults.join(',');
  const out = new Set<string>();
  for (const item of raw.split(',')) {
    const normalized = normalizeIndexerValue(item);
    if (normalized) {
      out.add(normalized);
    }
  }
  return out;
};


export const MAX_STREAMS = 240;
export const MAX_TEXT_QUERIES = 12;
export const MAX_COLLECT_PER_SOURCE = parsePositiveInt(
  process.env.TORRENT_INDEXER_COLLECT_PER_SOURCE,
  40,
);
// Quantidade de queries extras (além do mid-path) aquecidas em background.
// 0 = desligado (comportamento original).
export const WARM_EXTRA_QUERIES = parseNonNegativeInt(
  process.env.TORRENT_INDEXER_WARM_EXTRA_QUERIES,
  0,
);
// Orçamento do pedido inteiro, desde a chegada: busca + consulta de cache do debrid.
// Fica 1 s abaixo dos 9 s que o AIOStreams dá ao GuIndex, para a rede e o túnel.
export const REQUEST_BUDGET_MS = parsePositiveInt(process.env.TORRENT_INDEXER_REQUEST_BUDGET_MS, 8000);
// Quanto esperar por Cinemeta/TMDB antes de buscar só com o IMDb e os títulos que já
// chegaram; a consulta segue em segundo plano e enche o cache para o próximo pedido.
export const META_BUDGET_MS = parsePositiveInt(process.env.TORRENT_INDEXER_META_BUDGET_MS, 1500);
// Reserva, dentro do orçamento, para a consulta de cache do debrid depois da busca.
// O /stream espera por ela até o fim do orçamento, não só por essa reserva.
export const DEBRID_MARGIN_MS = parseNonNegativeInt(process.env.TORRENT_INDEXER_DEBRID_MARGIN_MS, 1500);
// Teto opcional dessa espera, para responder mais cedo com o debrid lento (sem
// selo); `0` não espera. Sem ele, o /stream espera até o fim do orçamento.
export const DEBRID_MAX_WAIT_MS = process.env.TORRENT_INDEXER_DEBRID_MAX_WAIT_MS?.trim()
  ? parseNonNegativeInt(process.env.TORRENT_INDEXER_DEBRID_MAX_WAIT_MS, Infinity)
  : Infinity;
// Espera do /stream pela lista de arquivos dos packs em cache, contada depois do
// selo e sempre dentro da espera pelo debrid. 0 não espera por ela.
export const TORBOX_FILE_LIST_MAX_WAIT_MS = parseNonNegativeInt(process.env.TORBOX_FILE_LIST_MAX_WAIT_MS, 1500);
// Fase 1: quantas queries vão ao Meilisearch (uma chamada /search por query, em paralelo).
export const MAX_CACHE_QUERIES = parsePositiveInt(process.env.TORRENT_INDEXER_CACHE_MAX_QUERIES, 8);
export const CACHE_TIMEOUT_MS = parsePositiveInt(process.env.TORRENT_INDEXER_CACHE_TIMEOUT_MS, 3000);
// Fase 2: com cache suficiente, quanto ainda esperar pelo multi antes de responder.
// A Fase 1 decide pelas primeiras queries do Meilisearch (IMDb e título); as
// outras entram se chegarem até CACHE_EXTRA_GRACE_MS depois delas.
export const CACHE_PRIMARY_QUERIES = parsePositiveInt(process.env.TORRENT_INDEXER_CACHE_PRIMARY_QUERIES, 2);
export const CACHE_EXTRA_GRACE_MS = parseNonNegativeInt(process.env.TORRENT_INDEXER_CACHE_EXTRA_GRACE_MS, 300);
// Títulos que chegam depois do META_BUDGET disparam as buscas por texto se
// sobrar pelo menos isto do prazo da busca.
export const LATE_TEXT_MIN_MS = parsePositiveInt(process.env.TORRENT_INDEXER_LATE_TEXT_MIN_MS, 800);
export const MULTI_GRACE_MS = parseNonNegativeInt(process.env.TORRENT_INDEXER_MULTI_GRACE_MS, 500);
// Fase 2: cache suficiente mas sem nenhum 4K. O dump do betor traz muito 1080p e o
// 4K costuma vir só do multi, que raspa em tempo real; vale esperar mais por ele.
export const MULTI_GRACE_NO_4K_MS = parseNonNegativeInt(process.env.TORRENT_INDEXER_MULTI_GRACE_NO_4K_MS, 1500);
// Fase 3: tempo mínimo restante para valer a pena e máximo de queries.
export const PHASE3_MIN_MS = parsePositiveInt(process.env.TORRENT_INDEXER_PHASE3_MIN_MS, 1500);
// Folga além do PHASE3_MIN_MS ao cortar a espera do multi com o cache vazio,
// para a Fase 3 não ficar de fora por poucos ms.
export const PHASE3_RESERVE_SLACK_MS = 100;
export const PHASE3_MAX_QUERIES = parsePositiveInt(process.env.TORRENT_INDEXER_PHASE3_MAX_QUERIES, 3);
// Fase 2: folga para a resposta do multi voltar (rede + JSON) antes do corte
// da espera com o cache vazio. O deadline_ms enviado é o orçamento menos
// PHASE3_MIN_MS, a folga da Fase 3 e esta margem.
/** Teto de bytes por resposta do torrent-indexer (catálogo, multi, indexer, /search). */
export const TI_MAX_BODY_BYTES = parsePositiveInt(process.env.TORRENT_INDEXER_MAX_BODY_BYTES, 8 * 1024 * 1024);
export const MULTI_RTT_MARGIN_MS = parseNonNegativeInt(process.env.TORRENT_INDEXER_MULTI_RTT_MARGIN_MS, 300);
// settle_ms do multi: a partir daqui, se já há torrent e falta um site só, o
// torrent-indexer responde sem ele. O padrão fica acima dos ~2,5 s que os sites
// principais levam sem cache. 0 não manda o parâmetro.
export const MULTI_SETTLE_MS = parseNonNegativeInt(process.env.TORRENT_INDEXER_MULTI_SETTLE_MS, 3000);
// Prazo da continuação: a chamada em segundo plano que busca o site cortado.
export const MULTI_FOLLOWUP_DEADLINE_MS = parsePositiveInt(process.env.TORRENT_INDEXER_MULTI_FOLLOWUP_DEADLINE_MS, 15_000);
export const IMDB_QUERY_REGEX = /^tt\d+$/i;
// Sinais fortes de série, com fronteira de palavra. Fica de fora o que aparece em
// nome de filme: "DTS5.1", "1920x1080", "Filme Completo", "Pack", "Collection",
// "Episódio IV", "A Série Divergente".
export const STRONG_EPISODE_REGEX =
  /\b(?:S\d{1,2}\s?E\d{1,3}|S\d{1,2}\b(?!\.\d)|\d{1,2}x\d{1,3}(?![\dp])|temporadas?\b|seasons?\b|epis[oó]dios?\s*\d|episodes?\s*\d|cap[ií]tulos?\s*\d|mini[\s-]?s+[eé]ries?|s[eé]rie\s+completa|complete\s+series|\d{1,2}[ªºa]\s*temp)/i;

export interface MatchContext {
  parsed: ParsedIdInfo;
  type: string;
  targetTitles: string[];
  /** Outros IMDb da mesma série no Cinemeta (cadastro duplicado); valem como o pedido */
  imdbAliases?: string[];
  releaseYear?: number;
  episodeTitle?: string;
  /** Posição do episódio na série inteira (1 = T1E1), a numeração dos animes ("One Piece - 809") */
  absoluteEpisode?: number;
  /** Ano em que a temporada pedida estreou, pelo Cinemeta */
  seasonYear?: number;
  /** Ano do último episódio de uma série que já acabou */
  seriesEndYear?: number;
  /** Estreia do episódio pedido, quando ela ainda está a mais de um dia */
  unairedAt?: Date;
  /** Ano de estreia do episódio pedido; os especiais (temporada 0) só têm isso no nome */
  episodeYear?: number;
  /** Os títulos incluem o português do TMDB: dá para confiar que um nome sem nenhum deles é outra obra */
  localizedTitles?: boolean;
  /** Idioma original pelo país do Cinemeta ("Korean"); "Portuguese" para obra brasileira */
  originalLanguage?: string;
  /** Duração do título em segundos (runtime do Cinemeta); vai para behaviorHints.duration */
  runtimeSeconds?: number;
  reqId?: string;
  logName?: string;
}

export function logReq(context: MatchContext | undefined, message: string) {
  const ts = new Date().toISOString();
  const req = context?.reqId ? `[Req: ${context.reqId}]` : '';
  const name = context?.logName ? `[${context.logName}]` : '';
  console.info(`[${ts}] [GuIndex] ${req} ${name} ${message}`.replace(/\s+/g, ' '));
}

// Aviso de que o multi terminou depois da resposta e trouxe streams que ela não
// tinha (`hashes`, quando se sabe). Quem guarda a resposta (o cache do /stream)
// descarta a versão que não os tem.
type LateResultsListener = (type: string, id: string, hashes?: string[]) => void;
const lateResultsListeners = new Set<LateResultsListener>();

export function onLateResults(listener: LateResultsListener): () => void {
  lateResultsListeners.add(listener);
  return () => lateResultsListeners.delete(listener);
}

// Multi ainda rodando depois da resposta, por título: o que sai agora pode
// mudar quando ele terminar.
const lateResultsPending = new Map<string, number>();

/** Marca o multi do título como pendente; a função devolvida desmarca. */
export function markLateResultsPending(type: string, id: string): () => void {
  const key = `${type}|${id}`;
  lateResultsPending.set(key, (lateResultsPending.get(key) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const left = (lateResultsPending.get(key) ?? 1) - 1;
    if (left > 0) lateResultsPending.set(key, left);
    else lateResultsPending.delete(key);
  };
}

export function isLateResultsPending(type: string, id: string): boolean {
  return lateResultsPending.has(`${type}|${id}`);
}

export function notifyLateResults(type: string, id: string, hashes?: string[]): void {
  for (const listener of lateResultsListeners) {
    try {
      listener(type, id, hashes);
    } catch (error) {
      // Um ouvinte com erro não impede os outros
      console.error(`[GuIndex] aviso de resultado atrasado falhou (${type}/${id}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

// Busca incompleta: upstream falhou, deu timeout, um indexer elegível ficou de
// fora pelo cooldown, o orçamento cortou uma fase ou a busca saiu sem títulos.
// Os erros viram lista vazia no caminho, então quem decide se um "nenhum
// resultado" é de verdade (o cache negativo do /stream) pergunta se houve
// problema naquele pedido. O sinal é por pedido (AsyncLocalStorage): antes era
// um horário global, e um indexer no cooldown ou a falha de outro título
// desligava o cache negativo de todos. Chamado fora de um pedido (aquecimento,
// testes), cai no horário global.
// O motivo vai no header X-GuIndex-Search do /stream.
export type SearchGap =
  | 'addon' | 'cinemeta' | 'cooldown' | 'deadline' | 'error' | 'indexer'
  | 'library' | 'multi' | 'search' | 'search_extra' | 'sources' | 'tmdb';
/** As falhas que podem ter escondido torrents. As outras só tiram um detalhe da resposta. */
export const SERIOUS_GAPS: ReadonlySet<SearchGap> = new Set(['cooldown', 'deadline', 'error', 'indexer', 'multi', 'search', 'sources']);
interface SearchHealth {
  gaps: Set<SearchGap>;
  unairedAt?: Date;
}
const searchHealth = new AsyncLocalStorage<SearchHealth>();

export function noteIncompleteSearch(gap: SearchGap): void {
  searchHealth.getStore()?.gaps.add(gap);
}

/** O episódio pedido ainda não estreou: o vazio dele tem explicação, e não é falha. */
export function noteUnaired(date: Date): void {
  const health = searchHealth.getStore();
  if (health) health.unairedAt = date;
}

/**
 * Roda `fn` com um sinal de busca incompleta próprio. Tudo o que `fn` dispara,
 * inclusive em segundo plano, marca esse sinal, e não o dos outros pedidos.
 */
export function runWithSearchHealth<T>(fn: () => Promise<T>): {
  done: Promise<T>;
  incomplete: () => boolean;
  gaps: () => SearchGap[];
  unairedAt: () => Date | undefined;
} {
  const health: SearchHealth = { gaps: new Set() };
  return {
    done: searchHealth.run(health, fn),
    incomplete: () => health.gaps.size > 0,
    gaps: () => [...health.gaps].sort(),
    unairedAt: () => health.unairedAt,
  };
}

