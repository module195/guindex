import { parsePositiveInt, readEnv } from '../utils/env.js';
import { IndexerCatalogClient } from './torrent-indexer-catalog.js';
import {
  parseCsvSet,
  noteIncompleteSearch,
  type MultiCall,
  type IndexerFailureState,
  type IndexerPerformanceEntry,
} from './torrent-indexer-shared.js';
import type { TorrentParser } from './torrent-parser.js';

/**
 * Histórico local de cada indexer (velocidade, falhas, cooldown) e a ordem de
 * prioridade que sai dele. O estado vale para o processo inteiro.
 */
export class IndexerHealth {
  private static readonly DISABLED_INDEXERS = parseCsvSet(
    readEnv('TORRENT_INDEXER_DISABLED_INDEXERS'),
    [],
  );
  private static readonly INDEXER_FAILURE_THRESHOLD = parsePositiveInt(
    readEnv('TORRENT_INDEXER_FAILURE_THRESHOLD', 'TORRENT_INDEXER_INDEXER_FAILURE_THRESHOLD'),
    2,
  );
  private static readonly INDEXER_FAILURE_COOLDOWN_MS = parsePositiveInt(
    readEnv('TORRENT_INDEXER_FAILURE_COOLDOWN_MS', 'TORRENT_INDEXER_INDEXER_FAILURE_COOLDOWN_MS'),
    // igual ao healthRetryAfter do torrent-indexer: os dois cooldowns ficam em
    // série, e um maior aqui escondia a volta que o servidor já liberou
    300_000,
  );
  static readonly indexerPerformance = new Map<string, IndexerPerformanceEntry>();
  static readonly indexerFailureState = new Map<string, IndexerFailureState>();

  constructor(
    private readonly parser: TorrentParser,
    private readonly catalog: IndexerCatalogClient,
  ) {}

  /**
   * Nomes dos indexers ativos, na ordem de prioridade. Com includeUnhealthy
   * false (caminho síncrono), pula os que o /sources?v=2 marca healthy:false.
   * O aquecimento em background continua chamando esses, senão o torrent-indexer
   * nunca mais veria uma chamada deles e eles não voltariam a ficar saudáveis.
   */
  async fetchIndexerNames(includeUnhealthy = true): Promise<string[]> {
    const catalog = await this.catalog.fetchIndexerCatalog();
    if (!catalog) {
      return [];
    }

    const names = catalog.indexers
      .filter((c) => includeUnhealthy || c.healthy)
      .map((c) => c.name)
      .filter((name) => !this.shouldSkipIndexer(name, false));
    return names.sort((a, b) => this.compareIndexerPriority(a, b));
  }

  /**
   * Até 4 indexers com média abaixo de 1,3x a média geral, na ordem de
   * compareIndexerPriority (sem histórico local: tier e p50_ms do catálogo).
   */
  pickFastestIndexers(indexers: string[]): string[] {
    const avgTimes = Array.from(IndexerHealth.indexerPerformance.values())
      .map((s) => s.avgMs)
      .filter((ms) => ms > 0);
    const overallAvg = avgTimes.length > 0
      ? avgTimes.reduce((a, b) => a + b, 0) / avgTimes.length
      : 500;
    const maxAllowedMs = overallAvg * 1.3;

    const selected = indexers
      .filter((name) => {
        const perf = IndexerHealth.indexerPerformance.get(this.parser.normalizeIndexerSlug(name));
        if (!perf || perf.avgMs === 0) return true;
        return perf.avgMs <= maxAllowedMs;
      })
      .slice(0, 4);
    return selected.length > 0 ? selected : indexers.slice(0, 6);
  }

  /** primary < secondary < desconhecido < reserve (reserva só depois dos demais). */
  private static tierRank(tier: string | undefined): number {
    switch (tier) {
      case 'primary': return 0;
      case 'secondary': return 1;
      case 'reserve': return 3;
      default: return 2;
    }
  }

