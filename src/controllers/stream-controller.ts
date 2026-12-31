/**
 * Stream Controller
 */

import type { StremioStream, StreamRequest, StreamResponse } from '../models/stream-model.js';
import { parseNonNegativeInt } from '../utils/env.js';
import { BoundedMap } from '../utils/bounded-map.js';
import { buildResolveUrl } from '../utils/resolve-url.js';
import { btihToHex, magnetInfoHash, normalizeBtih, streamInfoHash } from '../utils/btih.js';
import type { SourceStream, StreamContext } from '../models/source-model.js';
import { DEFAULT_DEBRID_PROVIDER, type DebridProvider } from '../models/debrid-model.js';
import { debridBackend, tokensFor, type DebridBackend } from '../services/debrid.js';
import { SourceService } from '../services/source-service.js';
import { StreamService } from '../services/stream-service.js';
import { limitDirectCopies, orderStreams, type OrderedStream } from '../services/stream-order.js';
import { applyTorrentDetails, needsEpisodeSize } from '../services/torrent-indexer-streams.js';
import { ConfigService } from '../services/config-service.js';
import { nextEpisodeId } from '../services/torrent-indexer-metadata.js';
import { TorboxService } from '../services/torbox-service.js';
import { LIBRARY_ENABLED } from '../services/torbox-library.js';
import { formatSteps, withPlaybackTiming } from '../services/playback-timing.js';
import {
  DEBRID_MAX_WAIT_MS,
  REQUEST_BUDGET_MS,
  SERIOUS_GAPS,
  TORBOX_FILE_LIST_MAX_WAIT_MS,
  isLateResultsPending,
  noteIncompleteSearch,
  onLateResults,
  runWithSearchHealth,
  type SearchGap
} from '../services/torrent-indexer-shared.js';

// O orçamento do pedido (REQUEST_BUDGET_MS) é o mesmo da busca no torrent-indexer,
// contado desde a chegada do pedido; estourar o timeout do addon no AIOStreams
// descarta todos os streams do GuIndex. Depois da busca, a consulta de cache do
// debrid espera até o fim do orçamento (ou DEBRID_MAX_WAIT_MS, se definido): com
// o TorBox lento, a resposta sai sem o selo e a consulta termina em segundo plano.
// Folga, no fim do orçamento, para montar a resposta depois dessa espera.
const DEBRID_SAFETY_MS = 200;

/** Resolve `true` se a promise terminar dentro de `ms`, `false` se o prazo vencer antes. */
export async function finishesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  if (ms <= 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true as const), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Cache da resposta inteira do /stream. Dentro de STREAM_CACHE_TTL_MS a resposta
// sai do cache; depois disso, até STREAM_CACHE_STALE_MS, sai a versão antiga na
// hora e uma busca nova roda em segundo plano (stale-while-revalidate). Se a busca
// nova voltar vazia, a antiga continua valendo (stale-if-error).
const STREAM_CACHE_TTL_MS = parseNonNegativeInt(process.env.STREAM_CACHE_TTL_MS, 2 * 60 * 1000);
const STREAM_CACHE_STALE_MS = parseNonNegativeInt(process.env.STREAM_CACHE_STALE_MS, 30 * 60 * 1000);
// Cache negativo: resposta vazia de uma busca que terminou sem falha, corte de
// orçamento nem multi atrasado pendente fica guardada por pouco tempo, sem
// versão antiga para servir depois. Com qualquer falha no caminho, o vazio pode
// ser falso e continua sem cache (no-store). 0 desliga.
const STREAM_NEGATIVE_TTL_MS = Math.min(
  parseNonNegativeInt(process.env.STREAM_NEGATIVE_TTL_MS, 45 * 1000),
  STREAM_CACHE_TTL_MS
);
const STREAM_CACHE_MAX_ENTRIES = 500;
// Link de CDN já resolvido: retomar, trocar de player ou o pedido de teste do
// AIOStreams não refazem o caminho no debrid. Curto porque o link não é permanente.
const PLAYBACK_LINK_TTL_MS = parseNonNegativeInt(process.env.PLAYBACK_LINK_TTL_MS, 20 * 60 * 1000);
const PLAYBACK_LINK_CACHE_MAX = 500;

interface StreamCacheEntry {
  response: StreamResponse;
  freshUntil: number;
  staleUntil: number;
  /** Sem a checagem de cache do debrid: nasce velha, e o próximo pedido refaz em segundo plano */
  partial: boolean;
  /** Hashes que a busca achou (antes dos cortes da resposta) */
  sourceHashes?: Set<string>;
  /** Versão da biblioteca TorBox quando a busca rodou (pedidos com token TorBox) */
  libraryVersion?: number;
  /** Busca falha com quase nenhum torrent: a próxima abertura espera um pouco pela busca nova */
  thin?: boolean;
  /** Há torrents novos que ela não tem: só serve se a busca nova vier pior */
  outdated?: boolean;
}

/** Com menos torrents que isso, uma busca que falhou no caminho conta como incompleta. */
const THIN_TORRENTS = 3;
/** Quanto a reabertura de uma lista incompleta espera pela busca nova. */
const REOPEN_WAIT_MS = parseNonNegativeInt(process.env.STREAM_REOPEN_WAIT_MS, 3000);
/** Prepara a lista do próximo episódio depois de responder a de um. */
const PREFETCH_NEXT = process.env.STREAM_PREFETCH_NEXT?.trim().toLowerCase() !== 'false';
const PREFETCH_NEXT_DELAY_MS = 1500;

const torrentCount = (response: StreamResponse): number => response.streams.filter((stream) => stream.infoHash).length;

/** `have` tem todos os hashes de `need`; `null` são hashes desconhecidos. */
const hasAllHashes = (have: Set<string> | undefined, need: Set<string> | null): boolean =>
  need !== null && have !== undefined && [...need].every((hash) => have.has(hash));

/** O que monta uma resposta de novo: os streams das fontes e o debrid do pedido. */
interface ResponseSources {
  streams: SourceStream[];
  provider?: DebridProvider;
  token?: string;
  extra?: StreamRequest['extra'];
  /** Fim da consulta ao debrid, que grava cada resposta nos streams */
  settled?: Promise<unknown>;
}

