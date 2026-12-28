/**
 * Configuration Models
 */

export interface AppConfig {
  port: number;
  baseUrl: string; // Base URL for the addon (e.g., https://your-domain.com)
  baseUrlIsFallback?: boolean; // true when no env var set it and baseUrl is the localhost default
  waitVideoUrl: string; // Vídeo de espera enquanto o torrent não está pronto no debrid
  torboxWaitVideoUrl: string; // O mesmo, só para o TorBox (TORBOX_WAIT_VIDEO_URL)
  refusedTokenVideoUrl: string; // Vídeo do token recusado pelo debrid
  torboxStreamLimit: number; // Max TorBox streams to return
}

export interface AddonManifest {
  id: string;
  version: string;
  name: string;
  description: string;
  logo?: string;
  background?: string;
  catalogs: any[];
  resources: Array<string | { name: string; types: string[]; idPrefixes?: string[] }>;
  types: string[];
  idPrefixes: string[];
  behaviorHints: {
    adult: boolean;
    p2p: boolean;
    configurable: boolean;
    configurationRequired: boolean;
  };
  config: Array<{
    key: string;
    type: string;
    title: string;
    description: string;
    options?: string[];
    default?: string;
  }>;
  stremioAddonsConfig?: {
    issuer: string;
    signature: string;
  };
}
