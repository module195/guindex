/**
 * TorBox Service built on top of TorboxClient.
 * Handles both torrents (magnet) and WebDL (HTTP) flows.
 *
 * Includes comprehensive file selection with BR-optimised episode matching:
 *   - Standard SxxExx notation
 *   - NxNN / N×NN (multiplication sign U+00D7)
 *   - Bare-number filenames ("2 - Sick.mp4")
 *   - Portuguese keywords (episódio, capítulo, temporada)
 *   - Junk / ad / sample file rejection
 */

import { ConfigService } from './config-service.js';
import { magnetHexHash } from '../utils/btih.js';
import { parsePositiveInt } from '../utils/env.js';
import type { StreamContext } from '../models/source-model.js';
import { DebridAuthError, type DebridFile, type DebridTorrentDetails, type DirectLink } from '../models/debrid-model.js';
import { TorboxClient, type CheckCachedItem, type TorboxFile, type TorboxTorrent, type TorboxWebDl } from './torbox-client.js';
import { timedSleep } from './playback-timing.js';
import { BoundedMap } from '../utils/bounded-map.js';
import { TokenCache } from '../utils/token-cache.js';
import { selectBestFile } from './file-selection.js';

type AvailabilityCacheEntry = { cached: boolean; expires: number };
type AvailabilityInFlight = { answer: Promise<boolean | undefined>; startedAt: number };

/** Primeira resposta definida das duas; `undefined` só se as duas falharem. */
function firstAnswer(
  a: Promise<boolean | undefined>,
  b: Promise<boolean | undefined>
): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    let left = 2;
    const settle = (value: boolean | undefined) => {
      if (value !== undefined) resolve(value);
      else if (--left === 0) resolve(undefined);
    };
    a.then(settle, () => settle(undefined));
    b.then(settle, () => settle(undefined));
  });
}

/** Resultado da checagem de cache: `unknown` são os hashes cuja consulta falhou. */
export interface TorboxAvailability {
  cached: Set<string>;
  unknown: Set<string>;
}

// Timeout da consulta ao checkcached. Fica bem acima do que o /stream espera por
// ela: quem pediu desiste no próprio prazo, e a consulta termina em segundo plano
// e enche o cache de disponibilidade para o próximo pedido.
/** Quanto tempo a recusa de um token vale sem perguntar de novo. */
const REFUSED_TOKEN_TTL_MS = 5 * 60 * 1000;
const CHECK_CACHED_TIMEOUT_MS = parsePositiveInt(process.env.TORBOX_CHECKCACHED_TIMEOUT_MS, 15_000);

/** Lista da conta: hash minúsculo → id (para reaproveitar no play) e os itens crus (biblioteca). */
interface AccountSnapshot {
  torrents: Map<string, number>;
  items: TorboxTorrent[];
  /** Hashes que já podem tocar (a biblioteca) */
  readyHashes: Set<string>;
  /** Muda quando a biblioteca ganha um torrent pronto; o cache do /stream compara com ela */
  version: number;
}

/** Arquivos de um item do TorBox, só com o que a escolha do arquivo usa. */
export function torboxFileList(files: TorboxFile[] | undefined): DebridFile[] {
  if (!Array.isArray(files)) return [];
  const list: DebridFile[] = [];
  for (const file of files) {
    const path = file?.name || file?.short_name || file?.path;
    if (typeof path !== 'string' || !path) continue;
    list.push({ path, size: typeof file.size === 'number' && file.size > 0 ? file.size : undefined });
  }
  return list;
}

/** Torrent da conta que já pode tocar: baixado (ou servido do cache do TorBox). */
function isLibraryReady(torrent: TorboxTorrent): boolean {
  if (!torrent.name) return false;
  if (torrent.download_finished === true || torrent.download_present === true) return true;
  return torrent.download_state === 'cached' || torrent.download_state === 'completed';
}

export interface TorboxDirectResult extends DirectLink {
  fileName?: string;
  size?: number;
}