/** Busca nova, cache válido, cache antigo (atualizando em segundo plano) ou vazio guardado. */
export type SearchOrigin = 'fresh' | 'cache' | 'stale' | 'negative';

export class StreamController {
  private static streamCache = new BoundedMap<string, StreamCacheEntry>(STREAM_CACHE_MAX_ENTRIES);

  // O multi terminou depois da resposta com streams novos (o 4K que o cache não
  // tinha, por exemplo): descarta a resposta guardada desse título que não os
  // tem, para que o próximo pedido, já com o Meilisearch atualizado, busque de
  // novo. A busca desse título ainda em andamento também pode não tê-los: se
  // não tiver, a resposta dela vai para quem pediu, mas não fica guardada.
  private static readonly stopLateResults = onLateResults((type, id, hashes) => {
    const prefix = `${type}|${id}|`;
    const late = hashes?.length ? new Set(hashes.map((hash) => hash.toLowerCase())) : null;
    for (const [key, entry] of [...StreamController.streamCache]) {
      if (!key.startsWith(prefix) || hasAllHashes(entry.sourceHashes, late)) continue;
      if (entry.response.streams.length === 0) StreamController.streamCache.delete(key);
      else {
        entry.outdated = true;
        // Se a busca nova falhar, é esta que sai: não pode ficar guardada no cliente
        StreamController.outdatedResponses.add(entry.response);
      }
    }
    const outdated = StreamController.outdatedRefreshes;
    for (const key of StreamController.streamRefreshInFlight.keys()) {
      if (!key.startsWith(prefix)) continue;
      const previous = outdated.get(key);
      outdated.set(key, late && previous !== null ? new Set([...(previous ?? []), ...late]) : null);
    }
    // Busca parcial esperando o debrid para substituir a completa: sem os streams
    // novos, não substitui
    for (const [key, entry] of [...StreamController.pendingReplacements]) {
      if (key.startsWith(prefix) && !hasAllHashes(entry.sourceHashes, late)) StreamController.pendingReplacements.delete(key);
    }
  });
  private static streamRefreshInFlight = new Map<string, Promise<StreamResponse>>();
  /** Buscas em andamento e os hashes que o multi atrasado trouxe depois que elas começaram */
  private static outdatedRefreshes = new Map<string, Set<string> | null>();
  /** Hashes que cada busca achou, para comparar com os do multi atrasado */
  private static sourceHashes = new WeakMap<StreamResponse, Set<string>>();
  /** Parcial que substitui a completa guardada quando a consulta ao debrid terminar */
  private static pendingReplacements = new Map<string, StreamCacheEntry>();
  /** Respostas que o multi atrasado já deixou desatualizadas ao sair */
  private static outdatedResponses = new WeakSet<StreamResponse>();
  /** hash + contexto de cada stream entregue, para reaplicar o filtro de bloqueio do RD no cache */
  private static streamOrigins = new WeakMap<StremioStream, { provider: DebridProvider; hash: string; context?: StreamContext }>();
  /** Respostas montadas sem a checagem de cache do debrid completa */
  private static partialResponses = new WeakSet<StreamResponse>();
  /** O que falhou ou ficou de fora na busca de cada resposta */
  private static searchGaps = new WeakMap<StreamResponse, SearchGap[]>();
  /** Estreia do episódio pedido, nas respostas de episódio que ainda não saiu */
  private static unairedDates = new WeakMap<StreamResponse, Date>();
  /** Vazias limpas, guardadas pelo cache negativo */
  private static negativeResponses = new WeakSet<StreamResponse>();
  /**
   * Streams de origem de cada resposta parcial, enquanto a consulta ao debrid
   * segue em segundo plano e grava as respostas neles. Quando ela termina, a
   * resposta guardada é remontada e eles são soltos.
   */
  private static pendingSources = new WeakMap<StreamResponse, ResponseSources>();


  private config = ConfigService.loadConfig();
  private readonly resolveBaseUrl = this.config.baseUrl;
  private readonly torboxStreamLimit = this.config.torboxStreamLimit;

  /** De onde saiu a resposta e o que faltou nela (header X-GuIndex-Search). */
  static searchSummary(response: StreamResponse, origin: SearchOrigin, title: { type: string; id: string }): string {
    const gaps = StreamController.searchGaps.get(response) ?? [];
    return [
      origin,
      ...(gaps.length > 0 ? [`degraded=${gaps.join(',')}`] : []),
      ...(StreamController.partialResponses.has(response) ? ['debrid=partial'] : []),
      ...(isLateResultsPending(title.type, title.id) ? ['multi=pending'] : []),
    ].join('; ');
  }

  /** Estado para o /health detalhado: só contagens, sem chaves (elas levam o token). */
  static diagnostics() {
    return {
      stream_cache: StreamController.streamCache.size,
      searches_in_flight: StreamController.streamRefreshInFlight.size,
      resolves_in_flight: StreamController.playbackInFlight.size,
    };
  }

  async handleStreamRequest(
    args: StreamRequest,
    onOrigin: (origin: SearchOrigin) => void = () => undefined
  ): Promise<StreamResponse> {
    const response = await this.answerStreamRequest(args, onOrigin);
    this.prefetchNextEpisode(args);
    return response;
  }

