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