export class TorboxService {
  private static readonly INSTANT_AVAILABILITY_TTL_MS = 5 * 60 * 1000; // 5 min
  /** Por hash; teto para não crescer sem limite (o TTL é conferido na leitura) */
  /** Tokens que o TorBox recusou, com o vencimento da marca; com teto, porque qualquer um inventa um token */
  private static refusedTokens = new BoundedMap<string, number>(500);
  /** Contas que ganharam um torrent pelo play depois da última lista lida */
  private static outdatedLibraries = new BoundedMap<string, true>(500);
  private static availabilityCache = new BoundedMap<string, AvailabilityCacheEntry>(50_000);
  /** Consultas em andamento, por token + hash: a falha da chave de outro usuário não vale para a sua. */
  private static availabilityInFlight = new Map<string, AvailabilityInFlight>();
  /**
   * Consulta sem resposta depois disso pode estar presa (conexão pendurada até o
   * timeout): ela mesma abre outra ao lado, e vale a primeira resposta de qualquer
   * uma das duas, para todos que esperam por ela. Quem chega a uma consulta mais
   * velha que isso também abre outra.
   */
  private static readonly IN_FLIGHT_SHARE_MS = 3_000;
  private static readonly CHECK_CACHED_CHUNK = 90;
  /** Tamanho e nome por hash, vindos do checkcached. Não mudam com o tempo: só o teto os tira. */
  private static torrentInfo = new BoundedMap<string, { size?: number; name?: string }>(50_000);
  /** Lista de arquivos por hash (checkcached com list_files), pedida só para packs */
  private static fileLists = new BoundedMap<string, DebridFile[]>(1_000);
  /** Vencimento da marca de lista que falhou ou veio vazia, por token + hash (a chave inválida de um não vale para outro) */
  private static fileListFailures = new BoundedMap<string, number>(10_000);
  private static fileListInFlight = new Map<string, Promise<void>>();
  private static readonly FILE_LIST_RETRY_MS = 10 * 60 * 1000;
  /** Consultas cujo formato já foi registrado em log: sem e com lista de arquivos */
  private static loggedShapes = new Set<boolean>();
  /**
   * Torrents da conta por token (hash minúsculo → id). Reaproveitar o torrent
   * evita um createtorrent a cada play.
   */
  private static accountTorrents = new TokenCache<AccountSnapshot>(2 * 60 * 1000);
  private static accountVersionSeq = 0;

  private client: TorboxClient;
  /** IP público do usuário: o TorBox escolhe o CDN mais perto dele, não do servidor */
  private userIp?: string;

  constructor(private token: string, options?: { userIp?: string }) {
    this.client = new TorboxClient({ token });
    this.userIp = options?.userIp;
  }

  // ---------- Instant availability ----------
  /** Resposta do cache de disponibilidade, sem consultar o TorBox; `undefined` se não houver. */
  static knownAvailability(hash: string): boolean | undefined {
    const cache = this.availabilityCache.get(hash.toLowerCase());
    return cache && cache.expires > Date.now() ? cache.cached : undefined;
  }

  static async fetchCachedInfoHashes(hashes: string[], token?: string): Promise<Set<string>> {
    return (await this.checkCachedInfoHashes(hashes, token)).cached;
  }

