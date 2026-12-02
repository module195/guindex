/**
 * Começo antecipado da checagem de cache no debrid. Quem espera pela resposta e a
 * aplica nos streams é o StreamController; começar antes só adianta a consulta,
 * que ele reaproveita (o TorBox compartilha a consulta em andamento de cada hash
 * pelo mesmo token; o RD, a da lista da conta).
 */

import type { SourceStream } from '../models/source-model.js';
import type { SourceFetchOptions } from './base-source-provider.js';
import { debridBackend, tokenFor } from './debrid.js';
import { streamInfoHash } from '../utils/btih.js';

/** Começa a checagem de cache no debrid desses streams, sem esperar por ela. */
export function prefetchDebridAvailability(streams: SourceStream[], options?: SourceFetchOptions): void {
  const hashes = new Set<string>();
  for (const stream of streams) {
    const hash = streamInfoHash(stream);
    if (hash) hashes.add(hash);
  }
  if (hashes.size === 0) return;
  const provider = options?.debridProvider;
  if (!provider) return;
  const token = tokenFor(provider, options);
  if (!token) return;
  void debridBackend(provider)
    .checkCached([...hashes], token)
    .catch((error: unknown) => {
      console.warn(`[${provider}] prefetch da checagem de cache falhou: ${error instanceof Error ? error.message : String(error)}`);
    });
}
