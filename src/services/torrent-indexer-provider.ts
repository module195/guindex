/**
 * Torrent Indexer Source Provider: orquestra a busca em 3 fases. O resto fica nos
 * módulos torrent-indexer-*.ts (catálogo, saúde, metadado, busca e streams).
 */

import { currentRequestId, newRequestId } from '../utils/request-trace.js';
import { BaseSourceProvider, type SourceFetchOptions } from './base-source-provider.js';
import { prefetchDebridAvailability } from './debrid-prefetch.js';
import type { SourceStream } from '../models/source-model.js';
import { TorrentParser } from './torrent-parser.js';
import type { TorrentLike, MatchContext } from './torrent-indexer-shared.js';
import { parsePositiveInt } from '../utils/env.js';
import {
  MAX_TEXT_QUERIES,
  WARM_EXTRA_QUERIES,
  REQUEST_BUDGET_MS,
  DEBRID_MARGIN_MS,
  META_BUDGET_MS,
  MAX_CACHE_QUERIES,
  CACHE_TIMEOUT_MS,
  CACHE_PRIMARY_QUERIES,
  CACHE_EXTRA_GRACE_MS,
  LATE_TEXT_MIN_MS,
  MULTI_GRACE_MS,
  MULTI_GRACE_NO_4K_MS,
  markLateResultsPending,
  notifyLateResults,
  PHASE3_MIN_MS,
  PHASE3_RESERVE_SLACK_MS,
  PHASE3_MAX_QUERIES,
  IMDB_QUERY_REGEX,
  logReq,
  noteIncompleteSearch,
  noteUnaired,
} from './torrent-indexer-shared.js';
import { awaitWithin } from '../utils/await-within.js';
import { streamInfoHash } from '../utils/btih.js';
import { TorboxService } from './torbox-service.js';
import type { TorboxTorrent } from './torbox-client.js';
import { LIBRARY_ENABLED, LIBRARY_WAIT_MS } from './torbox-library.js';
import { IndexerCatalogClient } from './torrent-indexer-catalog.js';
import { IndexerHealth } from './torrent-indexer-health.js';
import { TitleMetadata } from './torrent-indexer-metadata.js';
import { IndexerSearch, type MultiFollowupListener } from './torrent-indexer-search.js';
import { TorrentStreamBuilder } from './torrent-indexer-streams.js';

export { accountTorrentToTorrentLike } from './torrent-indexer-streams.js';

const LATIN_TEXT_REGEX = /[\p{Script=Latin}\d]/u;

export class TorrentIndexerProvider extends BaseSourceProvider {
  override readonly primary = true;
  private readonly parser = new TorrentParser();
  private readonly metadata = new TitleMetadata(this.parser);
  private readonly catalog: IndexerCatalogClient;
  private readonly health: IndexerHealth;
  private readonly search: IndexerSearch;
  private readonly streamBuilder: TorrentStreamBuilder;

  private static readonly HYBRID_MIN_RESULTS = parsePositiveInt(
    process.env.TORRENT_INDEXER_HYBRID_MIN_RESULTS,
    2,
  );
  // Um site só já basta: esperar os outros até o prazo levava 4-5 s para, quase
  // sempre, a mesma lista. O que chegar depois entra no pedido seguinte.
  private static readonly HYBRID_MIN_INDEXERS = parsePositiveInt(
    process.env.TORRENT_INDEXER_HYBRID_MIN_INDEXERS,
    1,
  );

  constructor(name: string, baseUrl: string) {
    super(name);
    const base = baseUrl.replace(/\/$/, '');
    this.catalog = new IndexerCatalogClient(base, this.parser);
    this.health = new IndexerHealth(this.parser, this.catalog);
    this.search = new IndexerSearch(base, this.parser, this.catalog, this.health);
    this.streamBuilder = new TorrentStreamBuilder(name, this.parser, this.catalog);
  }

  /** Lê o catálogo no boot, para o 1º /stream não esperar por ele. */
  warmUp(): Promise<void> {
    return this.catalog.warmUp();
  }