  private async answerStreamRequest(args: StreamRequest, onOrigin: (origin: SearchOrigin) => void): Promise<StreamResponse> {
    onOrigin('fresh');
    if (STREAM_CACHE_TTL_MS === 0) {
      const search = runWithSearchHealth(() => this.computeStreams(args));
      const response = await search.done;
      this.noteSearch(response, search);
      return response;
    }

    const key = this.streamCacheKey(args);
    const now = Date.now();
    let cached = StreamController.streamCache.get(key);
    if (cached && !args.extra?.forceFresh && this.libraryChangedSince(args, cached)) {
      // Torrent novo pronto na conta: a resposta guardada não o tem
      console.info(`[GuIndex] 🗃️ Biblioteca TorBox mudou; refazendo a busca: ${args.type}/${args.id}`);
      StreamController.streamCache.delete(key);
      cached = undefined;
    }
    if (cached && !cached.outdated && !args.extra?.forceFresh) {
      if (cached.thin && now < cached.staleUntil && !this.confirmedLate(cached.response, args)) {
        // Quem reabre uma lista incompleta quer a completa: espera um pouco por ela
        const refresh = this.refreshStreams(key, args);
        refresh.catch(() => undefined);
        const done = await finishesWithin(refresh, REOPEN_WAIT_MS);
        const response = done ? await refresh : undefined;
        if (response && response.streams.length >= cached.response.streams.length) return response;
        onOrigin('stale');
        return this.fromCache(key, cached);
      }
      if (now < cached.freshUntil) {
        console.info(`[GuIndex] ♻️ Stream do cache: ${args.type}/${args.id}`);
        onOrigin(StreamController.negativeResponses.has(cached.response) ? 'negative' : 'cache');
        return this.withoutBlocked(cached.response);
      }
      if (now < cached.staleUntil) {
        console.info(`[GuIndex] ♻️ Stream do cache (antigo, atualizando em segundo plano): ${args.type}/${args.id}`);
        onOrigin('stale');
        void this.refreshStreams(key, args).catch((error: unknown) => {
          console.warn(`[GuIndex] atualização em segundo plano falhou (${args.type}/${args.id}): ${error instanceof Error ? error.message : String(error)}`);
        });
        return this.fromCache(key, cached);
      }
    }

    const response = await this.refreshStreams(key, args);
    if (cached && now < cached.staleUntil && (response.streams.length === 0 || this.isWorse(response, cached))) {
      console.info(`[GuIndex] ♻️ Busca nova voltou vazia ou incompleta; mantendo a resposta anterior: ${args.type}/${args.id}`);
      onOrigin('stale');
      return this.fromCache(key, cached);
    }
    return response;
  }

  /** Guarda, por resposta, o que faltou na busca dela. */
  private noteSearch(response: StreamResponse, search: { gaps: () => SearchGap[]; unairedAt: () => Date | undefined }): void {
    StreamController.searchGaps.set(response, search.gaps());
    const unairedAt = search.unairedAt();
    if (unairedAt) StreamController.unairedDates.set(response, unairedAt);
  }

  /**
   * Passa as marcas da busca para a resposta que toma o lugar de `from` (remontada com o
   * selo do debrid, ou sem um arquivo bloqueado). Sem elas, uma lista incompleta passava
   * por completa e ficava guardada no cliente.
   */
  private static inheritMarks(from: StreamResponse, to: StreamResponse): void {
    const gaps = StreamController.searchGaps.get(from);
    if (gaps) StreamController.searchGaps.set(to, gaps);
    const unairedAt = StreamController.unairedDates.get(from);
    if (unairedAt) StreamController.unairedDates.set(to, unairedAt);
    if (StreamController.outdatedResponses.has(from)) StreamController.outdatedResponses.add(to);
  }

  /** Alguma fonte de torrents falhou ou ficou de fora da busca. */
  private static searchFailed(response: StreamResponse): boolean {
    return (StreamController.searchGaps.get(response) ?? []).some((gap) => SERIOUS_GAPS.has(gap));
  }

  /** A busca falhou no caminho e quase não trouxe torrents. */
  private static isThin(response: StreamResponse): boolean {
    return torrentCount(response) < THIN_TORRENTS && StreamController.searchFailed(response);
  }

  /**
   * O que faltou por falta de tempo já terminou em segundo plano e não trouxe nada novo
   * (se trouxesse, a resposta estaria `outdated`): a lista curta é a lista mesmo.
   */
  private confirmedLate(response: StreamResponse, args: StreamRequest): boolean {
    const gaps = StreamController.searchGaps.get(response) ?? [];
    return !isLateResultsPending(args.type, args.id) && gaps.every((gap) => !SERIOUS_GAPS.has(gap) || gap === 'deadline' || gap === 'indexer');
  }

  /** Busca com falha que traz menos torrents que a resposta guardada: a guardada continua valendo. */
  private isWorse(response: StreamResponse, stored: StreamCacheEntry): boolean {
    return StreamController.searchFailed(response) && torrentCount(response) < torrentCount(stored.response);
  }

  /**
   * Linhas que explicam a lista vazia: o token recusado, o episódio que não estreou ou a
   * busca que não terminou. Sem elas, a tela vazia não diz se é para esperar ou desistir.
   */
  emptyNotices(response: StreamResponse, args: StreamRequest): StremioStream[] {
    if (response.streams.length > 0) return [];
    const selection = StreamService.resolveDebridSelection({
      query: {},
      headers: {},
      extra: args.extra,
      env: StreamController.envDebridTokens()
    });
    const notices: StremioStream[] = [];
    const provider = selection.provider ?? DEFAULT_DEBRID_PROVIDER;
    if (selection.token && debridBackend(provider).isTokenRefused(selection.token)) {
      notices.push(StreamService.refusedTokenNotice(this.publicBase(args.extra), provider, selection.token));
    }
    const unairedAt = StreamController.unairedDates.get(response);
    if (unairedAt || StreamController.searchFailed(response) || isLateResultsPending(args.type, args.id)) {
      notices.push(StreamService.emptyListNotice(args.type, args.id, { unairedAt }));
    }
    return notices;
  }

  /**
   * Quem vê um episódio costuma abrir o próximo, e a primeira busca dele levava o prazo
   * inteiro. Depois de responder, a do próximo roda em segundo plano, uma por vez e só
   * com o servidor parado, e fica no cache.
   */
  private prefetchNextEpisode(args: StreamRequest): void {
    if (!PREFETCH_NEXT || STREAM_CACHE_TTL_MS === 0 || args.type !== 'series') return;
    const nextId = nextEpisodeId(args.id);
    if (!nextId) return;
    const next: StreamRequest = { ...args, id: nextId, extra: { ...args.extra, forceFresh: undefined } };
    const key = this.streamCacheKey(next);
    const timer = setTimeout(() => {
      if (StreamController.streamRefreshInFlight.size > 0) return;
      const stored = StreamController.streamCache.get(key);
      if (stored && !stored.outdated && Date.now() < stored.staleUntil) return;
      console.info(`[GuIndex] ⏭️ Preparando o próximo episódio: ${nextId}`);
      this.refreshStreams(key, next).catch((error: unknown) => {
        console.warn(`[GuIndex] preparo do próximo episódio falhou (${nextId}): ${error instanceof Error ? error.message : String(error)}`);
      });
    }, PREFETCH_NEXT_DELAY_MS);
    timer.unref();
  }

