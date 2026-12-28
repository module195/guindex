import { request } from 'undici';
import { parsePositiveInt } from '../utils/env.js';
import { readJsonCapped } from '../utils/read-capped.js';
import { torrentIndexerDispatcher } from './torrent-indexer-http.js';
import {
  TI_MAX_BODY_BYTES,
  IMDB_QUERY_REGEX,
  noteIncompleteSearch,
  type TorrentLike,
  type IndexerCapability,
  type IndexerCatalog,
} from './torrent-indexer-shared.js';
import type { TorrentParser } from './torrent-parser.js';

/**
 * Catálogo do torrent-indexer (/sources?v=2): capacidades e saúde de cada indexer,
 * e como reconhecer o indexer de um torrent. O estado vale para o processo inteiro.
 */
export class IndexerCatalogClient {
  static indexerNamesCache:
    | { ts: number; names: string[] }
    | undefined;
  /** Capacidades e saúde dos indexers, lidas de /sources?v=2 */
  static indexerCatalogCache: IndexerCatalog | undefined;
  /** Consulta ao /sources em andamento: pedidos simultâneos esperam a mesma. */
  static indexerCatalogInFlight: Promise<IndexerCatalog | undefined> | undefined;
  /** Última falha do /sources: até CATALOG_RETRY_MS depois dela, não tenta de novo. */
  static indexerCatalogFailedAt = 0;
  // Vale para o catálogo do /sources?v=2, que traz a saúde de cada indexer,
  // então fica curto (antes eram 10 min só para a lista de nomes).
  private static readonly INDEXER_NAMES_CACHE_TTL_MS = parsePositiveInt(
    process.env.TORRENT_INDEXER_INDEXERS_CACHE_TTL_MS,
    120_000,
  );
  // O /sources fica no caminho do multi: timeout curto, dentro do orçamento.
  private static readonly CATALOG_TIMEOUT_MS = parsePositiveInt(
    process.env.TORRENT_INDEXER_SOURCES_TIMEOUT_MS,
    1500,
  );
  private static readonly CATALOG_RETRY_MS = 10_000;

  constructor(
    private readonly baseUrl: string,
    private readonly parser: TorrentParser,
  ) {}

  /**
   * Busca o catálogo do /sources?v=2 no boot, para o 1º /stream não esperar por
   * ele antes de enviar o multi (+0,66 s medidos). Falha não impede o boot: o
   * pedido seguinte tenta de novo depois do CATALOG_RETRY_MS.
   */
  async warmUp(): Promise<void> {
    if (!IndexerCatalogClient.indexerCatalogCache) await this.refreshIndexerCatalog();
  }

  /**
   * Catálogo do /sources?v=2. Vencido, sai o antigo na hora e a atualização
   * corre em segundo plano; sem nenhum, espera uma consulta só, compartilhada
   * pelos pedidos simultâneos. Depois de uma falha, fica CATALOG_RETRY_MS sem
   * tentar de novo, para um torrent-indexer fora do ar não custar um timeout
   * a cada pedido.
   */
  async fetchIndexerCatalog(): Promise<IndexerCatalog | undefined> {
    const cached = IndexerCatalogClient.indexerCatalogCache;
    const now = Date.now();
    if (cached && cached.indexers.length > 0) {
      if (now - cached.ts >= IndexerCatalogClient.INDEXER_NAMES_CACHE_TTL_MS) {
        void this.refreshIndexerCatalog();
      }
      return cached;
    }
    const catalog = await this.refreshIndexerCatalog();
    // A consulta pode ser de outro pedido (em voo, compartilhada): a falha
    // marca este também, já que o sinal de busca incompleta é por pedido.
    if (!catalog) noteIncompleteSearch('sources');
    return catalog;
  }

  private refreshIndexerCatalog(): Promise<IndexerCatalog | undefined> {
    const inFlight = IndexerCatalogClient.indexerCatalogInFlight;
    if (inFlight) return inFlight;
    const cached = IndexerCatalogClient.indexerCatalogCache;
    if (Date.now() - IndexerCatalogClient.indexerCatalogFailedAt < IndexerCatalogClient.CATALOG_RETRY_MS) {
      return Promise.resolve(cached);
    }
    const pending = this.requestIndexerCatalog()
      .then((catalog) => {
        if (!catalog) {
          IndexerCatalogClient.indexerCatalogFailedAt = Date.now();
          return IndexerCatalogClient.indexerCatalogCache;
        }
        IndexerCatalogClient.indexerCatalogFailedAt = 0;
        IndexerCatalogClient.indexerCatalogCache = catalog;
        // getDomainToIndexerMap usa os nomes para reconhecer o indexer pelo domínio
        IndexerCatalogClient.indexerNamesCache = {
          ts: catalog.ts,
          names: catalog.indexers.map((c) => c.name),
        };
        return catalog;
      })
      .finally(() => {
        IndexerCatalogClient.indexerCatalogInFlight = undefined;
      });
    IndexerCatalogClient.indexerCatalogInFlight = pending;
    return pending;
  }

