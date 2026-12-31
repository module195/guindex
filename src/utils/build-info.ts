/**
 * De que commit e de quando é o código em execução. O build grava
 * dist/build-info.json (src/scripts/write-build-info.ts); sem o arquivo ou com
 * valor estranho nele, a resposta é "unknown" e nada para.
 */
import { readFileSync } from 'fs';

export interface BuildInfo {
  /** 7 primeiros caracteres do commit */
  revision: string;
  /** quando o build rodou, ISO 8601 em UTC */
  time: string;
}

export const BUILD_INFO_FILE = new URL('../build-info.json', import.meta.url);

/** Os 7 primeiros caracteres de um commit, ou undefined se não for um. */
export function shortCommit(value: unknown): string | undefined {
  const commit = String(value ?? '').trim();
  return /^[0-9a-f]{7,64}$/i.test(commit) ? commit.slice(0, 7).toLowerCase() : undefined;
}

export function readBuildInfo(file: URL | string = BUILD_INFO_FILE): BuildInfo {
  try {
    const info = JSON.parse(readFileSync(file, 'utf8')) as Partial<BuildInfo> | null;
    const time = String(info?.time ?? '');
    return {
      revision: shortCommit(info?.revision) ?? 'unknown',
      time: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(time) ? time : 'unknown'
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('[GuIndex] ⚠️ Não li a versão do build:', error instanceof Error ? error.message : error);
    }
    return { revision: 'unknown', time: 'unknown' };
  }
}

export const BUILD_INFO: BuildInfo = readBuildInfo();
