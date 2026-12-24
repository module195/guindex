// .env lido sem dotenv: preenche o que falta e não troca o que já existe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const loader = new URL('../dist/utils/load-env.js', import.meta.url).href;

function run(t, dotenv, env = {}) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'guindex-env-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  if (dotenv !== undefined) writeFileSync(path.join(cwd, '.env'), dotenv);
  const code = `await import(${JSON.stringify(loader)}); console.log(process.env.GX_A, process.env.GX_B);`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd,
    env: { PATH: process.env.PATH, ...env },
    encoding: 'utf8',
  });
}

test('.env preenche o que falta e não troca o ambiente', (t) => {
  const r = run(t, '# comentário\nGX_A=arquivo\nGX_B="com espaço"\n', { GX_A: 'ambiente' });
  assert.equal(r.stdout.trim(), 'ambiente com espaço');
});

test('sem .env segue calado', (t) => {
  const r = run(t, undefined);
  assert.equal(r.status, 0);
  assert.equal(r.stderr, '');
});
