import { request } from 'undici';
import { awaitWithin } from '../utils/await-within.js';
import { BoundedMap } from '../utils/bounded-map.js';
import { parseBoolean, parseNonNegativeInt, parsePositiveInt } from '../utils/env.js';
import { readJsonCapped } from '../utils/read-capped.js';
import { IndexerCatalogClient } from './torrent-indexer-catalog.js';
import type { IndexerHealth } from './torrent-indexer-health.js';
import { torrentIndexerDispatcher } from './torrent-indexer-http.js';
import {
  MAX_STREAMS,
  MAX_CACHE_QUERIES,
  CACHE_TIMEOUT_MS,
  TI_MAX_BODY_BYTES,
  PHASE3_MIN_MS,
  PHASE3_RESERVE_SLACK_MS,
  MULTI_RTT_MARGIN_MS,
  MULTI_SETTLE_MS,
  MULTI_FOLLOWUP_DEADLINE_MS,
  IMDB_QUERY_REGEX,
  logReq,
  noteIncompleteSearch,
  type TorrentLike,
  type MultiCall,
  type SearchCacheEntry,
  type MatchContext,
} from './torrent-indexer-shared.js';
import type { TorrentParser } from './torrent-parser.js';

// Teto do cache em memória (antes crescia sem limite durante a vida do processo)
const SEARCH_CACHE_MAX_ENTRIES = 1000;

/** Recebe a continuação de um multi cortado pelo settle_ms (a promise não rejeita). */
export type MultiFollowupListener = (followup: Promise<TorrentLike[] | undefined>) => void;

interface MultiRequest {
  queries: string[];
  indexers: string[];
  deadlineMs: number;
  /** Corte do lado do cliente */
  timeoutMs: number;
  /** 0 não manda */
  settleMs: number;
  /** Sem ela, o site cortado não é buscado de novo */
  onFollowup?: MultiFollowupListener;
}

class GlobalIndexerQueue {
  private queue: Array<() => Promise<void>> = [];
  private readonly pending = new Set<string>();
  private activeWorkers = 0;
  private readonly delayMs: number;
  private readonly concurrency: number;
  private readonly maxSize: number;

  constructor() {
    this.delayMs = parseNonNegativeInt(process.env.TORRENT_INDEXER_GLOBAL_QUEUE_DELAY_MS, 1500);
    this.concurrency = parsePositiveInt(process.env.TORRENT_INDEXER_GLOBAL_QUEUE_CONCURRENCY, 1);
    this.maxSize = parsePositiveInt(process.env.TORRENT_INDEXER_GLOBAL_QUEUE_MAX, 200);
  }

  async add(task: () => Promise<void>, label: string, context?: MatchContext) {
    if (this.pending.has(label)) {
      logReq(context, `⏭️ [Fila Global] Já na fila, ignorando duplicata: ${label}`);
      return;
    }
    if (this.queue.length >= this.maxSize) {
      logReq(context, `🚫 [Fila Global] Fila cheia (${this.maxSize}); descartando: ${label}`);
      return;
    }
    this.pending.add(label);
    logReq(context, `📥 [Fila Global] Adicionado na fila: ${label}. Tamanho atual: ${this.queue.length + 1}`);
    this.queue.push(async () => {
      logReq(context, `⚙️ [Fila Global] Processando: ${label}`);
      try {
        await task();
      } catch (e) {
        console.error(`[GuIndex] ❌ [Fila Global] Erro ao processar ${label}:`, e);
      } finally {
        this.pending.delete(label);
      }
    });
    this.process();
  }

  private async process() {
    if (this.activeWorkers >= this.concurrency) return;
    this.activeWorkers++;

    while (this.queue.length > 0) {
      const task = this.queue.shift();
      if (task) {
        await task();
        // Pequeno respiro configurável entre requisições para poupar a API
        if (this.delayMs > 0) {
          await new Promise(r => setTimeout(r, this.delayMs));
        }
      }
    }

    this.activeWorkers--;
    if (this.activeWorkers === 0 && this.queue.length === 0) {
      logReq(undefined, `✅ [Fila Global] Fila esvaziada! Servidor descansando.`);
    }
  }
}

