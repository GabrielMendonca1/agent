#!/usr/bin/env node
// `agent checks`: run/gate on a temp git repo with a passing check, an inherited failure, a new
// failure, a linked untracked dir and a timeout. Asserts output, exit codes and worktree cleanup.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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
      { name: 'environment', cmd: 'node env.js' },
      { name: 'sleepy', cmd: 'node -e "setTimeout(() => {}, 20000)"', timeoutMs: 300 },
    ],
  }));
  write('inherited.js', 'console.log("inherited broke"); process.exit(1);\n');
  // At the base, new.js passes only if the untracked deps/ dir was linked into the worktree.
  write('new.js', 'process.exit(require("fs").existsSync(__dirname + "/deps/flag") ? 0 : 1);\n');
  write('deps/flag', 'x');
  write('env.js', 'const e = process.env; process.exit(!e.AGENT_RUNTIME_ENABLED && !e.AGENT_ARTIFACT && e.NODE_OPTIONS === "--no-warnings" && e.AGENT_PI_ROOT === "/pi" ? 0 : 1);\n');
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

  // A gate started inside the Agent must not hand its preload and markers to the project's checks.
  const inside = sh(process.execPath, [script, 'run', '--only', 'environment', '--cwd', project], project, {
    AGENT_RUNTIME_ENABLED: '1', AGENT_ARTIFACT: 'x', AGENT_PI_ROOT: '/pi', NODE_OPTIONS: '--no-warnings' });
  assert.equal(inside.status, 0, inside.stdout + inside.stderr);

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

  // Two gates on one repository, each with its own base; one that is stopped takes its base and its check with it.
  // The check fails at once on the branch. At the base it says it is there, then waits: for the other gate, or to be stopped.
  const own = join(root, 'tmp'), here = join(root, 'here');
  mkdirSync(own);
  write('meet.js', `const fs = require("fs"), { HERE, MEET } = process.env;
if (require("path").basename(__dirname) !== "base") process.exit(1);
fs.writeFileSync(HERE + "/" + process.pid, "");
const end = Date.now() + 30000;
setInterval(() => { if (fs.readdirSync(HERE).length >= Number(MEET) || Date.now() > end) process.exit(1); }, 20);\n`);
  write('.pi/checks.json', JSON.stringify({ checks: [{ name: 'meet', cmd: 'node meet.js' }] }));
  git('add', '-A'); git('commit', '-q', '-m', 'meet');
  const start = meet => {
    const child = spawn(process.execPath, [script, 'gate', '--base', 'HEAD', '--cwd', project], { cwd: project, env: { ...env, TMPDIR: own, TEMP: own, TMP: own, HERE: here, MEET: String(meet) } });
    const gate = { child, out: '', end: new Promise(done => child.on('close', done)) };
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { gate.out += chunk; });
    return gate;
  };
  mkdirSync(here);
  const both = [start(2), start(2)];
  for (const one of both) assert.equal(await one.end, 0, one.out);
  assert.equal(readdirSync(here).length, 2);
  if (process.platform !== 'win32') {
    rmSync(here, { recursive: true }); mkdirSync(here);
    const until = async (test, what) => { for (const end = Date.now() + 20_000; !test(); await new Promise(r => setTimeout(r, 20))) assert.ok(Date.now() < end, what); };
    const stopped = start(2);
    await until(() => readdirSync(here).length, 'the check did not start at the base');
    const pid = Number(readdirSync(here)[0]);
    stopped.child.kill('SIGTERM');
    assert.equal(await stopped.end, 143, stopped.out);
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'the check outlived its gate');
  }
  assert.deepEqual(readdirSync(own), [], 'a gate left its base behind');
  git('reset', '-q', '--hard', 'HEAD~1');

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
