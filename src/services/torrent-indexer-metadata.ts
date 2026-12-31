import { request } from 'undici';
import { BoundedMap } from '../utils/bounded-map.js';
import { parsePositiveInt, readEnv } from '../utils/env.js';
import { readJsonCapped } from '../utils/read-capped.js';
import { redactSecrets } from '../utils/redact-secrets.js';
import {
  noteIncompleteSearch,
  type CinemetaMeta,
  type LocalizedTitleCacheEntry,
} from './torrent-indexer-shared.js';
import type { TorrentParser } from './torrent-parser.js';

// Tetos dos caches em memória (antes cresciam sem limite durante a vida do processo)
const CINEMETA_CACHE_MAX_ENTRIES = 2000;
const LOCALIZED_TITLE_CACHE_MAX_ENTRIES = 5000;
/** Teto da resposta do Cinemeta e do TMDB (série longa no Cinemeta passa de 1 MB). */
const METADATA_MAX_BODY_BYTES = 16 * 1024 * 1024;

/**
 * Id do episódio seguinte ("tt0944947:1:10" → "tt0944947:2:1"), pelo metadado já em
 * memória. undefined no último episódio, ou quando o próximo ainda não estreou.
 */
export function nextEpisodeId(id: string): string | undefined {
  const [imdbId, seasonText, episodeText] = id.split(':');
  const season = Number(seasonText);
  const episode = Number(episodeText);
  if (!imdbId || !(season > 0) || !(episode > 0)) return undefined;
  const videos = TitleMetadata.cinemetaCache.get(`series:${imdbId}`)?.data.videos;
  if (!Array.isArray(videos)) return undefined;
  const aired = (wantedSeason: number, wantedEpisode: number) =>
    videos.some(
      (video) =>
        Number(video.season) === wantedSeason &&
        Number(video.episode) === wantedEpisode &&
        new Date(String(video.released ?? '')).getTime() <= Date.now(),
    );
  if (aired(season, episode + 1)) return `${imdbId}:${season}:${episode + 1}`;
  const isLast = !videos.some((video) => Number(video.season) === season && Number(video.episode) > episode);
  return isLast && aired(season + 1, 1) ? `${imdbId}:${season + 1}:1` : undefined;
}

/** Metadado do título: Cinemeta e títulos PT-BR do TMDB, com cache em memória. */
export class TitleMetadata {
  /** In-memory Cinemeta cache (shared across instances) */
  static cinemetaCache = new BoundedMap<string, { data: CinemetaMeta; ts: number }>(CINEMETA_CACHE_MAX_ENTRIES);
  private static readonly CINEMETA_TTL = 5 * 60 * 1000; // 5 min
  static localizedTitleCache = new BoundedMap<string, LocalizedTitleCacheEntry>(LOCALIZED_TITLE_CACHE_MAX_ENTRIES);
  private static readonly LOCALIZED_TITLE_CACHE_TTL_MS = parsePositiveInt(
    process.env.TORRENT_INDEXER_LOCALIZED_TITLE_CACHE_TTL_MS,
    7 * 24 * 60 * 60 * 1000,
  );
  // Falha do TMDB (timeout, rede, 429, 5xx) fica pouco tempo em cache: só o
  // bastante para não martelar a API, sem perder os títulos PT-BR por dias.
  private static readonly LOCALIZED_TITLE_FAILURE_TTL_MS = parsePositiveInt(
    process.env.TORRENT_INDEXER_LOCALIZED_TITLE_FAILURE_TTL_MS,
    5 * 60 * 1000,
  );
  private static readonly TMDB_TIMEOUT_MS = parsePositiveInt(
    process.env.TORRENT_INDEXER_TMDB_TIMEOUT_MS,
    5000,
  );
  private static readonly TMDB_API_READ_ACCESS_TOKEN = readEnv(
    'TMDB_API_READ_ACCESS_TOKEN',
    'TMDB_READ_ACCESS_TOKEN',
  );
  private static readonly TMDB_API_KEY = readEnv('TMDB_API_KEY');

  constructor(
    private readonly parser: TorrentParser,
  ) {}

  /** Metadado do Cinemeta guardado e ainda no TTL. */
  hasFreshCinemeta(type: string, id: string, forceFresh: boolean): boolean {
    if (forceFresh) return false;
    const cached = TitleMetadata.cinemetaCache.get(`${type}:${id}`);
    return Boolean(cached && Date.now() - cached.ts < TitleMetadata.CINEMETA_TTL);
  }

  /** Último metadado lido do Cinemeta, mesmo vencido (reserva quando a consulta atrasa). */
  staleCinemeta(type: string, id: string): CinemetaMeta | undefined {
    return TitleMetadata.cinemetaCache.get(`${type}:${id}`)?.data;
  }

  /** Últimos títulos PT-BR lidos do TMDB, mesmo vencidos; lista vazia se não houver. */
  staleLocalizedTitles(imdbId: string | undefined): string[] {
    if (!imdbId) return [];
    return TitleMetadata.localizedTitleCache.get(imdbId.trim().toLowerCase())?.titles ?? [];
  }

  async fetchCinemetaMeta(
    type: string,
    id: string,
    forceFresh = false,
  ): Promise<CinemetaMeta | undefined> {
    const cacheKey = `${type}:${id}`;
    const cached = forceFresh ? undefined : TitleMetadata.cinemetaCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < TitleMetadata.CINEMETA_TTL) {
      return cached.data;
    }