const globalQueue = new GlobalIndexerQueue();

/**
 * Chamadas de busca ao torrent-indexer: /search (Meilisearch), /indexers/multi e
 * /indexers/<nome>, mais a fila de aquecimento em segundo plano.
 */
export class IndexerSearch {
  static searchCache = new BoundedMap<string, SearchCacheEntry>(SEARCH_CACHE_MAX_ENTRIES);
  private static readonly SEARCH_CACHE_TTL_MS = parsePositiveInt(
    process.env.TORRENT_INDEXER_SEARCH_CACHE_TTL_MS,
    120_000,
  );
  private static readonly ENABLE_FALLBACK_INDEXER_SEARCH = parseBoolean(
    process.env.TORRENT_INDEXER_ENABLE_FALLBACK,
    true,
  );
  private static readonly FALLBACK_MAX_INDEXERS = parseNonNegativeInt(
    process.env.TORRENT_INDEXER_FALLBACK_MAX_INDEXERS,
    0,
  );
  private static readonly FALLBACK_INDEXER_CONCURRENCY = parsePositiveInt(
    process.env.TORRENT_INDEXER_FALLBACK_CONCURRENCY,
    5,
  );
  private static readonly FALLBACK_REQUEST_TIMEOUT_MS = parsePositiveInt(
    process.env.TORRENT_INDEXER_FALLBACK_TIMEOUT_MS,
    12000,
  );

  constructor(
    private readonly baseUrl: string,
    private readonly parser: TorrentParser,
    private readonly catalog: IndexerCatalogClient,
    private readonly health: IndexerHealth,
  ) {}

  /**
   * Dispara o /indexers/multi com as queries do mid-path. Resolve undefined
   * quando o torrent-indexer não tem o multi, falhou ou não há indexer.
   */
  async startMultiSearch(
    queries: string[],
    budgetMs: number,
    context?: MatchContext,
    options: { reservePhase3?: boolean; onFollowup?: MultiFollowupListener } = {},
  ): Promise<TorrentLike[] | undefined> {
    if (!IndexerSearch.ENABLE_FALLBACK_INDEXER_SEARCH || queries.length === 0) return undefined;
    const startedAt = Date.now();
    const topQueries = queries.slice(0, 3);
    const catalog = await this.catalog.fetchIndexerCatalog();
    if (catalog?.multi === false) {
      logReq(context, `⏭️ Multi não enviado: o torrent-indexer não tem /indexers/multi`);
      return undefined;
    }
    // Sem catálogo (/sources fora do ar), o multi vai sem a lista: o servidor
    // usa os indexers ativos dele. Antes, a busca ao vivo nem saía.
    let indexers: string[] = [];
    if (catalog) {
      const accepts = (name: string) => topQueries.some((q) => this.catalog.indexerSupportsQuery(name, q));
      if (!catalog.indexers.some((c) => accepts(c.name) && !this.health.isDisabledIndexer(c.name))) {
        logReq(context, `⏭️ Multi não enviado: nenhum indexer do catálogo aceita [${topQueries.join(', ')}]`);
        return undefined;
      }
      this.health.noteCooledDownIndexers(topQueries);
      indexers = (await this.health.fetchIndexerNames(false)).filter(accepts);
      if (indexers.length === 0) {
        // Todos os que aceitam a query estão no cooldown local ou healthy:false.
        // Os saudáveis para o torrent-indexer vão mesmo no cooldown daqui: o
        // cooldown local não pode tirar a busca ao vivo inteira. Mandar sem a
        // lista não serve: o multi do servidor não pula um site fora do ar e
        // conta uma falha por sub-chamada, o que estenderia o bloqueio dele.
        indexers = catalog.indexers
          .filter((c) => c.healthy && accepts(c.name) && !this.health.isDisabledIndexer(c.name))
          .map((c) => c.name)
          .sort((a, b) => this.health.compareIndexerPriority(a, b));
        noteIncompleteSearch('sources');
        if (indexers.length === 0) {
          logReq(context, `⏭️ Multi não enviado: todos os indexers que aceitam a query estão healthy:false no /sources`);
          return undefined;
        }
        logReq(context, `⚠️ Todos os indexers elegíveis no cooldown local; o multi vai com eles mesmo assim`);
      }
    }
    const remaining = budgetMs - (Date.now() - startedAt);
    if (remaining <= 0) {
      logReq(context, `⏭️ Multi não enviado: o prazo acabou antes (catálogo lento)`);
      noteIncompleteSearch('deadline');
      return undefined;
    }
    return this.fetchMultiIndexerSearch(topQueries, indexers, remaining, context, options);
  }