  /**
   * Consulta o checkcached (sem lista de arquivos, que deixa a resposta lenta; a
   * dos packs sai depois, por fetchFileLists).
   * Hash já em consulta pelo mesmo token aguarda a mesma consulta em vez de abrir
   * outra. `onAnswer` recebe cada resposta assim que ela chega (as do cache de
   * disponibilidade, na hora): um hash lento não segura os outros.
   */
  static async checkCachedInfoHashes(
    hashes: string[],
    token?: string,
    onAnswer?: (hash: string, isCached: boolean) => void
  ): Promise<TorboxAvailability> {
    const cached = new Set<string>();
    const unknown = new Set<string>();
    if (!token || hashes.length === 0) {
      return { cached, unknown };
    }

    const normalized = [
      ...new Set(hashes.map((h) => h?.toLowerCase()).filter((h): h is string => Boolean(h))),
    ];

    const now = Date.now();
    const pending = new Map<string, Promise<boolean | undefined>>();
    const stale = new Map<string, Promise<boolean | undefined>>();
    const toFetch: string[] = [];
    for (const h of normalized) {
      const cache = this.availabilityCache.get(h);
      if (cache && cache.expires > now) {
        if (cache.cached) cached.add(h);
        onAnswer?.(h, cache.cached);
        continue;
      }
      const inFlight = this.availabilityInFlight.get(`${token}|${h}`);
      if (inFlight && now - inFlight.startedAt < TorboxService.IN_FLIGHT_SHARE_MS) {
        pending.set(h, inFlight.answer);
        continue;
      }
      if (inFlight) stale.set(h, inFlight.answer);
      toFetch.push(h);
    }

    // O checkcached aceita cerca de 100 hashes por consulta; o guindex junta até 240.
    if (toFetch.length > 0) {
      const client = new TorboxClient({ token });
      for (let i = 0; i < toFetch.length; i += TorboxService.CHECK_CACHED_CHUNK) {
        const chunk = toFetch.slice(i, i + TorboxService.CHECK_CACHED_CHUNK);
        const entries: AvailabilityInFlight[] = [];
        const lookup = this.lookupChunk(client, token, chunk);
        // Sem resposta (nem erro) a tempo, sai uma segunda consulta do mesmo lote,
        // só com os hashes que o cache de disponibilidade ainda não sabe (a consulta
        // antiga, ou a de outra chave, pode ter respondido os outros). Ela não sai
        // se a consulta do lote, ou todas as respostas dele, chegarem antes.
        let stopHedge: () => void = () => undefined;
        const hedge = new Promise<Map<string, boolean> | undefined>((resolve) => {
          const timer = setTimeout(() => {
            const answers = new Map<string, boolean>();
            const missing: string[] = [];
            for (const h of chunk) {
              const known = TorboxService.knownAvailability(h);
              if (known === undefined) missing.push(h);
              else answers.set(h, known);
            }
            if (missing.length === 0) {
              resolve(answers);
              return;
            }
            const startedAt = Date.now();
            for (const entry of entries) entry.startedAt = startedAt;
            resolve(
              this.lookupChunk(client, token, missing).then((found) => {
                if (found) for (const h of missing) answers.set(h, found.has(h));
                return answers;
              })
            );
          }, TorboxService.IN_FLIGHT_SHARE_MS);
          timer.unref?.();
          stopHedge = () => {
            clearTimeout(timer);
            resolve(undefined);
          };
        });
        void lookup.then(() => stopHedge());
        for (const h of chunk) {
          const own = firstAnswer(
            lookup.then((found) => (found ? found.has(h) : undefined)),
            hedge.then((answers) => answers?.get(h))
          );
          const previous = stale.get(h);
          const answer = previous ? firstAnswer(previous, own) : own;
          const key = `${token}|${h}`;
          const entry = { answer, startedAt: now };
          entries.push(entry);
          this.availabilityInFlight.set(key, entry);
          pending.set(h, answer);
          void answer.then(() => {
            if (this.availabilityInFlight.get(key) === entry) this.availabilityInFlight.delete(key);
          });
        }
        void Promise.all(entries.map((entry) => entry.answer)).then(() => stopHedge());
      }
    }

    await Promise.all(
      [...pending].map(async ([h, answer]) => {
        const isCached = await answer;
        if (isCached === undefined) {
          unknown.add(h);
          return;
        }
        if (isCached) cached.add(h);
        onAnswer?.(h, isCached);
      })
    );
    return { cached, unknown };
  }

  private static noteRefusal(token: string, error: unknown): void {
    if (error instanceof DebridAuthError) this.refusedTokens.set(token, Date.now() + REFUSED_TOKEN_TTL_MS);
  }

  /** O TorBox recusou este token há pouco (inválido ou vencido). */
  static isTokenRefused(token: string): boolean {
    return (this.refusedTokens.get(token) ?? 0) > Date.now();
  }