  /** Resposta guardada; a parcial sai remontada com o que o debrid respondeu depois dela. */
  private fromCache(key: string, entry: StreamCacheEntry): StreamResponse {
    const sources = entry.partial ? StreamController.pendingSources.get(entry.response) : undefined;
    return this.withoutBlocked(sources ? this.rebuildPartial(key, entry, sources, false) : entry.response);
  }

  /**
   * Remonta a resposta parcial guardada com o que o debrid respondeu depois dela e
   * com o cache de disponibilidade do TorBox, na hora e sem consultar nada.
   * Completa, ela substitui a guardada. Com a consulta já terminada (`settled`),
   * substitui de qualquer jeito e solta os streams de origem. Uma parcial que não
   * foi guardada (`replaces` é a completa que ficou no lugar dela) só a substitui
   * completa.
   */
  private rebuildPartial(
    key: string,
    entry: StreamCacheEntry,
    sources: ResponseSources,
    settled: boolean,
    replaces: StreamCacheEntry = entry
  ): StreamResponse {
    let rebuilt: StreamResponse;
    try {
      this.applyKnownAvailability(sources);
      rebuilt = this.formatResponse(sources);
      StreamController.inheritMarks(entry.response, rebuilt);
    } catch (error) {
      console.error(`[GuIndex] Falha ao remontar a resposta guardada: ${error instanceof Error ? error.message : error}`);
      return entry.response;
    }
    const complete = !StreamController.partialResponses.has(rebuilt);
    if (settled) StreamController.pendingSources.delete(rebuilt);
    const cache = StreamController.streamCache;
    if ((complete || (settled && replaces === entry)) && cache.get(key) === replaces) {
      // A busca é de quando a parcial foi guardada; completa, vale o TTL desde então
      const storedAt = entry.staleUntil - Math.max(STREAM_CACHE_TTL_MS, STREAM_CACHE_STALE_MS);
      cache.set(key, {
        ...entry,
        response: rebuilt,
        partial: !complete,
        freshUntil: complete ? Math.max(entry.freshUntil, storedAt + STREAM_CACHE_TTL_MS) : entry.freshUntil
      });
    }
    return rebuilt;
  }

  /**
   * Cache-Control da resposta do /stream. É `private` porque os links de resolve
   * levam o token do usuário. Vazio, sem a checagem do debrid ou que o multi
   * atrasado ainda pode mudar não fica guardado no cliente: o cache do servidor
   * descarta a versão antiga, mas não alcança a cópia do cliente.
   */
  static cacheControlFor(response: StreamResponse, title?: { type: string; id: string }): string {
    if (
      StreamController.negativeResponses.has(response) &&
      !(title !== undefined && isLateResultsPending(title.type, title.id))
    ) {
      // Sem stale-while-revalidate: passado o TTL curto, o cliente pergunta de novo
      return `private, max-age=${Math.floor(STREAM_NEGATIVE_TTL_MS / 1000)}`;
    }
    if (
      STREAM_CACHE_TTL_MS === 0 ||
      response.streams.length === 0 ||
      StreamController.partialResponses.has(response) ||
      StreamController.isThin(response) ||
      StreamController.outdatedResponses.has(response) ||
      (title !== undefined && isLateResultsPending(title.type, title.id))
    ) {
      return 'no-store';
    }
    const maxAge = Math.floor(STREAM_CACHE_TTL_MS / 1000);
    const stale = Math.floor(Math.max(0, STREAM_CACHE_STALE_MS - STREAM_CACHE_TTL_MS) / 1000);
    return `private, max-age=${maxAge}, stale-while-revalidate=${stale}, stale-if-error=${stale}`;
  }

  /** Token TorBox do pedido quando a biblioteca entra na busca. */
  private libraryToken(args: StreamRequest): string | undefined {
    if (!LIBRARY_ENABLED) return undefined;
    const selection = StreamService.resolveDebridSelection({
      query: {},
      headers: {},
      extra: args.extra,
      env: StreamController.envDebridTokens()
    });
    return selection.provider === 'torbox' ? selection.token : undefined;
  }

  /**
   * A biblioteca TorBox ganhou um torrent pronto depois da resposta guardada?
   * Compara com a última lista lida, sem esperar: com a lista da conta vencida,
   * a releitura segue em segundo plano e um torrent novo aparece no pedido
   * seguinte. Esperar por ela segurava cada hit até LIBRARY_WAIT_MS.
   */
  private libraryChangedSince(args: StreamRequest, entry: StreamCacheEntry): boolean {
    const token = this.libraryToken(args);
    if (!token) return false;
    void TorboxService.accountLibrary(token).catch((error) => {
      console.warn(`[GuIndex] 🗃️ Falha ao reler a biblioteca TorBox: ${error instanceof Error ? error.message : String(error)}`);
    });
    const version = TorboxService.accountLibraryVersion(token);
    return version !== undefined && version !== entry.libraryVersion;
  }

  private streamCacheKey(args: StreamRequest): string {
    const { type, id, extra } = args;
    const token = extra?.token ?? extra?.realdebridToken ?? extra?.torboxToken ?? '';
    return [type, id, extra?.debridProvider ?? '', token, extra?.requestBaseUrl ?? ''].join('|');
  }