  async getStreams(
    type: string,
    id: string,
    options?: SourceFetchOptions
  ): Promise<SourceStream[]> {
    const startedAt = Date.now();
    const forceFresh = options?.forceFresh === true;
    const parsed = this.parser.parseId(id);
    // Sem IMDb não há título nem ano para conferir: "kitsu:7442:1" virava uma busca por
    // "kitsu", e um id qualquer trazia filmes sem relação.
    if (!parsed.imdbId) {
      console.info(`[GuIndex] ⏭️ Id sem IMDb, sem busca no torrent-indexer: ${type}/${id.slice(0, 60)}`);
      return [];
    }
    const metaLookupId = parsed.imdbId;
    const reqId = currentRequestId() ?? newRequestId();
    // Preenchido depois do metadado; os logs do multi por IMDb já saem com o reqId
    const context: MatchContext = { parsed, type, targetTitles: [], reqId, logName: id };
    // Prazo da busca inteira, contado desde a chegada do pedido (Cinemeta/TMDB
    // incluídos), descontada a margem da consulta de cache do debrid.
    const searchDeadlineAt = startedAt + REQUEST_BUDGET_MS - DEBRID_MARGIN_MS;
    const remainingMs = () => searchDeadlineAt - Date.now();

    // Continuações dos multis que responderam sem esperar um site (settle_ms).
    // Durante a busca ficam nesta lista; no fim dela, passam a ser vigiadas, e as
    // que nascerem depois (multi que volta depois da resposta) também.
    const followups: Array<Promise<TorrentLike[] | undefined>> = [];
    let onFollowup: MultiFollowupListener = (followup) => void followups.push(followup);
    const multiOptions = { onFollowup: (followup: Promise<TorrentLike[] | undefined>) => onFollowup(followup) };

    // O multi por IMDb não depende do metadado: sem o Cinemeta em cache, ele sai
    // já, e não depois de até META_BUDGET_MS. Os títulos vão num segundo multi
    // quando o metadado chegar (as sub-chamadas por indexer são as mesmas).
    const earlyImdbMulti =
      parsed.imdbId && !this.metadata.hasFreshCinemeta(type, metaLookupId, forceFresh)
        ? this.search.startMultiSearch([parsed.imdbId], remainingMs(), context, multiOptions)
        : undefined;

    // As consultas seguem abertas depois do META_BUDGET: se os títulos não
    // chegarem a tempo, a busca sai com o metadado vencido em memória ou só por
    // IMDb, e quando eles chegarem (dentro do prazo) as buscas por texto saem
    // (lateTitles, no fim da busca).
    const metaPromise = this.metadata.fetchCinemetaMeta(type, metaLookupId, forceFresh).catch((error: unknown) => {
      logReq(context, `⚠️ Metadados do Cinemeta falharam: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    });
    const localizedPromise = parsed.imdbId
      ? this.metadata.fetchLocalizedTitleCandidates(parsed.imdbId, forceFresh).catch((error: unknown) => {
          logReq(context, `⚠️ Títulos traduzidos falharam: ${error instanceof Error ? error.message : String(error)}`);
          return [] as string[];
        })
      : Promise.resolve<string[]>([]);
    const [freshMeta, freshLocalized] = await Promise.all([
      awaitWithin(metaPromise, META_BUDGET_MS, undefined),
      awaitWithin(localizedPromise, META_BUDGET_MS, undefined),
    ]);
    const meta = freshMeta ?? this.metadata.staleCinemeta(type, metaLookupId);
    const localizedTitlesRaw = freshLocalized ?? this.metadata.staleLocalizedTitles(parsed.imdbId);
    if (freshMeta === undefined && meta !== undefined) {
      logReq(context, `🕒 Cinemeta sem resposta em ${META_BUDGET_MS}ms; usando o metadado vencido em memória`);
    }
    let displayTitles = this.parser.collectMetaTitles(meta);
    
    let localizedTitles: string[] = [];
    if (parsed.imdbId) {
      localizedTitles = localizedTitlesRaw;
      
      if (type === 'series') {
        // Evita chamada duplicada ao Cinemeta quando o lookup acima já foi o mesmo
        const fallback = metaLookupId === parsed.imdbId
          ? meta
          : (await awaitWithin(
              this.metadata.fetchCinemetaMeta('series', parsed.imdbId, forceFresh),
              Math.max(0, startedAt + META_BUDGET_MS - Date.now()),
              undefined,
            )) ?? this.metadata.staleCinemeta('series', parsed.imdbId);
        if (fallback?.name) displayTitles.push(fallback.name);
        if (fallback?.aliases) displayTitles.push(...fallback.aliases);
      }

      for (let i = localizedTitles.length - 1; i >= 0; i--) {
        const title = localizedTitles[i];
        if (title) {
          const existingIdx = displayTitles.indexOf(title);
          if (existingIdx !== -1) {
            displayTitles.splice(existingIdx, 1);
          }
          displayTitles.unshift(title);
        }
      }
    }

    displayTitles = [...new Set(displayTitles)];

    const targetTitle = displayTitles[0];
    const releaseYear = this.parser.extractReleaseYear(meta);
    const runtimeSeconds = this.parser.extractRuntimeSeconds(meta);
    const imdbAliases = this.parser.extractImdbAliases(type, parsed.imdbId, meta);
    const episodeTitle =
      parsed.season !== undefined && parsed.episode !== undefined
        ? this.parser.findEpisodeTitle(meta, parsed.season, parsed.episode)
        : undefined;

    const imdbQuery = parsed.imdbId;
    const textQuery = this.parser.buildTextQuery(type, parsed, targetTitle, releaseYear, episodeTitle);
    const textQueries = this.parser.buildTextQueryCandidates(type, parsed, displayTitles, releaseYear, episodeTitle);

    // Sempre construir as 3 queries otimizadas para o mid-path (Fase 2)
    const midPathQueries: string[] = [];
    if (imdbQuery) midPathQueries.push(imdbQuery);
    if (targetTitle) midPathQueries.push(targetTitle);
    
    const ptTitle = (localizedTitles || []).find(t => t && t !== targetTitle);
    if (ptTitle) midPathQueries.push(ptTitle);
    // Depois dos títulos: IMDb e título seguem como as queries principais da Fase 1
    midPathQueries.push(...imdbAliases);

    // Construir queries completas para Meilisearch (Fase 1) e slow-path (Fase 3)
    const queries: string[] = [];
    if (forceFresh) {
      queries.push(...midPathQueries);
      logReq(undefined, `🔍 Modo Mid-Patch (Bulk): Queries otimizadas: ${queries.join(' | ')}`);
    } else {
      queries.push(...midPathQueries);
      if (type.toLowerCase() !== 'movie' && parsed.season !== undefined && targetTitle) {
        const sPad = String(parsed.season).padStart(2, '0');
        const eCode = parsed.episode !== undefined ? `E${String(parsed.episode).padStart(2, '0')}` : '';
        const epQuery = `${targetTitle} S${sPad}${eCode}`;
        if (!queries.includes(epQuery)) queries.push(epQuery);
      }
      if (textQuery && !queries.includes(textQuery)) queries.push(textQuery);
      for (const q of textQueries) {
        if (!queries.includes(q)) queries.push(q);
      }
    }

    // Os sites são brasileiros: título só em japonês ou coreano não acha nada e ocupa a vaga de outro
    for (const list of [midPathQueries, queries]) {
      list.splice(0, list.length, ...list.filter((query) => LATIN_TEXT_REGEX.test(query)));
    }
    if (queries.length === 0) return [];

    // Biblioteca TorBox: a lista da conta sai já, em paralelo com a busca
    const libraryPromise = this.startAccountLibrary(options);
    // Guarda a lista assim que ela chega: a busca sem resultado gasta o prazo
    // todo, e sem isso a lista já pronta ficava de fora no fim.
    let libraryReady: TorboxTorrent[] | undefined;
    void libraryPromise?.then((items) => {
      libraryReady = items;
    });

    Object.assign(context, {
      targetTitles: displayTitles,
      imdbAliases,
      logName: targetTitle || queries[0] || id,
      releaseYear,
      episodeTitle,
      localizedTitles: localizedTitles.length > 0,
      ...this.parser.metaContext(meta, parsed),
      runtimeSeconds,
    });

    // Episódio que ainda não estreou: o que já está no índice basta, sem gastar o prazo nos sites
    const unaired = context.unairedAt !== undefined && !forceFresh;
    if (context.unairedAt) noteUnaired(context.unairedAt);

    const seen = new Set<string>();
    const sourceCounts = new Map<string, number>();

    const uniqueQueries = [...new Set(queries.filter(q => q.trim().length > 0))];
    logReq(context, `🚀 Iniciando busca multi-query (Bulk) para: [${uniqueQueries.join(', ')}]`);

    const fallbackTitle = targetTitle || queries[0] || id;

    // ═══════════════════════════════════════════════════════
    // FASE 1 — Cache (Meilisearch) + ping no /indexers/multi
    //   O multi sai junto com o cache: busca em tempo real, pode achar o que
    //   o cache ainda não tem, e o que ele raspa vai para o Meilisearch.
    // ═══════════════════════════════════════════════════════
    const textMidQueries = midPathQueries.filter((q) => q !== parsed.imdbId);
    const multiPromise = earlyImdbMulti
      ? this.search.combineMultiResults([
          earlyImdbMulti,
          textMidQueries.length > 0 ? this.search.startMultiSearch(textMidQueries, remainingMs(), context, multiOptions) : undefined,
        ])
      : this.search.startMultiSearch(midPathQueries, remainingMs(), context, multiOptions);
    const seriesTarget = type.toLowerCase() === 'movie' ? undefined : { season: parsed.season, episode: parsed.episode };
    const cacheTorrents = await this.search.fetchBulkMeilisearchResults(
      uniqueQueries.slice(0, MAX_CACHE_QUERIES),
      Math.min(CACHE_TIMEOUT_MS, Math.max(500, remainingMs())),
      seriesTarget,
      { primaryCount: CACHE_PRIMARY_QUERIES, extraGraceMs: CACHE_EXTRA_GRACE_MS, context },
    );
    const fetchedTorrents: TorrentLike[] = [...cacheTorrents];
    const cacheSufficient = this.hasSufficientResults(cacheTorrents, fallbackTitle, context);
    const streams = this.streamBuilder.collectStreamsFromTorrents(cacheTorrents, fallbackTitle, context, seen, sourceCounts, 150);
    const cacheHas4K = streams.some((stream) => stream.quality === '4K');
    // O que o cache já trouxe vai para a checagem do debrid enquanto o multi roda
    prefetchDebridAvailability(streams, options);

    // ═══════════════════════════════════════════════════════
    // FASE 2 — Multi
    //   Cache suficiente: espera o multi só por uma janela curta (mais longa
    //   quando o cache não tem 4K) e junta o que já voltou; o resto segue no
    //   servidor e alimenta o cache. Cache fraco: espera o multi até o prazo.
    // ═══════════════════════════════════════════════════════
    const graceMs = cacheHas4K ? MULTI_GRACE_MS : MULTI_GRACE_NO_4K_MS;
    // Cache vazio: a espera pelo multi para antes do fim e deixa o tempo da
    // Fase 3, que roda junto com o multi ainda aberto. Esperar o multi até o
    // prazo deixava só a folga dele (~1 s), menos que o PHASE3_MIN_MS.
    const multiWaitMs = (cacheSufficient && !forceFresh) || unaired
      ? Math.min(graceMs, Math.max(0, remainingMs()))
      : streams.length === 0
        ? Math.max(0, remainingMs() - PHASE3_MIN_MS - PHASE3_RESERVE_SLACK_MS)
        : Math.max(0, remainingMs());
    let multiResults = await awaitWithin(multiPromise, multiWaitMs, undefined);
    logReq(
      context,
      `📦 [Fase 1] cache: ${cacheTorrents.length} torrents (${cacheSufficient ? 'suficiente' : 'fraco'}` +
        `${cacheHas4K ? ', com 4K' : ', sem 4K'}); ` +
        `[Fase 2] multi: ${multiResults === undefined ? 'sem resposta no prazo' : `${multiResults.length} torrents`}`,
    );

    const addMultiResults = (results: TorrentLike[]) => {
      fetchedTorrents.push(...results);
      streams.push(
        ...this.streamBuilder.collectStreamsFromTorrents(
          results,
          fallbackTitle,
          context,
          seen,
          sourceCounts,
          Math.max(0, 150 - streams.length),
        ),
      );
    };
    if (multiResults) addMultiResults(multiResults);

    // O settle_ms conta torrents antes do nosso filtro: se nenhum serviu ao pedido,
    // espera o site cortado pelo que resta do prazo, até algum stream aparecer.
    // `until` interrompe a espera (os títulos atrasados podem resolver antes).
    const joinFollowups = async (until?: Promise<unknown>): Promise<void> => {
      while (streams.length === 0 && followups.length > 0) {
        const done = await awaitWithin(
          Promise.race([
            ...followups.map((followup) => followup.then((results) => ({ followup, results }))),
            ...(until ? [until.then(() => undefined)] : []),
          ]),
          Math.max(0, remainingMs()),
          undefined,
        );
        if (!done || streams.length > 0) return;
        const index = followups.indexOf(done.followup);
        if (index < 0) continue;
        followups.splice(index, 1);
        if (done.results) addMultiResults(done.results);
        logReq(context, `🕒 Sem stream no multi; o site cortado pelo settle_ms trouxe ${streams.length}`);
      }
    };
    const lateTitlesPromise =
      parsed.imdbId && displayTitles.length === 0 ? Promise.all([metaPromise, localizedPromise]) : undefined;

    // ═══════════════════════════════════════════════════════
    // FASE 3 — Indexers com melhor desempenho (como no original)
    //   Só quando cache e multi não trouxeram nada e ainda há tempo. Se o multi
    //   respondeu, tenta as queries de texto que ele não cobriu; se não
    //   respondeu, repete também as do mid-path.
    // ═══════════════════════════════════════════════════════
    if (streams.length === 0 && !unaired && remainingMs() < PHASE3_MIN_MS) noteIncompleteSearch('deadline');
    if (streams.length === 0 && !unaired && remainingMs() >= PHASE3_MIN_MS) {
      const extraQueries = textQueries.filter((q) => q && !midPathQueries.includes(q));
      const phase3Queries = (multiResults === undefined
        ? [...midPathQueries, ...extraQueries]
        : extraQueries
      ).slice(0, PHASE3_MAX_QUERIES);
      if (phase3Queries.length > 0) {
        const phase3Promise = this.search.fetchFastestIndexersSearch(phase3Queries, remainingMs(), context, multiOptions.onFollowup)
          .catch((error: unknown): TorrentLike[] => {
            logReq(context, `⚠️ Fase 3 falhou: ${error instanceof Error ? error.message : String(error)}`);
            return [];
          });
        const addPhase3Results = (results: TorrentLike[]) => {
          fetchedTorrents.push(...results);
          streams.push(
            ...this.streamBuilder.collectStreamsFromTorrents(results, fallbackTitle, context, seen, sourceCounts, 150),
          );
        };
        if (multiResults === undefined) {
          // O multi atrasado e a Fase 3 correm juntos. Se o multi chega primeiro
          // com streams, a resposta sai com ele: a Fase 3 (indexers frios levam
          // mais que o orçamento dela) segue em segundo plano e aquece o cache
          // do torrent-indexer. Antes, a resposta esperava as duas.
          const lateMultiPromise = awaitWithin(multiPromise, Math.max(0, remainingMs()), undefined);
          const first = await Promise.race([
            lateMultiPromise.then((results) => ({ phase: 'multi' as const, results })),
            phase3Promise.then((results) => ({ phase: 'phase3' as const, results })),
          ]);
          const lateMulti = first.phase === 'multi' ? first.results : await lateMultiPromise;
          if (lateMulti) {
            multiResults = lateMulti;
            addMultiResults(lateMulti);
          }
          if (first.phase === 'phase3') {
            addPhase3Results(first.results);
          } else if (streams.length === 0) {
            addPhase3Results(await phase3Promise);
          } else {
            logReq(context, `⚡ [Fase 3] multi atrasado trouxe ${streams.length} streams; a resposta não espera a Fase 3`);
          }
        } else {
          // A continuação do site cortado corre junto com a Fase 3: a primeira que
          // trouxer stream responde. Sem corte, joinFollowups volta na hora.
          await Promise.race([joinFollowups(lateTitlesPromise), phase3Promise]);
          if (streams.length === 0) addPhase3Results(await phase3Promise);
        }
      }
    }
    if (!unaired) await joinFollowups(lateTitlesPromise);
    const watchLate = (late: Promise<TorrentLike[] | undefined>) =>
      this.watchLateMultiResults(late, type, id, fallbackTitle, context, seen, cacheTorrents);
    if (multiResults === undefined) watchLate(multiPromise);

    // Títulos atrasados: a busca saiu sem eles (só por IMDb) e o filtro
    // descartou todo torrent sem IMDb. Chegando ainda no prazo, o filtro é
    // refeito sobre o que já voltou e as buscas por texto saem (Meilisearch e
    // multi). Sem prazo para isso, a busca fica marcada como incompleta.
    if (lateTitlesPromise) {
      const late = await awaitWithin(
        lateTitlesPromise,
        // Com streams já na mão (torrents com IMDb), espera só mais um META_BUDGET:
        // o Cinemeta fora do ar não pode empurrar toda resposta até o prazo.
        streams.length === 0 ? Math.max(0, remainingMs()) : Math.min(META_BUDGET_MS, Math.max(0, remainingMs())),
        undefined,
      );
      const lateTitles = late
        ? [...new Set([...(late[1] ?? []), ...this.parser.collectMetaTitles(late[0])])].filter(Boolean)
        : [];
      // A busca saiu sem títulos: os sites que não aceitam IMDb e os torrents
      // sem o campo imdb ficaram de fora. Ela só conta como completa se as
      // buscas por texto rodarem até o fim, senão um vazio aqui seria falso.
      let textSearchDone = false;
      if (late && lateTitles.length > 0) {
        context.targetTitles = lateTitles;
        context.imdbAliases = this.parser.extractImdbAliases(type, parsed.imdbId, late[0]);
        context.releaseYear = this.parser.extractReleaseYear(late[0]);
        const lateEpisodeTitle =
          parsed.season !== undefined && parsed.episode !== undefined
            ? this.parser.findEpisodeTitle(late[0], parsed.season, parsed.episode)
            : undefined;
        context.episodeTitle = lateEpisodeTitle;
        context.localizedTitles = (late[1] ?? []).length > 0;
        Object.assign(context, this.parser.metaContext(late[0], parsed));
        const before = streams.length;
        streams.push(
          ...this.streamBuilder.collectStreamsFromTorrents(
            fetchedTorrents,
            fallbackTitle,
            context,
            seen,
            sourceCounts,
            Math.max(0, 150 - streams.length),
          ),
        );
        const refiltered = streams.length - before;
        let fromText = 0;
        if (remainingMs() >= LATE_TEXT_MIN_MS) {
          const lateQueries = this.parser
            .buildTextQueryCandidates(type, parsed, lateTitles, context.releaseYear, lateEpisodeTitle)
            .filter((q) => q && !IMDB_QUERY_REGEX.test(q));
          const lateSearch = await this.search.fetchLateTextResults(lateQueries, lateTitles, remainingMs(), seriesTarget, context, multiOptions.onFollowup);
          textSearchDone = lateSearch.complete;
          if (lateSearch.results.length > 0) {
            fetchedTorrents.push(...lateSearch.results);
            const beforeText = streams.length;
            streams.push(
              ...this.streamBuilder.collectStreamsFromTorrents(
                lateSearch.results,
                fallbackTitle,
                context,
                seen,
                sourceCounts,
                Math.max(0, 150 - streams.length),
              ),
            );
            fromText = streams.length - beforeText;
          }
        }
        logReq(
          context,
          `🕒 Títulos chegaram depois do META_BUDGET (${Date.now() - startedAt}ms); ` +
            `filtro refeito: +${refiltered} streams; busca por texto: ` +
            `+${fromText} streams${textSearchDone ? '' : ' (incompleta: sem tempo ou sem resposta)'}`,
        );
      }
      if (!textSearchDone) noteIncompleteSearch('deadline');
      await joinFollowups();
    }

    // O site cortado que ainda não voltou deixa o título pendente (multi=pending)
    onFollowup = watchLate;
    followups.forEach(watchLate);

    // Aquecimento opcional de queries extras em background
    if (!forceFresh && WARM_EXTRA_QUERIES > 0) {
      const remainingQueries = textQueries
        .filter((q) => q && !midPathQueries.includes(q))
        .slice(0, Math.min(WARM_EXTRA_QUERIES, MAX_TEXT_QUERIES));
      if (remainingQueries.length > 0) {
        this.search.warmRemainingQueriesInBackground(remainingQueries, context);
      }
    }

    if (libraryPromise) {
      // A lista saiu junto com a busca; terminada a busca, espera por ela só uma
      // janela curta (dentro do prazo). Sem resposta, ela termina em segundo plano
      // e fica no cache da conta para o próximo pedido.
      const libraryWaitMs = Math.min(LIBRARY_WAIT_MS, Math.max(0, remainingMs()));
      const libraryItems = libraryReady ?? (await awaitWithin(libraryPromise, libraryWaitMs, undefined));
      if (libraryItems === undefined) {
        logReq(context, `🗃️ Biblioteca TorBox sem resposta no prazo; fica para o próximo pedido`);
        noteIncompleteSearch('library');
      } else {
        streams.push(...this.streamBuilder.mergeAccountLibrary(libraryItems, streams, fallbackTitle, context, seen, sourceCounts));
      }
    }

    if (unaired) {
      // Pacote sem episódio no nome não pode ter o que ainda não existe
      const certain = streams.filter((stream) => !stream.uncertainEpisode && !stream.opensEpisode);
      streams.splice(0, streams.length, ...certain);
    }

    if (streams.length === 0) {
      logReq(context, `⚠️ Nenhum resultado encontrado para '${id}' após todas as fases (${Date.now() - startedAt}ms).`);
      return [];
    }

    // A checagem de cache no debrid fica com o StreamController; a SourceService
    // a começa assim que esta fonte responde. Esperar por ela aqui fazia o
    // provedor passar do timeout da SourceService com o TorBox lento.
    logReq(context, `✅ Retornando ${streams.length} streams para '${id}' em ${Date.now() - startedAt}ms`);
    return streams;
  }

  /**
   * O multi passou da janela e a resposta saiu sem ele. Quando ele terminar, se
   * trouxe stream que a resposta não tinha (o 4K raspado em tempo real, por
   * exemplo), avisa o cache do /stream para não servir a versão antiga. O que
   * o cache (Fase 1) já tinha e os tetos cortaram não conta: a busca seguinte o
   * cortaria de novo. Enquanto o multi não termina, a resposta do título não fica
   * no cache do cliente.
   */
  private watchLateMultiResults(
    multiPromise: Promise<TorrentLike[] | undefined>,
    type: string,
    id: string,
    fallbackTitle: string,
    context: MatchContext,
    delivered: Set<string>,
    cacheTorrents: TorrentLike[],
  ): void {
    const stopPending = markLateResultsPending(type, id);
    void multiPromise
      .then((late) => {
        if (!late || late.length === 0) return;
        // Só o que a Fase 1 aceitou: uma cópia do cache recusada (ano ou imdb
        // errado, sem magnet) não impede a cópia certa que o multi trouxe.
        const inCache = new Set(
          cacheTorrents
            .filter((torrent) => this.parser.isRelevantTorrent(torrent, context) && this.streamBuilder.mapTorrentToStream(torrent, fallbackTitle, context))
            .map((torrent) => this.parser.getTorrentDedupKey(torrent)),
        );
        const unseen = late.filter((torrent) => {
          const key = this.parser.getTorrentDedupKey(torrent);
          return !key || !inCache.has(key);
        });
        const fresh = this.streamBuilder.collectStreamsFromTorrents(unseen, fallbackTitle, context, new Set(delivered), new Map(), 150);
        if (fresh.length === 0) return;
        const has4K = fresh.some((stream) => stream.quality === '4K');
        logReq(
          context,
          `🕒 Multi chegou depois da resposta com ${fresh.length} streams novos${has4K ? ' (com 4K)' : ''}; ` +
            'o próximo pedido busca de novo',
        );
        const hashes = fresh.map((stream) => streamInfoHash(stream));
        notifyLateResults(type, id, hashes.every(Boolean) ? (hashes as string[]) : undefined);
      })
      .catch((error: unknown) => {
        logReq(context, `⚠️ Multi atrasado falhou: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(stopPending);
  }

  /** Lista da conta TorBox quando o pedido tem token TorBox e a biblioteca está ligada. */
  private startAccountLibrary(options?: SourceFetchOptions): Promise<TorboxTorrent[]> | undefined {
    if (!LIBRARY_ENABLED || options?.debridProvider !== 'torbox' || !options.torboxToken) return undefined;
    return TorboxService.accountLibrary(options.torboxToken).catch((error) => {
      console.warn(
        `[TorrentIndexer] 🗃️ Falha ao listar a biblioteca TorBox: ${error instanceof Error ? error.message : String(error)}`,
      );
      noteIncompleteSearch('library');
      return [];
    });
  }


  private hasSufficientResults(results: TorrentLike[], query: string, context: MatchContext): boolean {
    if (results.length === 0) return false;
    
    const relevantResults = results.filter(r => this.parser.isRelevantTorrent(r, context));
    
    if (relevantResults.length < TorrentIndexerProvider.HYBRID_MIN_RESULTS) return false;
    
    const uniqueIndexers = this.catalog.collectIndexerSlugs(relevantResults);
    const isSufficient = uniqueIndexers.size >= TorrentIndexerProvider.HYBRID_MIN_INDEXERS;
    if (isSufficient) {
      logReq(context, `⚡ Fast-path aprovou '${query}': ${relevantResults.length} resultados válidos em ${uniqueIndexers.size} indexadores.`);
    }
    return isSufficient;
  }


  

  /** Estado para o /health detalhado: saúde dos indexers e tamanho dos caches, sem títulos nem tokens. */
  static diagnostics() {
    const now = Date.now();
    const catalog = IndexerCatalogClient.indexerCatalogCache;
    const failedAt = IndexerCatalogClient.indexerCatalogFailedAt;
    const parser = new TorrentParser();
    return {
      catalog: catalog
        ? {
            age_s: Math.round((now - catalog.ts) / 1000),
            multi: catalog.multi,
            indexers: catalog.indexers.map(({ name, healthy }) => {
              const slug = parser.normalizeIndexerSlug(name);
              const failure = IndexerHealth.indexerFailureState.get(slug);
              const perf = IndexerHealth.indexerPerformance.get(slug);
              return {
                name,
                healthy,
                consecutive_failures: failure?.consecutiveFailures ?? 0,
                cooldown_s: Math.max(0, Math.round(((failure?.cooldownUntil ?? 0) - now) / 1000)),
                avg_ms: perf ? Math.round(perf.avgMs) : null,
              };
            }),
          }
        : null,
      catalog_failed_s_ago: failedAt ? Math.round((now - failedAt) / 1000) : null,
      caches: {
        cinemeta: TitleMetadata.cinemetaCache.size,
        localized_titles: TitleMetadata.localizedTitleCache.size,
      },
    };
  }

  // Atalhos para os módulos, usados pelos testes que chamam o provider
  // diretamente. Código novo chama o módulo dono.
  static get cinemetaCache() { return TitleMetadata.cinemetaCache; }
  static get localizedTitleCache() { return TitleMetadata.localizedTitleCache; }
  static get searchCache() { return IndexerSearch.searchCache; }
  static get indexerPerformance() { return IndexerHealth.indexerPerformance; }
  static get indexerFailureState() { return IndexerHealth.indexerFailureState; }
  static get indexerCatalogCache() { return IndexerCatalogClient.indexerCatalogCache; }
  static set indexerCatalogCache(value: typeof IndexerCatalogClient.indexerCatalogCache) { IndexerCatalogClient.indexerCatalogCache = value; }
  static get indexerNamesCache() { return IndexerCatalogClient.indexerNamesCache; }
  static set indexerNamesCache(value: typeof IndexerCatalogClient.indexerNamesCache) { IndexerCatalogClient.indexerNamesCache = value; }
  static get indexerCatalogInFlight() { return IndexerCatalogClient.indexerCatalogInFlight; }
  static set indexerCatalogInFlight(value: typeof IndexerCatalogClient.indexerCatalogInFlight) { IndexerCatalogClient.indexerCatalogInFlight = value; }
  static get indexerCatalogFailedAt() { return IndexerCatalogClient.indexerCatalogFailedAt; }
  static set indexerCatalogFailedAt(value: typeof IndexerCatalogClient.indexerCatalogFailedAt) { IndexerCatalogClient.indexerCatalogFailedAt = value; }
  isRelevantTorrent(...args: Parameters<TorrentParser['isRelevantTorrent']>) { return this.parser.isRelevantTorrent(...args); }
  normalizeIndexerSlug(...args: Parameters<TorrentParser['normalizeIndexerSlug']>) { return this.parser.normalizeIndexerSlug(...args); }
  extractIndexerRawName(...args: Parameters<IndexerCatalogClient['extractIndexerRawName']>) { return this.catalog.extractIndexerRawName(...args); }
  indexerSupportsQuery(...args: Parameters<IndexerCatalogClient['indexerSupportsQuery']>) { return this.catalog.indexerSupportsQuery(...args); }
  fetchIndexerNames(...args: Parameters<IndexerHealth['fetchIndexerNames']>) { return this.health.fetchIndexerNames(...args); }
  shouldSkipIndexer(...args: Parameters<IndexerHealth['shouldSkipIndexer']>) { return this.health.shouldSkipIndexer(...args); }
  recordMultiCalls(...args: Parameters<IndexerHealth['recordMultiCalls']>) { return this.health.recordMultiCalls(...args); }
  fetchLocalizedTitleCandidates(...args: Parameters<TitleMetadata['fetchLocalizedTitleCandidates']>) { return this.metadata.fetchLocalizedTitleCandidates(...args); }
  cacheLocalizedTitleFailure(...args: Parameters<TitleMetadata['cacheLocalizedTitleFailure']>) { return this.metadata.cacheLocalizedTitleFailure(...args); }
  startMultiSearch(...args: Parameters<IndexerSearch['startMultiSearch']>) { return this.search.startMultiSearch(...args); }
  fetchFastestIndexersSearch(...args: Parameters<IndexerSearch['fetchFastestIndexersSearch']>) { return this.search.fetchFastestIndexersSearch(...args); }
  fetchSingleIndexerSearch(...args: Parameters<IndexerSearch['fetchSingleIndexerSearch']>) { return this.search.fetchSingleIndexerSearch(...args); }
  mapTorrentToStream(...args: Parameters<TorrentStreamBuilder['mapTorrentToStream']>) { return this.streamBuilder.mapTorrentToStream(...args); }
  selectBestTorrentFile(...args: Parameters<TorrentStreamBuilder['selectBestTorrentFile']>) { return this.streamBuilder.selectBestTorrentFile(...args); }
}