  /** Junta as respostas de vários multis; `undefined` só se nenhum respondeu. */
  async combineMultiResults(
    parts: Array<Promise<TorrentLike[] | undefined> | undefined>,
  ): Promise<TorrentLike[] | undefined> {
    const settled = await Promise.all(parts.map((part) => part ?? Promise.resolve(undefined)));
    const answered = settled.filter((items): items is TorrentLike[] => Array.isArray(items));
    if (answered.length === 0) return undefined;
    return answered.reduce<TorrentLike[]>((acc, items) => this.parser.mergeTorrentResults(acc, items), []);
  }

  /**
   * Chamadas por indexer só nos mais rápidos pelo histórico local, cortadas no
   * orçamento (o que voltou até lá é aproveitado).
   */
  async fetchFastestIndexersSearch(
    queries: string[],
    budgetMs: number,
    context?: MatchContext,
    onFollowup?: MultiFollowupListener,
  ): Promise<TorrentLike[]> {
    if (!IndexerSearch.ENABLE_FALLBACK_INDEXER_SEARCH || queries.length === 0) return [];
    this.health.noteCooledDownIndexers(queries);
    const indexers = (await this.health.fetchIndexerNames(false))
      .filter((name) => queries.some((q) => this.catalog.indexerSupportsQuery(name, q)));
    if (indexers.length === 0) return [];

    const candidates = this.health.pickFastestIndexers(indexers);
    logReq(context, `🏎️ [Fase 3] [${queries.join(', ')}] em [${candidates.join(',')}] (orçamento: ${budgetMs}ms)`);

    const partial: TorrentLike[] = [];
    const search = this.fetchSearchResultsFromCandidates(queries, candidates, context, partial);
    const results = await awaitWithin(search, budgetMs, undefined);
    if (results === undefined) {
      noteIncompleteSearch('indexer');
      // Os que faltam seguem: o que trouxerem entra na próxima abertura do título
      onFollowup?.(search);
    }
    return results ?? this.parser.rankTorrentsByQuery([...partial], queries[0] ?? '');
  }

  /**
   * Buscas por texto depois que os títulos chegaram atrasados: Meilisearch e
   * multi com os títulos, dentro do que sobra do prazo. `complete` só quando as
   * duas responderam a tempo.
   */
  async fetchLateTextResults(
    queries: string[],
    titles: string[],
    budgetMs: number,
    seriesTarget: { season?: number; episode?: number } | undefined,
    context: MatchContext,
    onFollowup?: MultiFollowupListener,
  ): Promise<{ results: TorrentLike[]; complete: boolean }> {
    if (queries.length === 0 && titles.length === 0) return { results: [], complete: true };
    const multiQueries = [...new Set(titles)].slice(0, 2);
    const cachePromise = this.fetchBulkMeilisearchResults(
      [...new Set([...multiQueries, ...queries])].slice(0, MAX_CACHE_QUERIES),
      Math.min(CACHE_TIMEOUT_MS, Math.max(0, budgetMs)),
      seriesTarget,
      { context },
    );
    const multi = this.startMultiSearch(multiQueries, budgetMs, context, { reservePhase3: false, onFollowup });
    const [cache, multiResults] = await Promise.all([
      awaitWithin(cachePromise, budgetMs, undefined),
      awaitWithin(multi, budgetMs, undefined),
    ]);
    const results = this.parser.mergeTorrentResults(cache ?? [], multiResults ?? []);
    return { results, complete: cache !== undefined && multiResults !== undefined };
  }