  /**
   * Uma busca por chave; resultado não vazio entra no cache. Resposta sem a
   * checagem do debrid entra já velha: o próximo pedido sai dela na hora, sem
   * esperar outra busca, e a refaz em segundo plano com a disponibilidade pronta.
   * Ela não substitui uma resposta completa ainda válida, a não ser que fique
   * completa quando a consulta ao debrid terminar.
   */
  private refreshStreams(key: string, args: StreamRequest): Promise<StreamResponse> {
    const inFlight = StreamController.streamRefreshInFlight.get(key);
    if (inFlight) {
      return inFlight;
    }
    const search = runWithSearchHealth(() => this.computeStreams(args));
    const pending = search.done
      .then((response) => {
        this.noteSearch(response, search);
        const sourceHashes = StreamController.sourceHashes.get(response);
        const late = StreamController.outdatedRefreshes.get(key);
        if (late !== undefined && !hasAllHashes(sourceHashes, late)) {
          console.info(`[GuIndex] ♻️ Multi chegou durante a busca; a resposta não fica no cache: ${args.type}/${args.id}`);
          StreamController.outdatedResponses.add(response);
          return response;
        }
        if (response.streams.length === 0) {
          this.storeNegative(key, args, response, search.incomplete());
          return response;
        }
        const cache = StreamController.streamCache;
        const now = Date.now();
        const existing = cache.get(key);
        if (existing && now < existing.staleUntil && this.isWorse(response, existing)) {
          console.info(`[GuIndex] ♻️ Busca com falha trouxe menos torrents; a resposta guardada fica: ${args.type}/${args.id}`);
          return response;
        }
        const partial = StreamController.partialResponses.has(response);
        const thin = StreamController.isThin(response);
        const libraryToken = this.libraryToken(args);
        const entry: StreamCacheEntry = {
          response,
          freshUntil: partial ? now : now + STREAM_CACHE_TTL_MS,
          staleUntil: now + Math.max(STREAM_CACHE_TTL_MS, STREAM_CACHE_STALE_MS),
          partial,
          sourceHashes,
          thin,
          libraryVersion: libraryToken ? TorboxService.accountLibraryVersion(libraryToken) : undefined
        };
        // Quando a consulta ao debrid terminar, a parcial é remontada com as respostas
        const sources = partial ? StreamController.pendingSources.get(response) : undefined;
        if (partial && existing && !existing.partial && !existing.outdated && now < existing.staleUntil) {
          // A completa guardada fica até a busca nova ficar completa
          if (sources?.settled) {
            StreamController.pendingReplacements.set(key, entry);
            void sources.settled.then(() => {
              if (StreamController.pendingReplacements.get(key) !== entry) return;
              StreamController.pendingReplacements.delete(key);
              if (StreamController.streamCache.get(key) === existing) this.rebuildPartial(key, entry, sources, true, existing);
            });
          }
          return response;
        }
        cache.set(key, entry);
        void sources?.settled?.then(() => {
          if (StreamController.streamCache.get(key) === entry) this.rebuildPartial(key, entry, sources, true);
        });
        return response;
      })
      .finally(() => {
        StreamController.streamRefreshInFlight.delete(key);
        StreamController.outdatedRefreshes.delete(key);
      });
    StreamController.streamRefreshInFlight.set(key, pending);
    return pending;
  }

  /**
   * Guarda a resposta vazia por STREAM_NEGATIVE_TTL_MS só quando nada nesta busca
   * falhou ou ficou de fora (`incomplete`) e nenhum multi atrasado do título
   * está pendente. Não substitui uma resposta com streams ainda servível.
   */
  private storeNegative(key: string, args: StreamRequest, response: StreamResponse, incomplete: boolean): void {
    if (STREAM_NEGATIVE_TTL_MS === 0 || StreamController.partialResponses.has(response)) return;
    const reason = incomplete
      ? 'busca incompleta'
      : isLateResultsPending(args.type, args.id)
        ? 'multi atrasado pendente'
        : undefined;
    if (reason) {
      console.info(`[GuIndex] 🕳️ Vazio fora do cache negativo (${reason}): ${args.type}/${args.id}`);
      return;
    }
    const cache = StreamController.streamCache;
    const now = Date.now();
    const existing = cache.get(key);
    if (existing && existing.response.streams.length > 0 && now < existing.staleUntil) return;
    console.info(
      `[GuIndex] 🕳️ Vazio guardado no cache negativo por ${Math.floor(STREAM_NEGATIVE_TTL_MS / 1000)}s: ${args.type}/${args.id}`
    );
    const libraryToken = this.libraryToken(args);
    cache.set(key, {
      response,
      freshUntil: now + STREAM_NEGATIVE_TTL_MS,
      staleUntil: now + STREAM_NEGATIVE_TTL_MS,
      partial: false,
      sourceHashes: new Set(),
      libraryVersion: libraryToken ? TorboxService.accountLibraryVersion(libraryToken) : undefined
    });
    StreamController.negativeResponses.add(response);
  }

  /**
   * Corta a lista já ordenada em `limit`, mas guarda o melhor stream de cada
   * qualidade: com 15+ 1080p prontos no TorBox, o 4K ainda não baixado não some.
   */
  static limitKeepingEachQuality(streams: StremioStream[], limit: number): StremioStream[] {
    if (streams.length <= limit) return streams;
    const keep = new Set<StremioStream>();
    const qualities = new Set<string>();
    for (const stream of streams) {
      const quality = stream.quality ?? 'Unknown';
      if (qualities.has(quality)) continue;
      qualities.add(quality);
      keep.add(stream);
    }
    for (const stream of streams) {
      if (keep.size >= limit) break;
      keep.add(stream);
    }
    return streams.filter((stream) => keep.has(stream));
  }

  /** Tira do cache os streams que o RD bloqueou depois que a resposta foi guardada. */
  private withoutBlocked(response: StreamResponse): StreamResponse {
    const streams = response.streams.filter((stream) => {
      const origin = StreamController.streamOrigins.get(stream);
      return !origin || !debridBackend(origin.provider).isBlocked(origin.hash, origin.context);
    });
    if (streams.length === response.streams.length) return response;
    const filtered = { streams };
    if (StreamController.partialResponses.has(response)) StreamController.partialResponses.add(filtered);
    StreamController.inheritMarks(response, filtered);
    return filtered;
  }

  /**
   * Tokens debrid do dono da instância, lidos do env. Só valem com
   * ALLOW_ENV_DEBRID_TOKEN=true: sem isso, qualquer pedido anônimo a /stream
   * receberia links /resolve com o token do dono embutido.
   */
  static envDebridTokens(): { realdebridToken?: string; torboxToken?: string } | undefined {
    if (process.env.ALLOW_ENV_DEBRID_TOKEN?.trim().toLowerCase() !== 'true') return undefined;
    return {
      realdebridToken: process.env.REALDEBRID_TOKEN,
      torboxToken: process.env.TORBOX_TOKEN
    };
  }

