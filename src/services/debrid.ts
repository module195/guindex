/**
 * O que o controller e o prefetch pedem a um debrid, igual para TorBox e
 * Real-Debrid. O que é de um só (bloqueio infringing_file do RD, links WebDL do
 * TorBox) vira uma resposta neutra no outro, em vez de um `if` por provedor
 * em quem chama.
 */

import type { DebridProvider, DebridTorrentDetails, DirectLink } from '../models/debrid-model.js';
import { DEFAULT_DEBRID_PROVIDER } from '../models/debrid-model.js';
import type { StreamContext } from '../models/source-model.js';
import { RealDebridService } from './realdebrid-service.js';
import { TorboxService } from './torbox-service.js';

export interface CacheCheck {
  cached: Set<string>;
  /** Hashes cuja consulta falhou: ficam sem resposta, não como "não cacheados". */
  unknown: Set<string>;
}

export interface PlaybackRequest {
  magnet?: string;
  /** Link HTTP (WebDL), para quem tem `playsHttpLinks`. */
  url?: string;
  token: string;
  context?: StreamContext;
  userIp?: string;
}

export interface DebridBackend {
  readonly provider: DebridProvider;
  /** Toca links HTTP (WebDL) além de magnets. */
  readonly playsHttpLinks: boolean;
  /** Corta a lista de streams em `limit` (TorBox, para a resposta não pesar). */
  readonly trimsResponse: boolean;
  /** Informa tamanho e lista de arquivos dos torrents em cache (`knownDetails`, `fetchFileLists`). */
  readonly listsFiles: boolean;
  /**
   * O que já se sabe da disponibilidade, sem consultar nada. undefined quando
   * não há nada em memória para esse token.
   */
  knownAvailability(token: string): ((hash: string) => boolean | undefined) | undefined;
  /**
   * Consulta a disponibilidade. `onAnswer` recebe cada hash assim que o debrid
   * responde, quando ele responde aos poucos. undefined: sem resposta nenhuma.
   */
  checkCached(
    hashes: string[],
    token?: string,
    onAnswer?: (hash: string, isCached: boolean) => void
  ): Promise<CacheCheck | undefined>;
  /** Tamanho, nome e arquivos do torrent já em memória, sem consultar nada. */
  knownDetails(hash: string, token: string): DebridTorrentDetails | undefined;
  /**
   * Pede a lista de arquivos desses torrents em cache e a deixa em `knownDetails`.
   * A que falha fica marcada (`files: null`); a promise não rejeita.
   */
  fetchFileLists(hashes: string[], token: string): Promise<void>;
  /** O debrid recusou o token há pouco: inválido, vencido ou conta bloqueada. */
  isTokenRefused(token: string): boolean;
  /** O debrid já recusou esse arquivo. */
  isBlocked(hash: string, context?: StreamContext): boolean;
  resolvePlayback(request: PlaybackRequest): Promise<DirectLink>;
}

const torbox: DebridBackend = {
  provider: 'torbox',
  playsHttpLinks: true,
  trimsResponse: true,
  listsFiles: true,
  knownAvailability: () => (hash) => TorboxService.knownAvailability(hash),
  checkCached: (hashes, token, onAnswer) => TorboxService.checkCachedInfoHashes(hashes, token, onAnswer),
  knownDetails: (hash, token) => TorboxService.knownDetails(hash, token),
  fetchFileLists: (hashes, token) => TorboxService.fetchFileLists(hashes, token),
  isTokenRefused: (token) => TorboxService.isTokenRefused(token),
  isBlocked: () => false,
  async resolvePlayback({ magnet, url, token, context, userIp }) {
    const service = new TorboxService(token, { userIp });
    if (url && !magnet) return service.processWebDlToDirectUrl(url, context);
    if (!magnet) throw new Error('Magnet is required for torrent playback');
    return service.processMagnetToDirectUrl(magnet, context);
  }
};

const realdebrid: DebridBackend = {
  provider: 'realdebrid',
  playsHttpLinks: false,
  trimsResponse: false,
  listsFiles: false,
  knownAvailability(token) {
    const account = RealDebridService.knownAccountTorrents(token);
    return account ? (hash) => account.has(hash) : undefined;
  },
  async checkCached(hashes, token) {
    const cached = await RealDebridService.checkCachedInfoHashes(hashes, token);
    return cached ? { cached, unknown: new Set() } : undefined;
  },
  knownDetails: () => undefined,
  fetchFileLists: async () => undefined,
  isTokenRefused: (token) => RealDebridService.isTokenRefused(token),
  isBlocked: (hash, context) => RealDebridService.isBlocked(hash, context),
  async resolvePlayback({ magnet, token, context }) {
    if (!magnet) throw new Error('Magnet is required for Real-Debrid playback');
    return new RealDebridService(token).processMagnetToDirectUrl(magnet, context);
  }
};

export function debridBackend(provider: DebridProvider = DEFAULT_DEBRID_PROVIDER): DebridBackend {
  return provider === 'torbox' ? torbox : realdebrid;
}

interface DebridTokens {
  realdebridToken?: string;
  torboxToken?: string;
}

/** O token do provedor, num par realdebridToken/torboxToken. */
export function tokenFor(provider: DebridProvider, tokens: DebridTokens): string | undefined {
  return provider === 'torbox' ? tokens.torboxToken : tokens.realdebridToken;
}

/** O par realdebridToken/torboxToken com só o token do provedor. */
export function tokensFor(provider: DebridProvider, token: string): DebridTokens {
  return provider === 'torbox' ? { torboxToken: token } : { realdebridToken: token };
}
