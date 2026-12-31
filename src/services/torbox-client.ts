/**
 * Lightweight TorBox API client (torrents + WebDL).
 * Implements only what we need for the addon.
 */

import { getGlobalDispatcher, interceptors, request, type Dispatcher } from 'undici';
import { timeStep } from './playback-timing.js';
import { readTextCapped } from '../utils/read-capped.js';
import { debridApiToken } from './access-key.js';
import { DebridAuthError } from '../models/debrid-model.js';

/**
 * undici 7 tirou `maxRedirections` do request(); o redirect agora é um interceptor.
 * Compomos sobre o dispatcher global a cada chamada para continuar a respeitar
 * um MockAgent/ProxyAgent definido com setGlobalDispatcher.
 */
const redirectDispatcher = (maxRedirections: number): Dispatcher =>
  getGlobalDispatcher().compose(interceptors.redirect({ maxRedirections }));

/** Token recusado: 401 com BAD_TOKEN, ou 403 com AUTH_ERROR. O 403 de plano sem o recurso fica de fora. */
function torboxError(prefix: string, statusCode: number, body: string): Error {
  const message = `${prefix} failed: ${statusCode} ${body}`;
  const refused = statusCode === 401 || /"error"\s*:\s*"(?:BAD_TOKEN|AUTH_ERROR|NO_AUTH)"/.test(body);
  return refused ? new DebridAuthError(message) : new Error(message);
}

/** Teto da resposta: a lista de uma conta com mil torrents, com os arquivos, passa de alguns MB. */
const MAX_BODY_BYTES = 64 * 1024 * 1024;

export type TorboxDownloadState =
  | 'downloading'
  | 'uploading'
  | 'stalled'
  | 'paused'
  | 'completed'
  | 'cached'
  | 'metaDL'
  | 'checkingResumeData'
  | string;

export interface TorboxFile {
  id?: number;
  name?: string;
  short_name?: string;
  path?: string;
  size?: number;
  opensubtitles_hash?: string;
}

export interface TorboxTorrent {
  id: number;
  hash: string;
  name?: string;
  size?: number;
  download_finished?: boolean;
  download_present?: boolean;
  progress?: number;
  download_state?: TorboxDownloadState;
  /** Data em que o torrent entrou na conta (ISO 8601) */
  created_at?: string;
  files?: TorboxFile[];
}

export interface TorboxWebDl extends TorboxTorrent {
  web_id?: number;
  original_url?: string;
}

export interface CheckCachedItem {
  name?: string;
  size?: number;
  hash?: string;
  /** Só com list_files=true */
  files?: TorboxFile[];
}

interface ApiResponse<T> {
  success?: boolean;
  data?: T;
  detail?: string;
  error?: string;
}

export interface TorboxClientOptions {
  token: string;
}

