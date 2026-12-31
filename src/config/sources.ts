/**
 * Sources Configuration - Direct SourceProvider instances
 */

import { StremioAddonProvider } from '../services/stremio-addon-provider.js';
import { TorrentIndexerProvider } from '../services/torrent-indexer-provider.js';
import type { BaseSourceProvider } from '../services/base-source-provider.js';

type AddonSourceConfig = {
  name: string;
  url: string;
  /** Addon de link direto (sem torrent): os links tocam do servidor dele, sem debrid. */
  direct?: boolean;
};

const TORRENT_INDEXER_BASE_URL = process.env.TORRENT_INDEXER_URL || 'http://127.0.0.1:8090';

if (!process.env.TORRENT_INDEXER_URL) {
  console.info('[GuIndex] 🌐 TORRENT_INDEXER_URL não definido; usando fallback local http://127.0.0.1:8090');
}

const parseAddonSources = (): BaseSourceProvider[] => {
  // Default: Mico-Leão Dublado
  const defaultAddons: AddonSourceConfig[] = [
    {
      name: 'Mico-Leão Dublado',
      url: 'https://27a5b2bfe3c0-stremio-brazilian-addon.baby-beamup.club'
    }
  ];

  const raw = process.env.STREMIO_ADDON_SOURCES;
  let sourceList: unknown = defaultAddons;
  if (raw) {
    try {
      sourceList = JSON.parse(raw);
    } catch (error) {
      // JSON inválido não derruba o boot: segue com os defaults e avisa
      console.warn(
        `[GuIndex] ⚠️ STREMIO_ADDON_SOURCES não é JSON válido (${error instanceof Error ? error.message : String(error)}); usando defaults.`
      );
    }
  }

  if (!Array.isArray(sourceList)) {
    console.warn('[GuIndex] ⚠️ STREMIO_ADDON_SOURCES deve ser um array JSON; usando defaults.');
    sourceList = defaultAddons;
  }

  const providers: BaseSourceProvider[] = [];
  const items = sourceList as AddonSourceConfig[];
  for (const entry of items) {
    if (!entry || typeof entry !== 'object') {
      console.warn('[GuIndex] ⚠️ STREMIO_ADDON_SOURCES: entrada que não é objeto ignorada');
      continue;
    }

    const record = entry as Partial<AddonSourceConfig>;
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    const url = typeof record.url === 'string' ? record.url.trim() : '';
    if (!name || !url) {
      console.warn(`[GuIndex] ⚠️ STREMIO_ADDON_SOURCES: entrada sem "name" ou "url" ignorada (${name || url || 'vazia'})`);
      continue;
    }

    providers.push(new StremioAddonProvider(name, url, { direct: record.direct === true }));
  }
  return providers;
};

const sources: BaseSourceProvider[] = [];
if (TORRENT_INDEXER_BASE_URL) {
  sources.push(new TorrentIndexerProvider('GuIndex', TORRENT_INDEXER_BASE_URL));
}

sources.push(...parseAddonSources());

export const SOURCES: BaseSourceProvider[] = sources;