  compareIndexerPriority(a: string, b: string): number {
    const slugA = this.parser.normalizeIndexerSlug(a);
    const slugB = this.parser.normalizeIndexerSlug(b);
    const statsA = IndexerHealth.indexerPerformance.get(slugA);
    const statsB = IndexerHealth.indexerPerformance.get(slugB);

    if (statsA && statsB) {
      const rateA = (statsA.hits + 1) / (statsA.samples + 2);
      const rateB = (statsB.hits + 1) / (statsB.samples + 2);
      const emptyRateA = statsA.samples > 0 ? statsA.emptyHits / statsA.samples : 0;
      const emptyRateB = statsB.samples > 0 ? statsB.emptyHits / statsB.samples : 0;
      const scoreA = rateA * 1000 - statsA.avgMs - emptyRateA * 120;
      const scoreB = rateB * 1000 - statsB.avgMs - emptyRateB * 120;

      if (scoreA !== scoreB) {
        return scoreB - scoreA;
      }
      if (statsA.lastDurationMs !== statsB.lastDurationMs) {
        return statsA.lastDurationMs - statsB.lastDurationMs;
      }
    } else if (statsA) {
      return -1;
    } else if (statsB) {
      return 1;
    } else {
      // Sem histórico local (processo recém-iniciado): usa o que o
      // torrent-indexer mede (/sources?v=2) — tier primeiro, depois p50_ms.
      const capA = this.catalog.getIndexerCapability(a);
      const capB = this.catalog.getIndexerCapability(b);
      const tierDiff = IndexerHealth.tierRank(capA?.tier) - IndexerHealth.tierRank(capB?.tier);
      if (tierDiff !== 0) return tierDiff;
      const p50A = capA?.p50Ms ?? Number.POSITIVE_INFINITY;
      const p50B = capB?.p50Ms ?? Number.POSITIVE_INFINITY;
      if (p50A !== p50B) return p50A < p50B ? -1 : 1;
    }

    return a.localeCompare(b);
  }

  isDisabledIndexer(indexerName: string): boolean {
    const slug = this.parser.normalizeIndexerSlug(indexerName);
    return !slug || IndexerHealth.DISABLED_INDEXERS.has(slug);
  }

  private isInCooldown(indexerName: string): boolean {
    const state = IndexerHealth.indexerFailureState.get(this.parser.normalizeIndexerSlug(indexerName));
    return Boolean(state && state.cooldownUntil > Date.now());
  }

  /**
   * `note` marca a busca como incompleta quando o indexer fica de fora pelo
   * cooldown. Quem filtra a lista inteira (fetchIndexerNames) passa false e
   * chama noteCooledDownIndexers só com os que a busca usaria.
   */
  shouldSkipIndexer(indexerName: string, note = true): boolean {
    if (this.isDisabledIndexer(indexerName)) return true;
    if (!this.isInCooldown(indexerName)) return false;
    if (note) noteIncompleteSearch('cooldown');
    return true;
  }

  /**
   * Marca a busca como incompleta se algum indexer saudável que aceitaria estas
   * queries está no cooldown local. Um indexer no cooldown que a busca nem
   * usaria (não aceita o tipo de query, desligado ou healthy:false) não conta.
   */
  noteCooledDownIndexers(queries: string[]): void {
    const catalog = IndexerCatalogClient.indexerCatalogCache;
    if (!catalog) return;
    const cooled = catalog.indexers.some(
      (c) =>
        c.healthy &&
        !this.isDisabledIndexer(c.name) &&
        this.isInCooldown(c.name) &&
        queries.some((q) => this.catalog.indexerSupportsQuery(c.name, q)),
    );
    if (cooled) noteIncompleteSearch('cooldown');
  }

