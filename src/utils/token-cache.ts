import { BoundedMap } from './bounded-map.js';

/**
 * Cache curto por token de debrid, com uma consulta por vez: quem chega durante
 * uma consulta espera a mesma, em vez de abrir outra. A chave é o token para a
 * lista de um usuário nunca servir a outro.
 */
export class TokenCache<T> {
  private entries: BoundedMap<string, { value: T; expires: number }>;
  private inFlight = new Map<string, Promise<unknown>>();

  constructor(
    private readonly ttlMs: number,
    maxEntries = 500
  ) {
    this.entries = new BoundedMap(maxEntries);
  }

  /** Valor dentro do prazo, ou undefined. */
  fresh(token: string): T | undefined {
    const entry = this.entries.get(token);
    return entry && entry.expires > Date.now() ? entry.value : undefined;
  }

  /** Último valor gravado, mesmo vencido. */
  last(token: string): T | undefined {
    return this.entries.get(token)?.value;
  }

  set(token: string, value: T): void {
    this.entries.set(token, { value, expires: Date.now() + this.ttlMs });
  }

  /** Vence o valor sem apagá-lo: `last` continua lendo, `fresh` não. */
  expire(token: string): void {
    const entry = this.entries.get(token);
    if (entry) entry.expires = 0;
  }

  delete(token: string): void {
    this.entries.delete(token);
  }

  /** Roda `fetch` uma vez por token de cada vez; quem chega no meio recebe a mesma promise. */
  shared<R>(token: string, fetch: () => Promise<R>): Promise<R> {
    const pending = this.inFlight.get(token) as Promise<R> | undefined;
    if (pending) return pending;
    const started = fetch().finally(() => this.inFlight.delete(token));
    this.inFlight.set(token, started);
    return started;
  }
}
