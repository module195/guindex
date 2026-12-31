// Versão no ar: o build grava commit e hora; /health e /configure mostram.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const KEY = 'chave-do-teste-de-versao';
const COMMIT = '0123456789abcdef0123456789abcdef01234567';
delete process.env.ADDON_ACCESS_KEY;
const { readBuildInfo, BUILD_INFO } = await import('../dist/utils/build-info.js');
const { setupRoutes } = await import('../dist/routes/routes.js');

const work = mkdtempSync(join(tmpdir(), 'build-info-'));
test.after(() => rmSync(work, { recursive: true, force: true }));

test('readBuildInfo: valor estranho ou arquivo ausente vira unknown, sem quebrar', () => {
  const file = join(work, 'info.json');
  const read = (content) => {
    writeFileSync(file, content);
    return readBuildInfo(file);
  };
  assert.deepEqual(read(JSON.stringify({ revision: COMMIT, time: '2026-12-31T10:20:30.000Z' })),
    { revision: '0123456', time: '2026-12-31T10:20:30.000Z' });
  const unknown = { revision: 'unknown', time: 'unknown' };
  assert.deepEqual(readBuildInfo(join(work, 'nao-existe.json')), unknown);
  for (const content of ['', '{', 'null', '[]', '{"revision":"<b>x</b>","time":"<script>"}', '{"revision":7,"time":null}']) {
    assert.deepEqual(read(content), unknown, content);
  }
});

// Roda o script do build numa pasta como a do Dockerfile, onde não há git.
function build(name, { env = {}, git, prepare } = {}) {
  const dir = join(work, name);
  for (const part of ['dist/scripts/write-build-info.js', 'dist/utils/build-info.js']) {
    cpSync(new URL(`../${part}`, import.meta.url), join(dir, part));
  }
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  for (const [file, content] of Object.entries(git ?? {})) {
    mkdirSync(join(dir, '.git', file, '..'), { recursive: true });
    writeFileSync(join(dir, '.git', file), content);
  }
  prepare?.(dir);
  execFileSync(process.execPath, ['dist/scripts/write-build-info.js'], { cwd: dir, env: { PATH: '/sem-git', ...env } });
  return JSON.parse(readFileSync(join(dir, 'dist/build-info.json'), 'utf8'));
}

test('o build acha o commit no GIT_SHA e nos arquivos do .git', () => {
  const ref = 'ref: refs/heads/main\n';
  const other = 'f'.repeat(40);
  assert.equal(build('sha', { env: { GIT_SHA: COMMIT }, git: { HEAD: other } }).revision, '0123456');
  assert.equal(build('solta', { git: { HEAD: ref, 'refs/heads/main': `${COMMIT}\n` } }).revision, '0123456');
  assert.equal(build('compactada', {
    git: { HEAD: ref, 'packed-refs': `# pack-refs\n${other} refs/heads/outra/main\n${COMMIT} refs/heads/main\n` }
  }).revision, '0123456');
  assert.equal(build('destacada', { git: { HEAD: COMMIT } }).revision, '0123456');
  assert.equal(build('vazio', { env: { GIT_SHA: '' } }).revision, 'unknown');
  const invalid = build('invalido', { env: { GIT_SHA: 'main; rm -rf /' } });
  assert.equal(invalid.revision, 'unknown');
  assert.ok(Math.abs(Date.now() - Date.parse(invalid.time)) < 60_000);
});

test('com git, vale o commit desta pasta, não o de um repositório acima', () => {
  const env = { PATH: process.env.PATH };
  const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  git(work, 'init', '-q');
  git(work, 'commit', '-q', '--allow-empty', '-m', 'acima');
  assert.equal(build('dentro-de-outro', { env }).revision, 'unknown');
  // Numa worktree, .git é um arquivo: só o git sabe ler
  let commit;
  const worktree = build('worktree', { env, prepare: (dir) => {
    git(work, 'worktree', 'add', '-q', '--detach', join(work, 'wt'));
    cpSync(join(work, 'wt', '.git'), join(dir, '.git'));
    commit = git(work, 'rev-parse', 'HEAD');
  } });
  assert.equal(worktree.revision, commit.slice(0, 7));
});

test('npm run build gravou a hora deste build', () => {
  assert.match(BUILD_INFO.time, /^20/);
});

test('/health e /configure mostram a versão; no modo privado, só com a chave', async () => {
  const app = setupRoutes();
  const health = async (url = '/health') => (await app.inject({ url })).json();
  try {
    assert.deepEqual((await health()).build, BUILD_INFO);
    const page = await app.inject({ url: '/configure' });
    assert.ok(page.body.includes(`Versão ${BUILD_INFO.revision}, montada em ${BUILD_INFO.time.slice(0, 16).replace('T', ' ')} UTC`));

    process.env.ADDON_ACCESS_KEY = KEY;
    process.env.TORBOX_TOKEN = 'token-falso';
    assert.equal((await health()).build, undefined);
    assert.equal((await health('/health?key=errada')).build, undefined);
    assert.deepEqual((await health(`/health?key=${KEY}`)).build, BUILD_INFO);
  } finally {
    delete process.env.ADDON_ACCESS_KEY;
    delete process.env.TORBOX_TOKEN;
    await app.close();
  }
});