  /** Uma consulta ao checkcached; `undefined` quando ela falha (não é "não cacheado"). */
  private static lookupChunk(client: TorboxClient, token: string, chunk: string[]): Promise<Set<string> | undefined> {
    return client
      .checkTorrentsCached(chunk, false, CHECK_CACHED_TIMEOUT_MS)
      .then((items) => {
        const found = new Set<string>();
        this.logResponseShape(items, false);
        for (const item of Array.isArray(items) ? items : []) {
          const h = typeof item?.hash === 'string' ? item.hash.toLowerCase() : '';
          if (!h || (item as { cached?: unknown }).cached === false) continue;
          found.add(h);
          const size = typeof item.size === 'number' && item.size > 0 ? item.size : undefined;
          const name = typeof item.name === 'string' && item.name ? item.name : undefined;
          if (size !== undefined || name) this.torrentInfo.set(h, { size, name });
        }
        this.updateAvailabilityCache(chunk, found, Date.now());
        this.refusedTokens.delete(token);
        return found;
      })
      .catch((error: unknown) => {
        this.noteRefusal(token, error);
        console.warn(`[TorBox] checkcached falhou (${chunk.length} hashes):`, error);
        return undefined;
      });
  }

  // ---------- Tamanho, nome e arquivos ----------
  /** O que já se sabe do torrent, sem consultar o TorBox. */
  static knownDetails(hash: string, token: string): DebridTorrentDetails | undefined {
    const h = hash.toLowerCase();
    const info = this.torrentInfo.get(h);
    const failedUntil = this.fileListFailures.get(`${token}|${h}`) ?? 0;
    const files = this.fileLists.get(h) ?? (failedUntil > Date.now() ? null : undefined);
    return info || files !== undefined ? { ...info, files } : undefined;
  }

  /**
   * Pede a lista de arquivos dos hashes que ainda não a têm. Ela fica em memória e
   * serve aos outros episódios do pack; a que falha ou vem vazia só é pedida de
   * novo depois de FILE_LIST_RETRY_MS. Não rejeita.
   */
  static async fetchFileLists(hashes: string[], token: string): Promise<void> {
    const waits = new Set<Promise<void>>();
    const toFetch: string[] = [];
    for (const h of new Set(hashes.map((hash) => hash.toLowerCase()))) {
      if (this.knownDetails(h, token)?.files !== undefined) continue;
      const inFlight = this.fileListInFlight.get(`${token}|${h}`);
      if (inFlight) waits.add(inFlight);
      else toFetch.push(h);
    }
    const client = new TorboxClient({ token });
    for (let i = 0; i < toFetch.length; i += this.CHECK_CACHED_CHUNK) {
      const chunk = toFetch.slice(i, i + this.CHECK_CACHED_CHUNK);
      const lookup = this.lookupFileLists(client, chunk, token).finally(() => {
        for (const h of chunk) this.fileListInFlight.delete(`${token}|${h}`);
      });
      for (const h of chunk) this.fileListInFlight.set(`${token}|${h}`, lookup);
      waits.add(lookup);
    }
    await Promise.all(waits);
  }

  private static async lookupFileLists(client: TorboxClient, chunk: string[], token: string): Promise<void> {
    const missing = new Set(chunk);
    try {
      const items = await client.checkTorrentsCached(chunk, true, CHECK_CACHED_TIMEOUT_MS);
      this.logResponseShape(items, true);
      for (const item of items) {
        const h = typeof item?.hash === 'string' ? item.hash.toLowerCase() : '';
        const files = torboxFileList(item?.files);
        if (!missing.has(h) || files.length === 0) continue;
        this.fileLists.set(h, files);
        missing.delete(h);
      }
      if (missing.size > 0) {
        console.warn(`[TorBox] checkcached sem lista de arquivos para ${missing.size} de ${chunk.length} packs`);
      }
    } catch (error) {
      console.warn(`[TorBox] lista de arquivos falhou (${chunk.length} packs):`, error);
    }
    const retryAt = Date.now() + this.FILE_LIST_RETRY_MS;
    for (const h of missing) this.fileListFailures.set(`${token}|${h}`, retryAt);
  }

  /**
   * Registra, uma vez por processo para cada tipo de consulta, os nomes dos campos
   * do primeiro item: a documentação do TorBox não os descreve. Só nomes, sem valores.
   */
  private static logResponseShape(items: CheckCachedItem[], listFiles: boolean): void {
    const item = Array.isArray(items) ? items[0] : undefined;
    if (!item || typeof item !== 'object' || this.loggedShapes.has(listFiles)) return;
    this.loggedShapes.add(listFiles);
    const file = Array.isArray(item.files) ? item.files[0] : undefined;
    console.info(
      `[TorBox] campos do checkcached (list_files=${listFiles}): ${Object.keys(item).join(', ')}` +
        (file && typeof file === 'object' ? `; de cada arquivo: ${Object.keys(file).join(', ')}` : '')
    );
  }