  private async computeStreams(args: StreamRequest): Promise<StreamResponse> {
    const { type, id, extra } = args;
    const requestStartedAt = Date.now();

    try {
      console.info(`[GuIndex] 📥 Processando requisição de stream: ${type}/${id}`);
      
      const debridSelection = StreamService.resolveDebridSelection({
        query: {},
        headers: {},
        extra,
        env: StreamController.envDebridTokens()
      });
      const selectedProvider = debridSelection.provider;
      const selectedToken = debridSelection.token;
      const forceFresh = extra?.forceFresh === true;
      const fetchOptions = selectedToken
        ? {
            debridProvider: selectedProvider,
            ...tokensFor(selectedProvider ?? DEFAULT_DEBRID_PROVIDER, selectedToken),
            forceFresh
          }
        : forceFresh
          ? { forceFresh }
          : undefined;
      const accountCheck =
        selectedToken && selectedProvider === 'realdebrid'
          ? debridBackend(selectedProvider).checkCached(['0'.repeat(40)], selectedToken).catch((error: unknown) => {
              console.warn(`[GuIndex] lista da conta do Real-Debrid falhou: ${error instanceof Error ? error.message : String(error)}`);
            })
          : undefined;
      const sourceStreams = await SourceService.fetchStreamsFromAllSources(type, id, fetchOptions);
      
      const processableStreams = sourceStreams.filter((stream) =>
        stream.magnet ||
        stream.infoHash ||
        (stream.url && (stream.url.startsWith('magnet:') || stream.url.startsWith('https://')))
      );

      if (processableStreams.length === 0) {
        // Sem hash para consultar, só a lista da conta diz se o token vale
        if (accountCheck) await finishesWithin(accountCheck, requestStartedAt + REQUEST_BUDGET_MS - Date.now());
        console.info(`[GuIndex] ⚠️ Nenhum stream processável/magnet encontrado para ${type}/${id}`);
        return { streams: [] };
      }

      console.info(`[GuIndex] 🔄 Preparando ${processableStreams.length} streams brutos para verificação Debrid`);

      const sources: ResponseSources = {
        streams: processableStreams,
        provider: selectedProvider,
        token: selectedToken,
        extra
      };
      // A espera pelo debrid vai até o fim do orçamento do pedido, menos a folga
      // para montar a resposta. Sem resposta a tempo, os streams seguem como não
      // cacheados; a consulta continua em segundo plano, grava cada resposta nos
      // streams e enche o cache de disponibilidade.
      const debridWaitMs = Math.min(
        DEBRID_MAX_WAIT_MS,
        requestStartedAt + REQUEST_BUDGET_MS - DEBRID_SAFETY_MS - Date.now()
      );
      const availabilityStart = Date.now();
      const availability = this.ensureDebridAvailability(processableStreams, selectedProvider, selectedToken).catch(
        (error: unknown) => {
          console.warn(`[GuIndex] checagem de cache no ${selectedProvider} falhou: ${error instanceof Error ? error.message : String(error)}`);
        }
      );
      // Depois do selo, a lista de arquivos dos packs em cache
      sources.settled = availability.then(() => this.fetchPackFiles(processableStreams, selectedProvider, selectedToken));
      const availabilityDone = await finishesWithin(availability, debridWaitMs);
      if (availabilityDone) {
        console.info(`[GuIndex] ⏱️ Verificação de cache no Debrid levou ${Date.now() - availabilityStart}ms`);
      } else {
        console.info(
          `[GuIndex] ⏰ Verificação de cache no Debrid passou do prazo (${Math.max(0, debridWaitMs)}ms); os streams sem resposta seguem como não cacheados`
        );
      }
      // A lista tem espera própria e curta, dentro da mesma janela: com o selo já
      // conhecido, ela só melhora o tamanho mostrado. Atrasada, a resposta sai parcial.
      if (availabilityDone) {
        const windowLeftMs = availabilityStart + debridWaitMs - Date.now();
        await finishesWithin(sources.settled, Math.min(TORBOX_FILE_LIST_MAX_WAIT_MS, windowLeftMs));
      }
      this.applyKnownAvailability(sources);
      const response = this.formatResponse(sources);
      const hashes = processableStreams.map((stream) => streamInfoHash(stream));
      StreamController.sourceHashes.set(response, new Set(hashes.filter((hash): hash is string => Boolean(hash))));
      return response;
    } catch (error) {
      console.error(`Stream processing error: ${error instanceof Error ? error.message : 'Unknown error'}`);
      noteIncompleteSearch('error');
      return { streams: [] };
    }
  }

  /**
   * Aplica, sem consultar nada, o que já se sabe: o cache de disponibilidade do
   * TorBox ou a lista da conta do Real-Debrid já em memória e, nos streams em
   * cache, o tamanho e os arquivos que o debrid informou.
   */
  private applyKnownAvailability(sources: ResponseSources): void {
    if (!sources.token) return;
    const backend = debridBackend(sources.provider);
    const known = backend.knownAvailability(sources.token);
    for (const stream of sources.streams) {
      const hash = streamInfoHash(stream);
      if (!hash) continue;
      if (stream.cached === undefined) {
        const isCached = known?.(hash);
        if (isCached !== undefined) stream.cached = isCached;
      }
      if (stream.cached !== true) continue;
      const details = backend.knownDetails(hash, sources.token);
      if (details) applyTorrentDetails(stream, details);
    }
  }

  /** URL pública da instância; sem BASE_URL no env, a origem do pedido. */
  private publicBase(extra?: StreamRequest['extra']): string {
    return this.config.baseUrlIsFallback && extra?.requestBaseUrl ? extra.requestBaseUrl : this.resolveBaseUrl;
  }

