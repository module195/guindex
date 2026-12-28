/**
 * Debrid Models
 */

export type DebridProvider = 'realdebrid' | 'torbox';

/** Provedor usado quando o pedido não diz qual é. */
export const DEFAULT_DEBRID_PROVIDER: DebridProvider = 'realdebrid';

/** Link de play: `ready` false é o vídeo de espera (o debrid ainda está baixando). */
export interface DirectLink {
  url: string;
  ready: boolean;
}

/**
 * O debrid recusou o arquivo (denúncia, infringing_file): outro play não vai
 * funcionar. `userMessage` é o texto para o usuário.
 */
export class DebridBlockedError extends Error {
  constructor(
    message: string,
    readonly userMessage: string
  ) {
    super(message);
    this.name = 'DebridBlockedError';
  }
}

/** O debrid recusou o token (inválido, vencido ou de outra conta). */
export class DebridAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DebridAuthError';
  }
}

/** Arquivo de um torrent, como o debrid o lista. */
export interface DebridFile {
  path: string;
  size?: number;
}

/** O que o debrid já informou de um torrent. */
export interface DebridTorrentDetails {
  /** Tamanho total em bytes */
  size?: number;
  name?: string;
  /** Lista de arquivos; `null` quando foi pedida e não veio, `undefined` quando ainda não foi pedida */
  files?: DebridFile[] | null;
}