  private static updateAvailabilityCache(hashes: string[], cached: Set<string>, now: number): void {
    const expires = now + this.INSTANT_AVAILABILITY_TTL_MS;
    // Reinserir mantém o Map em ordem de vencimento (o TTL é o mesmo para todos):
    // os vencidos ficam no começo e saem aqui, sem varrer o resto.
    for (const h of hashes) {
      this.availabilityCache.delete(h);
      this.availabilityCache.set(h, { cached: cached.has(h.toLowerCase()), expires });
    }
    for (const [h, entry] of this.availabilityCache) {
      if (entry.expires > now) break;
      this.availabilityCache.delete(h);
    }
  }

  // ---------- Magnet flow ----------
  async processMagnetToDirectUrl(magnet: string, context?: StreamContext): Promise<TorboxDirectResult> {
    try {
      const { torrent_id, info: firstInfo } = await this.findOrCreateTorrent(magnet);
      let knownInfo = firstInfo;
      const hash = magnetHexHash(magnet);
      const knownUncached = hash !== undefined && TorboxService.knownAvailability(hash) === false;

      const attempt = async () => {
        const info = knownInfo ?? await this.client.getTorrent(torrent_id);
        knownInfo = undefined;
        console.debug('[TorBox] torrent state', {
          id: torrent_id,
          state: info.download_state,
          present: info.download_present,
          finished: info.download_finished,
          files: info.files?.length,
          progress: (info as any).progress,
          availability: (info as any).availability
        });
        const ready = this.isReady(info);
        // O TorBox já disse que não tem o torrent: insistir só atrasava o vídeo de espera em 5 s
        if (knownUncached && !ready) return this.placeholderResult();
        const file = this.selectBestFile(info.files || [], context);
        const fileId = typeof file?.id === 'number' ? file.id : undefined;
        // Episódio escolhido num pack: outro arquivo seria outro episódio
        const strictFile = fileId !== undefined && context?.episode !== undefined;

        console.debug('[TorBox] selected file', {
          fileId,
          name: file?.name || file?.short_name,
          size: file?.size
        });

        const tryLinks = async (): Promise<string | undefined> => {
          // 1) with fileId (if available)
          if (fileId !== undefined) {
            const link = await this.safeCall(() =>
              this.client.requestDownloadLink({ torrentId: torrent_id, fileId, userIp: this.userIp })
            );
            if (link) return link;
            if (strictFile) return undefined;
          }
          // 2) without fileId
          const linkNoId = await this.safeCall(() =>
            this.client.requestDownloadLink({ torrentId: torrent_id, userIp: this.userIp })
          );
          if (linkNoId) return linkNoId;
          // 3) iterate other files by size desc
          const filesBySize = [...(info.files || [])]
            .filter((f) => f && f.id !== undefined)
            .sort((a, b) => (b.size ?? 0) - (a.size ?? 0));
          for (const f of filesBySize) {
            const link = await this.safeCall(() =>
              this.client.requestDownloadLink({ torrentId: torrent_id, fileId: f.id, userIp: this.userIp })
            );
            if (link) return link;
          }
          return undefined;
        };

        const link = await tryLinks();
        if (link) {
          const chosen = file ?? info.files?.[0];
          const effectiveReady = ready && !this.isWaitingLikeLink(link);
          console.debug('[TorBox] link acquired', {
            torrentId: torrent_id,
            fileId: chosen?.id,
            name: chosen?.name || chosen?.short_name,
            size: chosen?.size,
            ready,
            effectiveReady,
            waitingLike: !effectiveReady
          });
          return { url: link, ready: effectiveReady, fileName: chosen?.name, size: chosen?.size };
        }

        if (ready) {
          console.debug('[TorBox] ready but no link from requestdl or wait link');
        }
        return undefined;
      };

      const attemptDelays = [0, 1000, 2500]; // faster second click (~2-3s total)
      for (const delay of attemptDelays) {
        if (delay > 0) await timedSleep(delay);
        const res = await attempt();
        if (res) return res;
      }

      console.debug('[TorBox] no link after attempts, returning configured wait video fallback');
      return this.placeholderResult();
    } catch (err) {
      if (err instanceof DebridAuthError) throw err;
      console.warn(`[TorBox] play falhou; vai o vídeo de espera: ${err instanceof Error ? err.message : String(err)}`);
      return this.placeholderResult();
    }
  }