  /**
   * Monta a resposta com o status de cache que os streams têm agora. Hash ainda
   * sem resposta do debrid, ou pack em cache à espera da lista de arquivos, deixa
   * a resposta parcial, com os streams de origem guardados para remontá-la quando
   * o debrid responder.
   */
  private formatResponse(sources: ResponseSources): StreamResponse {
    const { streams: processableStreams, token: selectedToken, extra } = sources;
    const backend = debridBackend(sources.provider);

    // Hash sem resposta do debrid (prazo vencido ou consulta com erro): a resposta
    // não é a definitiva.
    const unresolved = processableStreams.filter(
      (stream) => stream.cached === undefined && streamInfoHash(stream)
    ).length;
    if (selectedToken && unresolved > 0) {
      console.info(`[GuIndex] ⚠️ Debrid sem resposta para ${unresolved} streams; seguem como não cacheados`);
    }

    const awaitingFiles = selectedToken ? this.packsAwaitingFiles(processableStreams, backend, selectedToken).size : 0;
    if (awaitingFiles > 0) {
      console.info(`[GuIndex] ⚠️ Debrid ainda sem a lista de arquivos de ${awaitingFiles} packs; seguem com o tamanho total`);
    }

    if (!selectedToken) {
      console.info(`[GuIndex] ⚠️ Sem token Debrid. Retornando em modo fallback (Magnets diretos)`);
    }

    let blockedCount = 0;
    const toMetadata = (stream: SourceStream): StremioStream | undefined => {
      if (stream.lacksEpisode) return undefined;
      const magnet = this.extractStreamMagnet(stream);
      const isHttpStream = stream.url?.startsWith('https://');
      const isCached = stream.cached === true;

      const commonOptions = {
        fallbackMagnet: magnet,
        forceNotWebReady: !isCached || !selectedToken,
        debridReady: isCached,
        debridProvider: backend.provider,
        viaDebrid: Boolean(selectedToken)
      };

      if (!selectedToken) {
        const url = magnet ?? stream.url;
        if (!url) return undefined;
        return StreamService.createStreamMetadata(stream, url, commonOptions);
      }

      if (!backend.playsHttpLinks && !magnet) {
        console.debug(`[GuIndex] ⏭️ Ignorando stream incompatível sem magnet: ${stream.name ?? stream.title}`);
        return undefined;
      }

      const hash = streamInfoHash(stream);
      if (hash && backend.isBlocked(hash, stream.context)) {
        blockedCount++;
        return undefined;
      }

      const resolveUrl = this.buildResolveUrl({
        base: this.publicBase(extra),
        token: selectedToken,
        magnet,
        provider: backend.provider,
        context: stream.context,
        linkType: isHttpStream ? 'webdl' : 'torrent',
        originalUrl: isHttpStream ? stream.url : undefined
      });

      const meta = StreamService.createStreamMetadata(stream, resolveUrl, commonOptions);
      if (hash) {
        StreamController.streamOrigins.set(meta, { provider: backend.provider, hash, context: stream.context });
      }
      return meta;
    };

    // Link direto não passa pelo debrid e fica fora do corte do TorBox
    const directStreams: OrderedStream[] = limitDirectCopies(processableStreams.filter((stream) => stream.direct)).map(
      (stream) => ({ source: stream, meta: StreamService.createStreamMetadata(stream, stream.url!, { viaDebrid: false }) })
    );
    const debridStreams: OrderedStream[] = processableStreams
      .filter((stream) => !stream.direct)
      .map((stream) => {
        const meta = toMetadata(stream);
        return meta && { source: stream, meta };
      })
      .filter((entry): entry is OrderedStream => Boolean(entry));

    if (blockedCount > 0) {
      console.info(`[GuIndex] 🚫 ${blockedCount} streams escondidos: arquivo bloqueado pelo ${backend.provider} (infringing_file)`);
    }

    // Os que tocam na hora primeiro; o corte do TorBox guarda o melhor de cada qualidade
    let torrents = orderStreams(debridStreams, true);
    if (backend.trimsResponse) {
      const kept = new Set(
        StreamController.limitKeepingEachQuality(torrents.map((entry) => entry.meta), this.torboxStreamLimit)
      );
      torrents = torrents.filter((entry) => kept.has(entry.meta));
    }
    const directCounts = Boolean(selectedToken) && backend.trimsResponse;
    const streamMetadata = orderStreams([...torrents, ...directStreams], directCounts).map((entry) => entry.meta);
    if (selectedToken && backend.isTokenRefused(selectedToken)) {
      streamMetadata.unshift(StreamService.refusedTokenNotice(this.publicBase(extra), backend.provider, selectedToken));
    }

    console.info(`[GuIndex] 📤 Entrega final: ${streamMetadata.length} streams formatados enviados ao Stremio`);
    const response = { streams: streamMetadata };
    if (selectedToken && (unresolved > 0 || awaitingFiles > 0)) {
      StreamController.partialResponses.add(response);
      StreamController.pendingSources.set(response, sources);
    }
    return response;
  }

  /** Link pronto do resolve, por provedor|token|item|contexto|IP */
  private static playbackLinks = new BoundedMap<string, { url: string; expires: number }>(PLAYBACK_LINK_CACHE_MAX);
  /** Resolve em andamento: pedido igual espera o mesmo, sem criar o torrent duas vezes */
  private static playbackInFlight = new Map<string, Promise<{ url: string; ready: boolean }>>();

  private static playbackKey(params: {
    magnet?: string;
    url?: string;
    token: string;
    provider: DebridProvider;
    context?: StreamContext;
    userIp?: string;
  }): string {
    const { magnet, url, token, provider, context, userIp } = params;
    const hash = magnetInfoHash(magnet);
    const item = hash ? `btih:${hash}` : magnet ?? `url:${url ?? ''}`;
    return [provider, token, item, StreamService.encodeStreamContext(context) ?? '', userIp ?? ''].join('|');
  }

  private static rememberPlaybackLink(key: string, url: string): void {
    const now = Date.now();
    StreamController.playbackLinks.set(key, { url, expires: now + PLAYBACK_LINK_TTL_MS });
  }

  /** Resolve o link (magnet ou WebDL) no debrid escolhido quando o usuário aperta play. */
  async processLinkForPlayback(params: {
    magnet?: string;
    url?: string;
    token: string;
    provider: DebridProvider;
    context?: StreamContext;
    /** IP público do usuário, para o debrid escolher o CDN mais perto */
    userIp?: string;
  }): Promise<string> {
    if (!params.token) {
      throw new Error('Debrid token is required for playback');
    }

    const key = StreamController.playbackKey(params);
    const cached = StreamController.playbackLinks.get(key);
    if (cached && cached.expires > Date.now()) {
      console.info(`[GuIndex] ⏱️ Play (${params.provider}): link do cache`);
      return cached.url;
    }

    // O resolve em andamento é por conta e item, sem o IP: dois aparelhos da
    // mesma conta apertando play juntos esperam o mesmo resolve, em vez de
    // criar o torrent duas vezes. O link pronto continua guardado por IP (CDN).
    const flightKey = StreamController.playbackKey({ ...params, userIp: undefined });
    let pending = StreamController.playbackInFlight.get(flightKey);
    if (!pending) {
      pending = this.timedResolvePlayback(params).finally(() => StreamController.playbackInFlight.delete(flightKey));
      StreamController.playbackInFlight.set(flightKey, pending);
    }
    const result = await pending;
    // O vídeo de espera não fica guardado: o próximo play tenta de novo
    if (result.ready && PLAYBACK_LINK_TTL_MS > 0) {
      StreamController.rememberPlaybackLink(key, result.url);
    }
    return result.url;
  }