export class TorboxClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly userAgent: string;
  // Chamadas de play (o player espera); a checagem de cache passa o próprio timeout
  private readonly requestTimeout = 15000; // ms

  constructor(options: TorboxClientOptions) {
    this.token = debridApiToken(options.token, 'torbox');
    this.baseUrl = 'https://api.torbox.app';
    this.userAgent = 'guindex-rd';
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      'X-API-Key': this.token,
      'User-Agent': this.userAgent
    };
  }

  private async get<T>(
    path: string,
    search?: Record<string, string | number | boolean | string[]>,
    timeoutMs = this.requestTimeout
  ): Promise<T> {
    const url = new URL(this.baseUrl + path);
    if (search) {
      for (const [key, value] of Object.entries(search)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
          value.forEach((v) => url.searchParams.append(key, String(v)));
        } else {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const res = await request(url.toString(), {
      headers: this.headers(),
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs
    });
    const bodyText = await readTextCapped(res.body, MAX_BODY_BYTES);

    if (res.statusCode >= 400) {
      throw torboxError(`TorBox GET ${path}`, res.statusCode, bodyText);
    }

    const parsed = (bodyText ? JSON.parse(bodyText) : {}) as ApiResponse<T>;
    if (parsed.success === false || parsed.error) {
      throw new Error(`TorBox error: ${parsed.error ?? parsed.detail ?? 'unknown'}`);
    }
    return (parsed.data ?? (parsed as unknown as T)) as T;
  }

  private async post<T>(path: string, form: Record<string, string | number | boolean>): Promise<T> {
    const url = this.baseUrl + path;
    const formData = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) {
      formData.append(k, String(v));
    }

    const res = await request(url, {
      method: 'POST',
      headers: {
        ...this.headers(),
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: formData.toString(),
      headersTimeout: this.requestTimeout,
      bodyTimeout: this.requestTimeout
    });

    const bodyText = await readTextCapped(res.body, MAX_BODY_BYTES);
    if (res.statusCode >= 400) {
      throw torboxError(`TorBox POST ${path}`, res.statusCode, bodyText);
    }

    const parsed = (bodyText ? JSON.parse(bodyText) : {}) as ApiResponse<T>;
    if (parsed.success === false || parsed.error) {
      throw new Error(`TorBox error: ${parsed.error ?? parsed.detail ?? 'unknown'}`);
    }
    return (parsed.data ?? (parsed as unknown as T)) as T;
  }

  /**
   * Hashes cacheados no TorBox; os que não estão no cache não voltam na lista.
   * `timeoutMs` substitui o timeout padrão (a checagem pode rodar em segundo plano).
   */
  async checkTorrentsCached(hashes: string[], listFiles = false, timeoutMs?: number): Promise<CheckCachedItem[]> {
    if (!hashes.length) return [];
    const data = await this.get<CheckCachedItem[] | Record<string, CheckCachedItem> | null>(
      '/v1/api/torrents/checkcached',
      {
        hash: hashes,
        format: 'list',
        list_files: listFiles
      },
      timeoutMs
    );
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== 'object') return [];
    // format=object: chave é o hash
    return Object.entries(data).map(([hash, item]) => ({ hash, ...(item ?? {}) }));
  }

  async createTorrent(magnet: string): Promise<{ torrent_id: number; hash: string }> {
    return timeStep('criar', () =>
      this.post<{ torrent_id: number; hash: string }>('/v1/api/torrents/createtorrent', {
        magnet,
        allow_zip: false
      })
    );
  }

  /**
   * Torrents da conta (sem id); o mylist sem id devolve uma lista. Sem
   * bypass_cache o TorBox devolve a lista guardada dele, sem o torrent recém
   * adicionado; o guindex já guarda a lista por 2 min por token.
   */
  async listTorrents(limit = 1000): Promise<TorboxTorrent[]> {
    const data = await timeStep('lista_conta', () =>
      this.get<TorboxTorrent[] | TorboxTorrent>('/v1/api/torrents/mylist', { limit, bypass_cache: true })
    );
    return Array.isArray(data) ? data : [];
  }

  async getTorrent(id: number): Promise<TorboxTorrent> {
    return timeStep('mylist', () => this.get<TorboxTorrent>('/v1/api/torrents/mylist', { id, bypass_cache: true }));
  }

  async requestDownloadLink(params: { torrentId: number; fileId?: number; userIp?: string }): Promise<string> {
    return timeStep('requestdl', () =>
      this.fetchLink('requestDownloadLink', '/v1/api/torrents/requestdl', 'torrent_id', params.torrentId, params)
    );
  }

  async createWebDl(link: string, name?: string): Promise<{ webdownload_id: number; hash: string }> {
    return timeStep('criar', () =>
      this.post<{ webdownload_id: number; hash: string }>('/v1/api/webdl/createwebdownload', {
        link,
        name: name ?? '',
        as_queued: false
      })
    );
  }

  async getWebDl(id: number): Promise<TorboxWebDl> {
    return timeStep('mylist', () => this.get<TorboxWebDl>('/v1/api/webdl/mylist', { id, bypass_cache: true }));
  }

  async requestWebDlLink(params: { webId: number; fileId?: number; userIp?: string }): Promise<string> {
    return timeStep('requestdl', () =>
      this.fetchLink('requestWebDlLink', '/v1/api/webdl/requestdl', 'web_id', params.webId, params)
    );
  }

  /**
   * Pede o link de download (torrent ou WebDL; os dois requestdl respondem
   * igual). O link vem no JSON (data/link/download), no Location ou no corpo.
   */
  private async fetchLink(
    label: string,
    path: string,
    idParam: 'torrent_id' | 'web_id',
    id: number,
    params: { fileId?: number; userIp?: string }
  ): Promise<string> {
    const url = new URL(this.baseUrl + path);
    url.searchParams.set('token', this.token);
    url.searchParams.set(idParam, String(id));
    if (params.fileId !== undefined) url.searchParams.set('file_id', String(params.fileId));
    if (params.userIp) url.searchParams.set('user_ip', params.userIp);
    url.searchParams.set('zip_link', 'false');

    const res = await request(url.toString(), {
      headers: this.headers(),
      dispatcher: redirectDispatcher(2),
      headersTimeout: this.requestTimeout,
      bodyTimeout: this.requestTimeout
    });
    const locationHeader = res.headers['location'];
    const text = await readTextCapped(res.body, MAX_BODY_BYTES);

    let parsedLink: string | undefined;
    if (text?.trim().startsWith('{')) {
      try {
        const json = JSON.parse(text);
        parsedLink = json?.data || json?.link || json?.download;
        console.debug(`[TorBox] ${label} JSON`, {
          status: res.statusCode,
          [idParam]: id,
          fileId: params.fileId,
          success: json?.success,
          error: json?.error,
          detail: json?.detail,
          // Só se veio: o link é temporário, mas baixa o arquivo sem senha
          hasLink: Boolean(parsedLink)
        });
      } catch {
        console.debug(`[TorBox] ${label}: resposta não é JSON (${text.length} caracteres)`);
      }
    }

    const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;
    const linkCandidate = parsedLink || location || text?.trim();
    if (res.statusCode >= 400 || !linkCandidate) {
      throw new Error(`TorBox ${label} failed: ${res.statusCode} ${text.slice(0, 200)}`);
    }
    return this.normalizeLink(linkCandidate);
  }

  private normalizeLink(link: string): string {
    if (!link) throw new Error('Empty link from TorBox');
    let normalized = link.trim();
    if (normalized.startsWith('//')) {
      normalized = 'https:' + normalized;
    }
    if (!/^https?:\/\//i.test(normalized)) {
      throw new Error(`Invalid link format from TorBox: ${normalized.slice(0, 200)}`);
    }
    return normalized;
  }
}
