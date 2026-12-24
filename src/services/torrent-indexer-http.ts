import { Agent, getGlobalDispatcher, type Dispatcher } from 'undici';

// Conexões com o torrent-indexer: o keep-alive padrão do undici (4 s) fecha a
// conexão entre um /stream e outro, e cada pedido após uma pausa pagava de novo
// o handshake TCP+TLS (+0,3–0,45 s medidos pelo Cloudflare). 60 s fica abaixo
// do IdleTimeout do servidor do torrent-indexer (120 s).
const TORRENT_INDEXER_KEEP_ALIVE_MS = 60_000;
const DEFAULT_GLOBAL_DISPATCHER = getGlobalDispatcher();
let torrentIndexerAgent: Agent | undefined;

/**
 * Dispatcher das chamadas ao torrent-indexer. Um MockAgent/ProxyAgent definido
 * com setGlobalDispatcher (testes, proxy) tem precedência sobre o Agent próprio.
 */
export function torrentIndexerDispatcher(): Dispatcher {
  const global = getGlobalDispatcher();
  if (global !== DEFAULT_GLOBAL_DISPATCHER) return global;
  torrentIndexerAgent ??= new Agent({
    keepAliveTimeout: TORRENT_INDEXER_KEEP_ALIVE_MS,
    keepAliveMaxTimeout: TORRENT_INDEXER_KEEP_ALIVE_MS,
  });
  return torrentIndexerAgent;
}