  /**
   * Usa o torrent que já está na conta com o mesmo hash; senão cria um novo. A lista da
   * conta vale por 2 min: o torrent apagado nesse meio-tempo é criado de novo, em vez de
   * o play cair no vídeo de espera até a lista vencer.
   */
  private async findOrCreateTorrent(magnet: string): Promise<{ torrent_id: number; info?: TorboxTorrent }> {
    const hash = magnetHexHash(magnet);
    if (hash) {
      const existing = await TorboxService.loadAccount(this.token)
        .then((account) => account.torrents.get(hash))
        .catch((error) => {
          console.warn('[TorBox] falha ao listar torrents da conta; criando o torrent:', error);
          return undefined;
        });
      if (existing !== undefined) {
        const info = await this.client.getTorrent(existing).catch((error: unknown) => {
          if (error instanceof DebridAuthError || !(error instanceof Error) || !error.message.startsWith('TorBox')) throw error;
          console.warn(`[TorBox] torrent ${existing} da lista da conta não abriu: ${error.message}`);
          return undefined;
        });
        // Id que não existe mais também volta como sucesso sem o torrent
        if (typeof info?.id === 'number') {
          console.debug(`[TorBox] reusing torrent id=${existing} hash=${hash}`);
          return { torrent_id: existing, info };
        }
        console.info(`[TorBox] torrent ${existing} saiu da conta; criando de novo`);
        TorboxService.accountTorrents.last(this.token)?.torrents.delete(hash);
      }
    }

    const { torrent_id } = await this.client.createTorrent(magnet);
    if (hash) {
      TorboxService.accountTorrents.last(this.token)?.torrents.set(hash, torrent_id);
    }
    // "Minha TorBox" relê a conta na próxima abertura e mostra o filme recém-tocado
    TorboxService.outdatedLibraries.set(this.token, true);
    return { torrent_id };
  }

  /**
   * Torrents já baixados na conta (a "biblioteca"), da mesma lista e do mesmo
   * cache que o play usa para reaproveitar torrents.
   */
  static async accountLibrary(token: string): Promise<TorboxTorrent[]> {
    if (this.outdatedLibraries.delete(token)) this.accountTorrents.expire(token);
    const { items } = await this.loadAccount(token);
    return items.filter(isLibraryReady);
  }

  /**
   * Versão da biblioteca do token na última lista lida (vencida ou não), ou
   * `undefined` sem lista. Sobe quando aparece um torrent pronto que a lista
   * anterior não tinha.
   */
  static accountLibraryVersion(token: string): number | undefined {
    return this.accountTorrents.last(token)?.version;
  }

  /** Esquece a lista da conta do token: o próximo pedido busca de novo (ação "Atualizar"). */
  static forgetAccount(token: string): void {
    this.accountTorrents.delete(token);
  }

  /** Um torrent da conta com a lista de arquivos, sem o cache do TorBox. */
  static accountTorrent(token: string, torrentId: number): Promise<TorboxTorrent> {
    return new TorboxClient({ token }).getTorrent(torrentId);
  }

  /** Link direto de um arquivo de um torrent que já está na conta (sem createtorrent). */
  static accountFileLink(token: string, torrentId: number, fileId?: number, userIp?: string): Promise<string> {
    return new TorboxClient({ token }).requestDownloadLink({ torrentId, fileId, userIp });
  }

