#!/usr/bin/env node
// `agent checks`: run/gate on a temp git repo with a passing check, an inherited failure, a new
// failure, a linked untracked dir and a timeout. Asserts output, exit codes and worktree cleanup.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const script = join(repo, 'scripts/agent-checks.mjs');
const root = mkdtempSync(join(tmpdir(), 'agent-checks-test-'));
const env = { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const project = join(root, 'repo');
const sh = (cmd, args, cwd = project, extra = {}) => spawnSync(cmd, args, { cwd, env: { ...env, ...extra }, encoding: 'utf8' });
const git = (...args) => { const r = sh('git', args); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const checks = (...args) => { const r = sh(process.execPath, [script, ...args]); return { code: r.status, out: r.stdout + r.stderr }; };
const write = (file, body) => { mkdirSync(dirname(join(project, file)), { recursive: true }); writeFileSync(join(project, file), body); };

try {
  mkdirSync(project);
  git('init', '-q', '-b', 'main');
  write('.gitignore', 'deps/\n');
  write('.pi/checks.json', JSON.stringify({
    defaultTimeoutMs: 20000, parallel: 2, link: ['deps'],
    checks: [
      { name: 'passing', cmd: 'node -e "process.exit(0)"', tags: ['gate'] },
      { name: 'inherited-failure', cmd: 'node inherited.js', tags: ['gate'] },
      { name: 'new-failure', cmd: 'node new.js', tags: ['gate'] },
      { name: 'sleepy', cmd: 'node -e "setTimeout(() => {}, 20000)"', timeoutMs: 300 },
    ],
  }));
  write('inherited.js', 'console.log("inherited broke"); process.exit(1);\n');
  // At the base, new.js passes only if the untracked deps/ dir was linked into the worktree.
  write('new.js', 'process.exit(require("fs").existsSync(__dirname + "/deps/flag") ? 0 : 1);\n');
  write('deps/flag', 'x');
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'feature');
  write('new.js', 'console.log("new broke here"); process.exit(1);\n');
  git('commit', '-q', '-am', 'break new');

  const list = checks('list', '--cwd', project);
  assert.equal(list.code, 0, list.out);
  assert.match(list.out, /^passing \[gate\]/m);

  const run = checks('run', '--tags', 'gate', '--cwd', join(project, '.pi'));
  assert.equal(run.code, 1, run.out);
  assert.match(run.out, /^✓ passing \d+\.\ds$/m);
  assert.match(run.out, /^✗ new-failure /m);
  assert.match(run.out, /new broke here/);
  assert.match(run.out, /inherited broke/);

  const timeout = checks('run', '--only', 'sleepy', '--cwd', project);
  assert.equal(timeout.code, 1, timeout.out);
  assert.match(timeout.out, /\[timeout after 0\.3s\]/);

  const gate = checks('gate', '--tags', 'gate', '--cwd', project);
  assert.equal(gate.code, 1, gate.out);
  assert.match(gate.out, /^base [0-9a-f]{12}: rerunning 2 failure\(s\)$/m);
  assert.match(gate.out, /^passed: 1 {2}new: 1 {2}inherited: 1$/m);
  assert.match(gate.out, /^inherited: inherited-failure$/m);
  assert.match(gate.out, /^new: new-failure$/m);
  assert.match(gate.out, /--- new-failure ---\nnew broke here/);
  assert.doesNotMatch(gate.out, /--- inherited-failure ---/);

  const inheritedOnly = checks('gate', '--only', 'passing,inherited-failure', '--cwd', project);
  assert.equal(inheritedOnly.code, 0, inheritedOnly.out);
  assert.match(inheritedOnly.out, /new: 0 {2}inherited: 1/);

  const explicit = checks('gate', '--only', 'new-failure', '--base', 'HEAD', '--cwd', project);
  assert.equal(explicit.code, 0, explicit.out);

  // The new script fails here, but does not even exist at the base.
  write('added.js', 'console.error("added broke"); process.exit(1);');
  write('.pi/checks.json', JSON.stringify({ checks: [{ name: 'added', cmd: 'node added.js' }] }));
  const added = checks('gate', '--cwd', project);
  assert.equal(added.code, 1, added.out);
  assert.match(added.out, /new: 1 {2}inherited: 0/);
  assert.match(added.out, /added broke/);
  git('restore', '.pi/checks.json');

  assert.equal(git('worktree', 'list').split('\n').length, 1, 'temp worktree left behind');
  assert.equal(sh('test', ['-f', join(project, 'deps/flag')]).status, 0, 'linked dir was damaged');

  const wrapper = sh('bash', [join(repo, 'scripts/agent-wrapper.sh'), 'checks', 'list', '--cwd', project], repo,
    { AGENT_REPO: repo, AGENT_STORE: join(root, 'store') });
  assert.equal(wrapper.status, 0, wrapper.stderr);
  assert.match(wrapper.stdout, /^sleepy {2}node/m);
  console.log('agent-checks: ok');
} finally {
  rmSync(root, { recursive: true, force: true });
}