    const url = `https://v3-cinemeta.strem.io/meta/${encodeURIComponent(type)}/${encodeURIComponent(id)}.json`;

    try {
      const response = await request(url, {
        signal: AbortSignal.timeout(5000),
      });
      if (response.statusCode >= 400) {
        await response.body.dump().catch(() => undefined);
        noteIncompleteSearch('cinemeta');
        return undefined;
      }

      const payload = (await readJsonCapped(response.body, METADATA_MAX_BODY_BYTES)) as Record<string, unknown>;
      const meta = payload?.meta ?? payload;
      if (meta && typeof meta === 'object') {
        const result = meta as CinemetaMeta;
        // Quem lê `videos` conta com objetos: uma entrada nula derrubava a busca inteira
        if (Array.isArray(result.videos)) {
          result.videos = result.videos.filter((video) => Boolean(video) && typeof video === 'object');
        }
        if (!forceFresh) {
          TitleMetadata.cinemetaCache.set(cacheKey, { data: result, ts: Date.now() });
        }
        return result;
      }
    } catch (error) {
      // Erro do Cinemeta não derruba a busca, mas ela fica incompleta.
      console.warn(`[GuIndex] Cinemeta falhou (${cacheKey}): ${error instanceof Error ? error.message : String(error)}`);
      noteIncompleteSearch('cinemeta');
    }

    return undefined;
  }

  async fetchLocalizedTitleCandidates(imdbId: string, forceFresh = false): Promise<string[]> {
    const normalizedImdb = imdbId.trim().toLowerCase();
    if (!/^tt\d+$/.test(normalizedImdb)) {
      return [];
    }

    const cached = forceFresh ? undefined : TitleMetadata.localizedTitleCache.get(normalizedImdb);
    const cachedTtl = cached?.failed
      ? TitleMetadata.LOCALIZED_TITLE_FAILURE_TTL_MS
      : TitleMetadata.LOCALIZED_TITLE_CACHE_TTL_MS;
    if (cached && Date.now() - cached.ts < cachedTtl) {
      if (cached.failed) noteIncompleteSearch('tmdb');
      return cached.titles;
    }

    const readToken = TitleMetadata.TMDB_API_READ_ACCESS_TOKEN;
    const apiKey = TitleMetadata.TMDB_API_KEY;
    if (!readToken && !apiKey) {
      TitleMetadata.localizedTitleCache.set(normalizedImdb, { ts: Date.now(), titles: [] });
      return [];
    }

    const url = new URL(`https://api.themoviedb.org/3/find/${encodeURIComponent(normalizedImdb)}`);
    url.searchParams.set('external_source', 'imdb_id');
    url.searchParams.set('language', 'pt-BR');
    // A chave v3 só vai na query string; com o read token (v4) ela fica de fora.
    if (apiKey && !readToken) {
      url.searchParams.set('api_key', apiKey);
    }

    const titles = new Set<string>();

    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
      };
      if (readToken) {
        headers.Authorization = `Bearer ${readToken}`;
      }

      const response = await request(url.toString(), {
        signal: AbortSignal.timeout(TitleMetadata.TMDB_TIMEOUT_MS),
        headers,
      });

      if (response.statusCode < 200 || response.statusCode >= 300) {
        await response.body.dump().catch(() => undefined);
        console.warn(`[GuIndex] TMDB respondeu HTTP ${response.statusCode} para ${normalizedImdb}; sem títulos PT-BR por ora.`);
        return this.cacheLocalizedTitleFailure(normalizedImdb, forceFresh);
      }

      const payload = (await readJsonCapped(response.body, METADATA_MAX_BODY_BYTES)) as {
        movie_results?: Array<Record<string, unknown>>;
        tv_results?: Array<Record<string, unknown>>;
      };

      const resultEntries = [...(payload.movie_results ?? []), ...(payload.tv_results ?? [])];
      for (const entry of resultEntries) {
        const candidates = [
          this.parser.toString(entry.title),
          this.parser.toString(entry.name),
          this.parser.toString(entry.original_title),
          this.parser.toString(entry.original_name),
        ];

        for (const candidate of candidates) {
          const label = this.parser.sanitizeQuery(candidate ?? '');
          if (label) {
            titles.add(label);
          }
        }
      }
    } catch (error) {
      // Segue só com os títulos do Cinemeta; tenta o TMDB de novo depois do TTL curto.
      console.warn(`[GuIndex] Falha ao consultar o TMDB para ${normalizedImdb}:`, redactSecrets(error));
      return this.cacheLocalizedTitleFailure(normalizedImdb, forceFresh);
    }

    const result = Array.from(titles);
    if (!forceFresh) {
      TitleMetadata.localizedTitleCache.set(normalizedImdb, { ts: Date.now(), titles: result });
    }
    return result;
  }

  /** Guarda a falha do TMDB e devolve os títulos de uma leitura anterior, se houver. */
  cacheLocalizedTitleFailure(imdbId: string, forceFresh: boolean): string[] {
    noteIncompleteSearch('tmdb');
    // Os títulos de uma leitura anterior (vencida) continuam valendo até o TMDB voltar
    const previous = TitleMetadata.localizedTitleCache.get(imdbId)?.titles ?? [];
    if (!forceFresh) {
      TitleMetadata.localizedTitleCache.set(imdbId, { ts: Date.now(), titles: previous, failed: true });
    }
    return previous;
  }
}