  /**
   * Uma consulta ao /sources?v=2; undefined em erro, timeout ou catálogo vazio.
   * Um torrent-indexer antigo ignora o v=2 e responde só indexer_names: aí as
   * capacidades ficam desconhecidas e o /indexers/multi não é usado.
   */
  private async requestIndexerCatalog(): Promise<IndexerCatalog | undefined> {
    try {
      const response = await request(`${this.baseUrl}/sources?v=2`, {
        dispatcher: torrentIndexerDispatcher(),
        signal: AbortSignal.timeout(IndexerCatalogClient.CATALOG_TIMEOUT_MS),
        headers: { Accept: 'application/json' },
      });
      if (response.statusCode >= 400) {
        await response.body.dump().catch(() => undefined);
        console.warn(`[GuIndex] ⚠️ /sources?v=2 respondeu HTTP ${response.statusCode}`);
        noteIncompleteSearch('sources');
        return undefined;
      }
      const payload = (await readJsonCapped(response.body, TI_MAX_BODY_BYTES)) as Record<string, unknown>;
      const catalog = this.parser.parseIndexerCatalog(payload);
      return catalog && catalog.indexers.length > 0 ? catalog : undefined;
    } catch (error) {
      console.warn(`[GuIndex] ⚠️ /sources?v=2 falhou: ${error instanceof Error ? error.message : String(error)}`);
      noteIncompleteSearch('sources');
      return undefined;
    }
  }

  getIndexerCapability(indexerName: string): IndexerCapability | undefined {
    const slug = this.parser.normalizeIndexerSlug(indexerName);
    return IndexerCatalogClient.indexerCatalogCache?.indexers.find(
      (c) => this.parser.normalizeIndexerSlug(c.name) === slug,
    );
  }

  /** false só quando o /sources?v=2 diz que o indexer não aceita esse tipo de query */
  indexerSupportsQuery(indexerName: string, query: string): boolean {
    const capability = this.getIndexerCapability(indexerName);
    if (!capability) {
      return true;
    }
    return IMDB_QUERY_REGEX.test(query.trim())
      ? capability.supportsImdb !== false
      : capability.supportsText !== false;
  }

  collectIndexerSlugs(results: TorrentLike[]): Set<string> {
    const names = new Set<string>();
    for (const torrent of results) {
      const raw = this.extractIndexerRawName(torrent);
      if (!raw) {
        continue;
      }
      const normalized = this.parser.normalizeIndexerSlug(raw);
      if (normalized) {
        names.add(normalized);
      }
    }
    return names;
  }

  private getDomainToIndexerMap(): Record<string, string> {
    // Domínio (sem www, TLD, sufixo -vN, pontos e hífens) → indexer do
    // torrent-indexer. O `site` de cada indexer no /sources?v=2 manda; a lista
    // fixa vale quando o /sources não respondeu e para domínios antigos
    // (bludvfilmes1, torrentsfilmehds) que ainda aparecem no Meilisearch.
    const map: Record<string, string> = {
      'bludv': 'bludv_ru',
      'bludvfilmes1': 'bludv_ru',
      'redestorrents': 'rede_torrent',
      'starckfilmes': 'starck-filmes',
      'catalogobetor': 'betor',
      'torrentdosfilmes': 'torrent-dos-filmes',
      'comando1': 'comando_torrents',
      'torrentfilmehds': 'torrentfilmeshds',
      'torrentsfilmehds': 'torrentfilmeshds',
    };

    const cachedNames = IndexerCatalogClient.indexerNamesCache?.names;
    if (Array.isArray(cachedNames)) {
      for (const name of cachedNames) {
        const slug = this.parser.normalizeIndexerSlug(name);
        const baseDomain = slug.replace(/[^a-z0-9]/g, '');
        if (baseDomain && !map[baseDomain]) {
          map[baseDomain] = slug;
        }
      }
    }
    for (const indexer of IndexerCatalogClient.indexerCatalogCache?.indexers ?? []) {
      const key = indexer.site ? siteKey(indexer.site) : undefined;
      if (key) map[key] = this.parser.normalizeIndexerSlug(indexer.name);
    }
    return map;
  }

  /** Nome legível do indexer: o `label` do /sources?v=2 ou a tabela do parser. */
  indexerLabel(slug: string): string | undefined {
    const fromCatalog = IndexerCatalogClient.indexerCatalogCache?.indexers.find(
      (indexer) => indexer.label && this.parser.normalizeIndexerSlug(indexer.name) === slug
    )?.label;
    return fromCatalog ?? this.parser.indexerLabel(slug);
  }

  /** Nome do site da página de detalhes, com a mesma grafia do indexer que o raspa. */
  siteLabel(torrent: TorrentLike): string | undefined {
    const details = (torrent as Record<string, unknown>).details;
    const key = typeof details === 'string' && details.startsWith('http') ? siteKey(details) : undefined;
    const slug = key && this.getDomainToIndexerMap()[key];
    return slug ? this.indexerLabel(this.parser.normalizeIndexerSlug(slug)) : undefined;
  }

  extractIndexerRawName(torrent: TorrentLike): string | undefined {
    const record = torrent as Record<string, unknown>;
    const candidate =
      record.indexer ||
      record.indexerName ||
      record.indexer_name ||
      record.source ||
      record.provider ||
      record.origin ||
      record.site;

    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }

    const detailsUrl = record.details;
    if (typeof detailsUrl === 'string' && detailsUrl.startsWith('http')) {
      const baseDomain = siteKey(detailsUrl);
      return baseDomain && (this.getDomainToIndexerMap()[baseDomain] ?? baseDomain);
    }

    return undefined;
  }
}

/**
 * Chave de um site pelo domínio: sem www, TLD, sufixo -vN, pontos e hífens
 * ("https://starckfilmes-v29.com/" → "starckfilmes"). Os sites trocam de
 * domínio assim, e a chave continua a mesma.
 */
function siteKey(url: string): string | undefined {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    return host.replace(/\.[^.]+$/, '').replace(/-v?\d+$/, '').replace(/[.-]/g, '').toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}
