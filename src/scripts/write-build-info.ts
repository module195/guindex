/**
 * Fim do `npm run build`: grava dist/build-info.json com o commit e a hora.
 * O commit vem de GIT_SHA (argumento do build da imagem), do git ou, sem git
 * (a imagem alpine não tem), dos arquivos de .git. Sem nenhum, "unknown".
 */
import { execFileSync } from 'child_process';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { BUILD_INFO_FILE, shortCommit } from '../utils/build-info.js';

function fromGit(): string | undefined {
  // Sem .git aqui, o git responderia pelo repositório de uma pasta acima
  if (!existsSync('.git')) return undefined;
  try {
    return shortCommit(execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    return undefined; // sem git ou fora de um repositório: tenta os arquivos
  }
}

function fromGitFiles(dir = '.git'): string | undefined {
  const read = (name: string): string => {
    try {
      return readFileSync(join(dir, name), 'utf8').trim();
    } catch {
      return '';
    }
  };
  const head = read('HEAD');
  if (!head.startsWith('ref: ')) return shortCommit(head);
  const ref = head.slice('ref: '.length);
  const packed = read('packed-refs').split('\n').find((line) => line.endsWith(` ${ref}`));
  return shortCommit(read(ref)) ?? shortCommit(packed?.split(' ')[0]);
}

const revision = shortCommit(process.env.GIT_SHA) ?? fromGit() ?? fromGitFiles() ?? 'unknown';
const info = { revision, time: new Date().toISOString() };
writeFileSync(BUILD_INFO_FILE, `${JSON.stringify(info)}\n`);
console.log(`build: commit ${info.revision}, ${info.time}`);