  /**
   * Uma chamada /search por query, em paralelo: o /search do torrent-indexer
   * lê só o primeiro q, então várias q numa chamada só pesquisavam o IMDb.
   * Na query de IMDb de série vão season/episode: o IMDb traz todas as
   * temporadas e o servidor filtra antes do limit, então o episódio pedido
   * não fica de fora numa série com centenas de torrents.
   */
  async fetchBulkMeilisearchResults(
    queries: string[],
    timeoutMs = 8000,
    seriesTarget?: { season?: number; episode?: number },
    options: { primaryCount?: number; extraGraceMs?: number; context?: MatchContext } = {},
  ): Promise<TorrentLike[]> {
    const uniqueQueries = [...new Set(queries.map((q) => q.trim()).filter((q) => q.length > 0))];
    if (uniqueQueries.length === 0) return [];

    const failures: string[] = [];
    const pending = uniqueQueries.map(async (q): Promise<TorrentLike[]> => {
        const url = new URL(`${this.baseUrl}/search`);
        url.searchParams.set('q', q);
        url.searchParams.set('limit', '200');
        if (seriesTarget?.season !== undefined && IMDB_QUERY_REGEX.test(q)) {
          url.searchParams.set('season', String(seriesTarget.season));
          if (seriesTarget.episode !== undefined) url.searchParams.set('episode', String(seriesTarget.episode));
        }
        try {
          const response = await request(url.toString(), {
            dispatcher: torrentIndexerDispatcher(),
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (response.statusCode >= 400) {
            await response.body.dump().catch(() => undefined);
            noteIncompleteSearch('search');
            failures.push(`HTTP ${response.statusCode}`);
            return [];
          }
          return this.parser.normalizeTorrentPayload(await readJsonCapped(response.body, TI_MAX_BODY_BYTES));
        } catch (error) {
          noteIncompleteSearch('search');
          failures.push(error instanceof Error ? error.name === 'TimeoutError' ? `timeout de ${timeoutMs}ms` : error.message : String(error));
          return [];
        }
    });

    // As queries principais (IMDb e título) decidem a Fase 1; as outras entram
    // se chegarem numa janela curta depois delas. Antes, a query mais lenta das
    // 8 segurava a Fase 1 inteira. As cortadas deixam a busca incompleta.
    const primaryCount = Math.min(options.primaryCount ?? pending.length, pending.length);
    const primary = await Promise.all(pending.slice(0, primaryCount));
    const extra = pending.slice(primaryCount);
    let rest: TorrentLike[][] = [];
    if (extra.length > 0) {
      const done: Array<TorrentLike[] | undefined> = new Array(extra.length).fill(undefined);
      extra.forEach((promise, i) => void promise.then((items) => { done[i] = items; }));
      await awaitWithin(Promise.all(extra), options.extraGraceMs ?? timeoutMs, undefined);
      const cut = done.filter((items) => items === undefined).length;
      if (cut > 0) {
        noteIncompleteSearch('search_extra');
        logReq(options.context, `⏱️ [Fase 1] ${cut} de ${extra.length} queries extras do Meilisearch ficaram de fora (janela de ${options.extraGraceMs}ms)`);
      }
      rest = done.filter((items): items is TorrentLike[] => items !== undefined);
    }
    if (failures.length > 0) {
      console.warn(
        `[GuIndex] ⚠️ Meilisearch (/search) falhou em ${failures.length} de ${uniqueQueries.length} queries: ${[...new Set(failures)].join('; ')}`,
      );
    }

    // Em ordem de query (IMDb primeiro), sem repetir torrent
    return [...primary, ...rest].reduce<TorrentLike[]>((acc, items) => this.parser.mergeTorrentResults(acc, items), []);
  }

  /** O multi de uma busca: prazo dentro do orçamento e settle_ms. */
  private async fetchMultiIndexerSearch(
    queries: string[],
    indexers: string[],
    budgetMs: number,
    context?: MatchContext,
    options: { reservePhase3?: boolean; onFollowup?: MultiFollowupListener } = {},
  ): Promise<TorrentLike[] | undefined> {
    // O multi precisa responder antes de a Fase 2 desistir dele com o cache
    // vazio (resto − PHASE3_MIN_MS − folga). Com o prazo antigo (orçamento −
    // 1 s), o multi frio chegava logo depois desse corte e a resposta saía
    // só no fim da Fase 3. As sub-chamadas que estourarem seguem no servidor
    // e alimentam o cache do mesmo jeito.
    // Sem Fase 3 depois (busca por texto dos títulos atrasados), o prazo é o resto todo.
    const deadlineMs = Math.max(
      500,
      budgetMs - ((options.reservePhase3 ?? true) ? PHASE3_MIN_MS + PHASE3_RESERVE_SLACK_MS : 0) - MULTI_RTT_MARGIN_MS,
    );
    return this.requestMulti(
      {
        queries,
        indexers,
        deadlineMs,
        // O corte do cliente fica no horizonte antigo (orçamento − 200 ms), e
        // não no deadline_ms: um multi que passe do prazo ainda pode chegar
        // durante a Fase 3, que corre contra ele.
        timeoutMs: Math.max(deadlineMs + 800, budgetMs - 200),
        settleMs: MULTI_SETTLE_MS < deadlineMs ? MULTI_SETTLE_MS : 0,
        onFollowup: options.onFollowup,
      },
      context,
    );
  }

  /**
   * GET /indexers/multi. Devolve undefined quando o endpoint não existe ou
   * falhou (quem chama cai no fallback por indexer); um array, mesmo vazio,
   * quando o torrent-indexer respondeu. Se ele respondeu sem esperar um site
   * (settle_ms), uma segunda chamada busca só esse site, em segundo plano e fora do
   * orçamento do pedido, e vai para `onFollowup` antes de esta promise resolver.
   */
  private async requestMulti(multi: MultiRequest, context?: MatchContext): Promise<TorrentLike[] | undefined> {
    const { queries, indexers, deadlineMs, settleMs, onFollowup } = multi;
    const url = new URL(`${this.baseUrl}/indexers/multi`);
    for (const q of queries) {
      url.searchParams.append('q', q);
    }
    if (indexers.length > 0) url.searchParams.set('indexers', indexers.join(','));
    url.searchParams.set('deadline_ms', String(deadlineMs));
    if (settleMs > 0) url.searchParams.set('settle_ms', String(settleMs));

    logReq(context, `📡 Multi-Search: [${queries.join(', ')}] em [${indexers.length > 0 ? indexers.join(',') : 'todos os ativos'}] (deadline_ms: ${deadlineMs}${settleMs > 0 ? `, settle_ms: ${settleMs}` : ''})`);

    try {
      const response = await request(url.toString(), {
        dispatcher: torrentIndexerDispatcher(),
        signal: AbortSignal.timeout(multi.timeoutMs),
        headers: { Accept: 'application/json' },
      });
      if (response.statusCode === 404 || response.statusCode === 405) {
        await response.body.dump().catch(() => undefined);
        const catalog = IndexerCatalogClient.indexerCatalogCache;
        if (catalog) catalog.multi = false;
        logReq(context, `⚠️ torrent-indexer sem /indexers/multi (HTTP ${response.statusCode}).`);
        return undefined;
      }
      if (response.statusCode >= 400) {
        await response.body.dump().catch(() => undefined);
        logReq(context, `⚠️ Multi-Search falhou: HTTP ${response.statusCode}`);
        noteIncompleteSearch('multi');
        return undefined;
      }

      const payload = (await readJsonCapped(response.body, TI_MAX_BODY_BYTES)) as Record<string, unknown>;
      if (!Array.isArray(payload?.results)) {
        noteIncompleteSearch('multi');
        return undefined;
      }
      const calls = Array.isArray(payload.calls) ? (payload.calls as MultiCall[]) : [];
      this.health.recordMultiCalls(calls, deadlineMs);

      const results = this.parser.normalizeTorrentPayload(payload);
      for (const torrent of results) {
        // /indexers/* não manda o nome do indexer; o multi diz em found_in
        const foundIn = torrent.found_in;
        if (!torrent.indexer && Array.isArray(foundIn) && typeof foundIn[0] === 'string') {
          torrent.indexer = foundIn[0];
        }
      }

      const countState = (state: string) => calls.filter((c) => c.state === state).length;
      const cut = calls.filter((c) => c.state === 'background' && c.reason === 'settle' && c.indexer && c.q);
      const cutIndexers = [...new Set(cut.map((c) => c.indexer as string))];
      const followsUp = cut.length > 0 && onFollowup !== undefined;
      // O parcial do settle não deixa a busca incompleta: a continuação traz o que
      // faltou, e é ela que marca se falhar.
      if ((payload.partial === true && !followsUp) || countState('error') + countState('timeout') + countState('skipped') > 0) {
        noteIncompleteSearch('multi');
      }
      logReq(
        context,
        `📡 Multi-Search: ${results.length} torrents (ok=${countState('ok')}, erro=${countState('error')}, ` +
          `timeout=${countState('timeout')}, pulados=${countState('skipped')}${payload.partial === true ? ', parcial' : ''}` +
          `${cut.length > 0 ? ` pelo settle_ms: sem esperar ${cutIndexers.join(', ')}` : ''})`,
      );
      if (followsUp) {
        onFollowup(
          this.requestMulti(
            {
              queries: [...new Set(cut.map((c) => c.q as string))],
              indexers: cutIndexers,
              deadlineMs: MULTI_FOLLOWUP_DEADLINE_MS,
              timeoutMs: MULTI_FOLLOWUP_DEADLINE_MS + 800,
              settleMs: 0,
            },
            context,
          ),
        );
      }
      return this.parser.rankTorrentsByQuery(results, queries[0] ?? '');
    } catch (err) {
      logReq(context, `⚠️ Multi-Search falhou: ${err instanceof Error ? err.message : String(err)}`);
      noteIncompleteSearch('multi');
      return undefined;
    }
  }

  private async fetchSearchResultsFromCandidates(
    queries: string[],
    indexers: string[],
    context?: MatchContext,
    merged: TorrentLike[] = [],
  ): Promise<TorrentLike[]> {
    const seen = new Set<string>();

    for (const query of queries) {
      for (let i = 0; i < indexers.length; i += IndexerSearch.FALLBACK_INDEXER_CONCURRENCY) {
        const batch = indexers.slice(i, i + IndexerSearch.FALLBACK_INDEXER_CONCURRENCY);
        const settled = await Promise.allSettled(
          batch.map((name) => this.fetchSingleIndexerSearch(name, query)),
        );

        for (const item of settled) {
          if (item.status !== 'fulfilled' || item.value.length === 0) {
            continue;
          }

          for (const torrent of item.value) {
            const key = this.parser.getTorrentDedupKey(torrent);
            if (key && seen.has(key)) {
              continue;
            }
            merged.push(torrent);
            if (key) {
              seen.add(key);
            }
          }
        }

        if (merged.length >= MAX_STREAMS) {
          break;
        }
      }

      if (merged.length >= MAX_STREAMS) {
        break;
      }
    }

    if (merged.length > 0) {
      logReq(context, `✅ Fallback por indexer recuperou ${merged.length} torrents brutos.`);
    }

    return this.parser.rankTorrentsByQuery(merged, queries[0] ?? '');
  }

  async fetchSingleIndexerSearch(
    indexerName: string,
    query: string,
  ): Promise<TorrentLike[]> {
    const normalizedIndexer = indexerName.trim().toLowerCase();
    if (this.health.shouldSkipIndexer(normalizedIndexer)) {
      return [];
    }

    if (!this.catalog.indexerSupportsQuery(normalizedIndexer, query)) {
      return [];
    }

    const startedAt = Date.now();
    const url = new URL(`${this.baseUrl}/indexers/${encodeURIComponent(indexerName)}`);
    url.searchParams.set('q', query);

    try {
      const response = await request(url.toString(), {
        dispatcher: torrentIndexerDispatcher(),
        signal: AbortSignal.timeout(IndexerSearch.FALLBACK_REQUEST_TIMEOUT_MS),
        headers: { Accept: 'application/json' },
      });
      if (response.statusCode >= 500 || response.statusCode === 403 || response.statusCode === 429) {
        await response.body.dump().catch(() => undefined);
        this.health.recordIndexerFailure(normalizedIndexer);
        this.health.recordIndexerPerformance(normalizedIndexer, Date.now() - startedAt, 0);
        return [];
      }
      if (response.statusCode >= 400) {
        await response.body.dump().catch(() => undefined);
        this.health.recordIndexerPerformance(normalizedIndexer, Date.now() - startedAt, 0);
        return [];
      }

      const payload = await readJsonCapped(response.body, TI_MAX_BODY_BYTES);
      const results = this.parser.normalizeTorrentPayload(payload);
      this.health.clearIndexerFailure(normalizedIndexer);
      this.health.recordIndexerPerformance(normalizedIndexer, Date.now() - startedAt, results.length);
      return results;
    } catch (error) {
      console.warn(`[GuIndex] ⚠️ ${normalizedIndexer} falhou: ${error instanceof Error ? error.message : String(error)}`);
      this.health.recordIndexerFailure(normalizedIndexer);
      this.health.recordIndexerPerformance(normalizedIndexer, Date.now() - startedAt, 0);
      return [];
    }
  }

  warmRemainingQueriesInBackground(queries: string[], context: MatchContext): void {
    if (queries.length === 0) return;

    logReq(context, `🔍 Enviando ${queries.length} queries para a Fila Global de raspagem em background.`);
    
    for (const query of queries) {
      if (!query) continue;
      
      globalQueue.add(async () => {
        const now = Date.now();
        const isFresh = (key: string) => {
          const entry = IndexerSearch.searchCache.get(key);
          return !!entry && now - entry.ts < IndexerSearch.SEARCH_CACHE_TTL_MS;
        };
        if (isFresh(this.getSearchCacheKey(query)) || isFresh(this.getSlowPathCacheKey(query))) {
          return;
        }

        await this.fetchSearchResultsFromIndexers(query, context);
      }, `Raspagem Restante '${query}'`, context);
    }
  }

  private async fetchSearchResultsFromIndexers(
    query: string,
    context?: MatchContext,
  ): Promise<TorrentLike[]> {
    if (!IndexerSearch.ENABLE_FALLBACK_INDEXER_SEARCH) {
      return [];
    }

    const indexers = await this.health.fetchIndexerNames();
    if (indexers.length === 0) {
      return [];
    }

    const configuredMax = IndexerSearch.FALLBACK_MAX_INDEXERS;
    const defaultMaxIndexers = configuredMax > 0
      ? Math.min(configuredMax, indexers.length)
      : indexers.length;

    const selected = indexers
      .filter((name) => !this.health.shouldSkipIndexer(name) && this.catalog.indexerSupportsQuery(name, query))
      .sort((a, b) => this.health.compareIndexerPriority(a, b))
      .slice(0, defaultMaxIndexers);

    if (selected.length === 0) {
      return [];
    }

    logReq(context, `🐢 Slow-path iniciado: Buscando '${query}' ao vivo em ${selected.length} indexadores.`);

    const settled: PromiseSettledResult<TorrentLike[]>[] = [];
    for (let i = 0; i < selected.length; i += IndexerSearch.FALLBACK_INDEXER_CONCURRENCY) {
      const batch = selected.slice(i, i + IndexerSearch.FALLBACK_INDEXER_CONCURRENCY);
      const batchSettled = await Promise.allSettled(
        batch.map((name) =>
          this.fetchSingleIndexerSearch(
            name,
            query,
          ),
        ),
      );
      settled.push(...batchSettled);
    }

    const merged: TorrentLike[] = [];
    for (const item of settled) {
      if (item.status === 'fulfilled' && item.value.length > 0) {
        merged.push(...item.value);
      }
    }

    const ranked = this.parser.rankTorrentsByQuery(merged, query);
    if (ranked.length > 0) {
      IndexerSearch.searchCache.set(this.getSlowPathCacheKey(query), { ts: Date.now(), data: ranked });
    }
    return ranked;
  }

  private getSearchCacheKey(query: string): string {
    return `${this.baseUrl}|${query.trim().toLowerCase()}`;
  }

  private getSlowPathCacheKey(query: string): string {
    return `slow|${this.getSearchCacheKey(query)}`;
  }
}