  /** resolvePlayback com uma linha de log do tempo de cada etapa (lista, criar, pedir link, esperas). */
  private async timedResolvePlayback(params: Parameters<StreamController['resolvePlayback']>[0]): Promise<{ url: string; ready: boolean }> {
    const started = Date.now();
    const { steps, done } = withPlaybackTiming(() => this.resolvePlayback(params));
    let outcome = 'erro';
    try {
      const result = await done;
      outcome = result.ready ? 'pronto' : 'vídeo de espera';
      return result;
    } finally {
      const detail = formatSteps(steps);
      console.info(
        `[GuIndex] ⏱️ Play (${params.provider}) ${outcome} em ${Date.now() - started}ms${detail ? `: ${detail}` : ''}`
      );
    }
  }

  private async resolvePlayback(params: {
    magnet?: string;
    url?: string;
    token: string;
    provider: DebridProvider;
    context?: StreamContext;
    userIp?: string;
  }): Promise<{ url: string; ready: boolean }> {
    const { provider, ...request } = params;
    try {
      console.debug(`Processing link for playback via ${provider}`);
      const { url, ready } = await debridBackend(provider).resolvePlayback(request);
      return { url, ready };
    } catch (error) {
      console.error(`Failed to process link for playback: ${error instanceof Error ? error.message : 'Unknown error'}`);
      throw error;
    }
  }

  /**
   * Magnet com o btih em hex. Alguns sites publicam o hash em base32 (32
   * caracteres) e o torrent-indexer devolve o magnet como veio, com o info_hash
   * já em hex. O play do RD e do TorBox só reconhece hex: em base32, não acha o
   * torrent na conta (cria outro a cada play) e o RD não guarda o bloqueio.
   */
  static magnetWithHexHash(magnet: string, infoHash?: string): string {
    return magnet.replace(/(xt=urn:btih:)([^&]+)/i, (match, prefix: string, current: string) => {
      if (/^[a-f0-9]{40}$/i.test(current)) return match;
      const hex = btihToHex(infoHash) ?? btihToHex(current);
      return hex ? `${prefix}${hex}` : match;
    });
  }

  private extractStreamMagnet(stream: SourceStream): string | undefined {
    if (stream.magnet && stream.magnet.toLowerCase().startsWith('magnet:')) {
      return StreamController.magnetWithHexHash(stream.magnet, stream.infoHash);
    }
    if (stream.url && stream.url.toLowerCase().startsWith('magnet:')) {
      return StreamController.magnetWithHexHash(stream.url, stream.infoHash);
    }
    const hash = normalizeBtih(stream.infoHash);
    if (hash) return `magnet:?xt=urn:btih:${hash}`;
    return undefined;
  }

  /** Packs em cache sem o tamanho do episódio cuja lista de arquivos ainda não veio nem falhou. */
  private packsAwaitingFiles(streams: SourceStream[], backend: DebridBackend, token: string): Set<string> {
    const hashes = new Set<string>();
    if (!backend.listsFiles) return hashes;
    for (const stream of streams) {
      if (stream.cached !== true || !needsEpisodeSize(stream)) continue;
      const hash = streamInfoHash(stream);
      if (hash && backend.knownDetails(hash, token)?.files === undefined) hashes.add(hash);
    }
    return hashes;
  }

  /** Pede os arquivos dos packs em cache sem o tamanho do episódio. */
  private async fetchPackFiles(streams: SourceStream[], provider?: DebridProvider, token?: string): Promise<void> {
    if (!token) return;
    const backend = debridBackend(provider);
    const packs = this.packsAwaitingFiles(streams, backend, token);
    if (packs.size > 0) await backend.fetchFileLists([...packs], token);
  }

  private async ensureDebridAvailability(
    streams: SourceStream[],
    provider?: DebridProvider,
    token?: string
  ): Promise<void> {
    const pendingHashes = new Map<string, SourceStream[]>();

    for (const stream of streams) {
      if (stream.cached !== undefined) {
        continue;
      }

      const hash = streamInfoHash(stream);
      if (!hash) {
        continue;
      }

      if (!pendingHashes.has(hash)) {
        pendingHashes.set(hash, []);
      }
      pendingHashes.get(hash)!.push(stream);
    }

    if (pendingHashes.size === 0) {
      return;
    }

    // Cada resposta vale assim que chega: um hash lento (ou numa consulta presa)
    // não apaga o selo dos que o debrid já respondeu.
    const check = await debridBackend(provider).checkCached([...pendingHashes.keys()], token, (hash, isCached) => {
      for (const stream of pendingHashes.get(hash) ?? []) stream.cached = isCached;
    });
    // Sem resposta (lista da conta do RD indisponível): os streams ficam sem
    // resposta, não como "não cacheados"
    if (!check) return;

    for (const [hash, relatedStreams] of pendingHashes.entries()) {
      // Consulta com erro: fica sem resposta (undefined), não como "não cacheado"
      if (check.unknown.has(hash)) continue;
      const isCached = check.cached.has(hash);
      for (const stream of relatedStreams) {
        stream.cached = isCached;
      }
    }
  }

  private buildResolveUrl(params: {
    base: string;
    token: string;
    magnet?: string;
    originalUrl?: string;
    context?: StreamContext;
    provider?: DebridProvider;
    linkType?: 'torrent' | 'webdl';
  }): string {
    const { token, magnet, originalUrl, context, provider, linkType } = params;
    return buildResolveUrl(params.base, provider ?? DEFAULT_DEBRID_PROVIDER, token, {
      magnet,
      url: originalUrl,
      linkType,
      ctx: StreamService.encodeStreamContext(context)
    });
  }
}