  /**
   * Alimenta o histórico local (prioridade e cooldown) com o resultado de cada sub-chamada.
   * Uma resposta do multi traz várias queries por indexer, mas conta como uma só
   * observação de saúde: no máximo uma falha por indexer, e um "ok" em qualquer
   * query vence as falhas da mesma resposta. Sem isso, um 502 passageiro nas 3
   * queries de uma busca já fechava o limite de falhas seguidas.
   */
  recordMultiCalls(calls: MultiCall[], deadlineMs: number): void {
    const okSlugs = new Set<string>();
    const failedSlugs = new Set<string>();
    for (const call of calls) {
      if (typeof call.indexer !== 'string' || !call.indexer) continue;
      const slug = this.parser.normalizeIndexerSlug(call.indexer);
      const durationMs = typeof call.duration_ms === 'number' ? call.duration_ms : 0;
      if (call.state === 'ok') {
        okSlugs.add(slug);
        // replay do cache não diz nada sobre a velocidade do site; SHARED pegou
        // carona numa execução já em andamento e só mostra parte do tempo
        if (call.cache !== 'HIT' && call.cache !== 'SHARED') {
          this.recordIndexerPerformance(slug, durationMs, call.count ?? 0);
        }
      } else if (call.state === 'error') {
        const status = call.status ?? 0;
        if (status >= 500 || status === 403 || status === 429) {
          failedSlugs.add(slug);
        }
        this.recordIndexerPerformance(slug, durationMs, 0);
      } else if (call.state === 'timeout' && call.reason === 'not_started') {
        // ficou na fila do multi até o prazo, o site nem foi chamado
        continue;
      } else if (call.state === 'timeout') {
        // A sub-chamada segue rodando no servidor e ainda vai para o cache dele,
        // mas o site foi lento: entra no histórico com pelo menos o prazo, para
        // a Fase 3 não o tratar como rápido.
        this.recordIndexerPerformance(slug, Math.max(durationMs, deadlineMs), 0);
      } else if (call.state === 'background' && call.reason === 'settle' && durationMs > 0) {
        // Cortado pelo settle_ms ainda rodando: não é falha, mas levou pelo menos
        // isso. O que nem tinha saído da fila (0) não diz nada do site.
        this.recordIndexerPerformance(slug, durationMs, 0);
      }
    }
    for (const slug of okSlugs) this.clearIndexerFailure(slug);
    for (const slug of failedSlugs) {
      if (!okSlugs.has(slug)) this.recordIndexerFailure(slug);
    }
  }

  recordIndexerFailure(indexerSlug: string): void {
    noteIncompleteSearch('indexer');
    const current = IndexerHealth.indexerFailureState.get(indexerSlug);
    const nextFailures = (current?.consecutiveFailures ?? 0) + 1;
    const shouldCooldown = nextFailures >= IndexerHealth.INDEXER_FAILURE_THRESHOLD;

    IndexerHealth.indexerFailureState.set(indexerSlug, {
      consecutiveFailures: nextFailures,
      cooldownUntil: shouldCooldown
        ? Date.now() + IndexerHealth.INDEXER_FAILURE_COOLDOWN_MS
        : 0,
    });
    if (shouldCooldown && !(current && current.cooldownUntil > Date.now())) {
      console.warn(
        `[GuIndex] 🧊 Indexer ${indexerSlug} no cooldown local por ${Math.round(IndexerHealth.INDEXER_FAILURE_COOLDOWN_MS / 1000)}s ` +
          `(${nextFailures} falhas seguidas)`,
      );
    }
  }

  clearIndexerFailure(indexerSlug: string): void {
    const current = IndexerHealth.indexerFailureState.get(indexerSlug);
    if (!current) {
      return;
    }

    if (current.consecutiveFailures === 0 && current.cooldownUntil === 0) {
      return;
    }
    if (current.cooldownUntil > 0) {
      console.info(`[GuIndex] 🧊 Indexer ${indexerSlug} saiu do cooldown local (respondeu ok)`);
    }

    IndexerHealth.indexerFailureState.set(indexerSlug, {
      consecutiveFailures: 0,
      cooldownUntil: 0,
    });
  }

  recordIndexerPerformance(indexerSlug: string, durationMs: number, resultCount: number): void {
    const current = IndexerHealth.indexerPerformance.get(indexerSlug);
    const next: IndexerPerformanceEntry = current
      ? {
          avgMs: current.avgMs * 0.7 + durationMs * 0.3,
          samples: current.samples + 1,
          hits: current.hits + (resultCount > 0 ? 1 : 0),
          emptyHits: current.emptyHits + (resultCount === 0 ? 1 : 0),
          lastDurationMs: durationMs,
          lastSeenAt: Date.now(),
        }
      : {
          avgMs: durationMs,
          samples: 1,
          hits: resultCount > 0 ? 1 : 0,
          emptyHits: resultCount === 0 ? 1 : 0,
          lastDurationMs: durationMs,
          lastSeenAt: Date.now(),
        };

    IndexerHealth.indexerPerformance.set(indexerSlug, next);
  }
}