  /** Lista da conta por token, com cache curto e uma consulta por vez. */
  private static loadAccount(token: string): Promise<AccountSnapshot> {
    const cached = this.accountTorrents.fresh(token);
    if (cached) return Promise.resolve(cached);
    return this.accountTorrents.shared(token, () =>
      new TorboxClient({ token }).listTorrents().then((list) => {
        const torrents = new Map<string, number>();
        const items: TorboxTorrent[] = [];
        const readyHashes = new Set<string>();
        for (const torrent of list) {
          if (torrent?.hash && typeof torrent.id === 'number') {
            const hash = torrent.hash.toLowerCase();
            torrents.set(hash, torrent.id);
            items.push(torrent);
            if (isLibraryReady(torrent)) readyHashes.add(hash);
          }
        }
        const previous = this.accountTorrents.last(token);
        const grew = !previous || [...readyHashes].some((hash) => !previous.readyHashes.has(hash));
        const snapshot: AccountSnapshot = {
          torrents,
          items,
          readyHashes,
          version: grew ? ++TorboxService.accountVersionSeq : previous.version
        };
        this.accountTorrents.set(token, snapshot);
        return snapshot;
      }).catch((error: unknown) => {
        // Com todos os hashes já no cache de disponibilidade, só esta chamada leva o token
        this.noteRefusal(token, error);
        throw error;
      })
    );
  }

  async processWebDlToDirectUrl(url: string, context?: StreamContext): Promise<TorboxDirectResult> {
    try {
      const name = context?.title || context?.episodeTitle;
      const { webdownload_id } = await this.client.createWebDl(url, name);
      const attempt = async () => {
        const web = await this.client.getWebDl(webdownload_id);
        const file = this.selectBestFile(web.files || [], context);
        const ready = this.isReady(web);
        if (file?.id !== undefined) {
          const link = await this.safeCall(() =>
            this.client.requestWebDlLink({ webId: webdownload_id, fileId: file.id, userIp: this.userIp })
          );
          if (link) {
            const effectiveReady = ready && !this.isWaitingLikeLink(link);
            return { url: link, ready: effectiveReady, fileName: file.name, size: file.size };
          }
        }

        if (file?.id === undefined) {
          const linkNoFile = await this.safeCall(() =>
            this.client.requestWebDlLink({ webId: webdownload_id, userIp: this.userIp })
          );
          if (linkNoFile) {
            const effectiveReady = ready && !this.isWaitingLikeLink(linkNoFile);
            return { url: linkNoFile, ready: effectiveReady };
          }
        }
        return undefined;
      };

      const immediate = await attempt();
      if (immediate) return immediate;

      await timedSleep(2000);
      const retry = await attempt();
      if (retry) return retry;

      await timedSleep(3000);
      const retry2 = await attempt();
      if (retry2) return retry2;

      return this.placeholderResult();
    } catch (error) {
      console.warn(`[TorBox] WebDL falhou; devolvendo o vídeo de espera: ${error instanceof Error ? error.message : String(error)}`);
      return this.placeholderResult();
    }
  }

  // ---------- Helpers ----------
  private async safeCall(fn: () => Promise<string>): Promise<string | undefined> {
    try {
      const link = await fn();
      if (typeof link === 'string' && link.startsWith('http')) {
        return link;
      }
    } catch (error) {
      // Enquanto o arquivo não fica pronto o pedido de link falha; quem chama tenta de novo
      console.debug(`[TorBox] pedido de link falhou: ${error instanceof Error ? error.message : String(error)}`);
    }
    return undefined;
  }

  private isReady(info: TorboxTorrent | TorboxWebDl): boolean {
    const state = (info.download_state || '').toLowerCase();
    return (
      info.download_present === true ||
      info.download_finished === true ||
      state === 'cached' ||
      state === 'completed' ||
      (info.files && info.files.length > 0) ||
      (info as any).availability > 0 ||
      (info as any).progress >= 100
    );
  }

  private isWaitingLikeLink(url: string): boolean {
    const normalized = url.toLowerCase();
    return /downloading\.mp4|wait|waiting|processing|placeholder/.test(normalized);
  }


  // ── File Selection Engine ───────────────────────────────────────────────

  private selectBestFile(files: TorboxFile[], context?: StreamContext): TorboxFile | undefined {
    return selectBestFile(
      files,
      (file) => ({ path: file.name || file.short_name || file.path || '', bytes: file.size ?? 0 }),
      context
    );
  }

  private placeholderResult(): TorboxDirectResult {
    const waitUrl = ConfigService.loadConfig().torboxWaitVideoUrl;
    console.debug('[TorBox] returning wait video', waitUrl);
    return { url: waitUrl, ready: false };
  }
}
