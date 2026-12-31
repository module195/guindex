/**
 * Id de cada pedido, para seguir no log um /stream ou /resolve inteiro:
 * controller, fontes, debrid e o que ficou em segundo plano. O contexto
 * acompanha o pedido (AsyncLocalStorage), sem passar o id por parâmetro.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const trace = new AsyncLocalStorage<string>();

export function newRequestId(): string {
  return Math.random().toString(36).substring(2, 8).toUpperCase();
}

export function runWithRequestId<T>(id: string, fn: () => T): T {
  return trace.run(id, fn);
}

export function currentRequestId(): string | undefined {
  return trace.getStore();
}

let installed = false;

/** Põe `[Req: ID]` em toda linha de log escrita durante um pedido. Chamado no boot. */
export function installRequestIdLogs(): void {
  if (installed) return;
  installed = true;
  for (const level of ['debug', 'log', 'info', 'warn', 'error'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      const id = trace.getStore();
      const [first, ...rest] = args;
      if (!id) original(...args);
      else if (typeof first !== 'string') original(`[Req: ${id}]`, ...args);
      // logReq já escreve o id do pedido
      else if (first.includes(`[Req: ${id}]`)) original(...args);
      else original(`[Req: ${id}] ${first}`, ...rest);
    };
  }
}
