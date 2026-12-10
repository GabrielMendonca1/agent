#!/usr/bin/env node
// `agent checks`: runs the project's .pi/checks.json; `gate` reruns failures at the base commit
// to tell the failures this change introduced from the ones it inherited. No cache, no reuse.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

const USAGE = `usage: agent checks [list] [--cwd dir]
       agent checks run  [--only a,b] [--tags t1,t2] [--cwd dir]
       agent checks gate [--only a,b] [--tags t1,t2] [--cwd dir] [--base ref]

list  lists the checks in .pi/checks.json (searched upward from --cwd or the current directory)
run   runs them; exit 1 if any fails
gate  runs them, reruns failures in a temporary worktree at the base commit (default: merge-base
      of HEAD with the remote default branch, else main/master); exit 1 only for new failures`;
const TAIL = 30;
const windows = process.platform === 'win32';

function fail(message, code = 2) { console.error(message); process.exit(code); }

function parseArgs(argv) {
  const opts = { mode: 'list' };
  const flags = new Set(['only', 'tags', 'cwd', 'base']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help' || arg === 'help') { console.log(USAGE); process.exit(0); }
    if (['list', 'run', 'gate'].includes(arg)) { opts.mode = arg; continue; }
    const [, key, inline] = arg.match(/^--([a-z]+)(?:=(.*))?$/) ?? [];
    if (!flags.has(key)) fail(`unknown argument: ${arg}\n${USAGE}`);
    const value = inline ?? argv[++i];
    if (value === undefined || value === '') fail(`--${key} needs a value`);
    opts[key] = value;
  }
  return opts;
}

function loadManifest(from) {
  let dir = resolve(from);
  while (!existsSync(join(dir, '.pi', 'checks.json'))) {
    if (dirname(dir) === dir) fail(`no .pi/checks.json found from ${resolve(from)}`);
    dir = dirname(dir);
  }
  const file = join(dir, '.pi', 'checks.json');
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8')); } catch (error) { fail(`${file}: ${error.message}`); }
  const checks = Array.isArray(data?.checks) ? data.checks : [];
  const seen = new Set();
  for (const check of checks) {
    if (typeof check?.name !== 'string' || !check.name || typeof check.cmd !== 'string' || !check.cmd) fail(`${file}: every check needs name and cmd`);
    if (seen.has(check.name)) fail(`${file}: duplicate check "${check.name}"`);
    seen.add(check.name);
  }
  return {
    root: realpathSync(dir),
    checks,
    timeoutMs: Number(data.defaultTimeoutMs) > 0 ? Number(data.defaultTimeoutMs) : 300_000,
    parallel: Number(data.parallel) > 0 ? Number(data.parallel) : availableParallelism(),
    link: Array.isArray(data.link) ? data.link.filter((entry) => typeof entry === 'string' && entry) : [],
  };
}

function select(manifest, opts) {
  let checks = manifest.checks;
  if (opts.only) {
    const names = opts.only.split(',').map((s) => s.trim()).filter(Boolean);
    const unknown = names.filter((name) => !checks.some((c) => c.name === name));
    if (unknown.length) fail(`unknown check(s): ${unknown.join(', ')}`);
    checks = checks.filter((c) => names.includes(c.name));
  }
  if (opts.tags) {
    const tags = opts.tags.split(',').map((s) => s.trim()).filter(Boolean);
    checks = checks.filter((c) => (c.tags ?? []).some((t) => tags.includes(t)));
  }
  if (!checks.length) fail('no checks selected');
  return checks;
}

const running = new Set();
function killTree(child, signal) {
  if (!child.pid) return;
  if (windows) { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); return; }
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch {} }
}

function runOne(check, cwd, defaultTimeoutMs) {
  const timeoutMs = Number(check.timeoutMs) > 0 ? Number(check.timeoutMs) : defaultTimeoutMs;
  const started = Date.now();
  return new Promise((done) => {
    const child = spawn(check.cmd, { cwd, shell: true, detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    running.add(child);
    let output = '';
    let timedOut = false;
    const capture = (chunk) => { output = (output + chunk).slice(-200_000); };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, 'SIGTERM');
      setTimeout(() => killTree(child, 'SIGKILL'), 5000).unref();
    }, timeoutMs);
    let settled = false;
    const finish = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running.delete(child);
      // Grandchildren that kept the pipes open must not outlive the check.
      if (!windows) killTree(child, 'SIGKILL');
      let tail = output.replace(/\s+$/, '').split('\n').slice(-TAIL).join('\n');
      if (error) tail = `failed to start: ${error.message}`;
      if (timedOut) tail = `${tail ? `${tail}\n` : ''}[timeout after ${timeoutMs / 1000}s]`;
      done({ name: check.name, ok: !error && !timedOut && code === 0, seconds: (Date.now() - started) / 1000, tail });
    };
    child.on('error', (error) => finish(null, error));
    child.on('close', (code) => finish(code));
  });
}

async function runAll(checks, cwd, manifest, label = '') {
  const queue = [...checks];
  const results = new Map();
  const worker = async () => {
    for (let check; (check = queue.shift());) {
      const result = await runOne(check, cwd, manifest.timeoutMs);
      results.set(check.name, result);
      console.log(`${result.ok ? '✓' : '✗'} ${label}${check.name} ${result.seconds.toFixed(1)}s`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(manifest.parallel, checks.length) }, worker));
  return checks.map((check) => results.get(check.name));
}

function printTails(results) {
  for (const result of results) console.log(`\n--- ${result.name} ---\n${result.tail || '(no output)'}`);
}

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

function resolveBase(root, ref) {
  if (ref) return git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  const remotes = (git(root, ['remote']) ?? '').split('\n').filter(Boolean);
  const defaults = remotes.map((r) => git(root, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${r}/HEAD`])).filter(Boolean);
  for (const trunk of [...defaults, 'main', 'master', 'origin/main', 'origin/master']) {
    const base = git(root, ['merge-base', 'HEAD', trunk]);
    if (base) return base;
  }
  return null;
}

async function gate(manifest, checks, opts) {
  const results = await runAll(checks, manifest.root, manifest);
  const failed = results.filter((r) => !r.ok);
  if (!failed.length) { console.log(`\n${results.length} passed`); return 0; }
  const top = git(manifest.root, ['rev-parse', '--show-toplevel']);
  const base = top && resolveBase(manifest.root, opts.base);
  if (!base) {
    console.log(`\nno base commit${opts.base ? ` for ${opts.base}` : ''}; treating every failure as new`);
    printTails(failed);
    return 1;
  }
  const temp = mkdtempSync(join(tmpdir(), 'agent-checks-'));
  const worktree = join(temp, 'base');
  const linked = [];
  const cleanup = () => {
    for (const path of linked) { try { unlinkSync(path); } catch {} }
    linked.length = 0;
    git(manifest.root, ['worktree', 'remove', '--force', worktree]);
    rmSync(temp, { recursive: true, force: true });
    git(manifest.root, ['worktree', 'prune']);
  };
  const onSignal = (signal) => {
    for (const child of running) killTree(child, 'SIGKILL');
    cleanup();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    console.log(`\nbase ${base.slice(0, 12)}: rerunning ${failed.length} failure(s)`);
    if (git(manifest.root, ['worktree', 'add', '--detach', worktree, base]) === null) {
      console.log('could not create the base worktree; treating every failure as new');
      printTails(failed);
      return 1;
    }
    const baseRoot = join(worktree, relative(realpathSync(top), manifest.root));
    for (const entry of manifest.link) {
      const source = join(manifest.root, entry);
      const target = join(baseRoot, entry);
      if (!existsSync(source) || existsSync(target)) continue;
      try { mkdirSync(dirname(target), { recursive: true }); symlinkSync(source, target, windows ? 'junction' : undefined); linked.push(target); } catch {}
    }
    const names = new Set(failed.map((r) => r.name));
    const atBase = await runAll(checks.filter((c) => names.has(c.name)), baseRoot, manifest, 'base ');
    const inherited = new Set(atBase.filter((r) => !r.ok).map((r) => r.name));
    const fresh = failed.filter((r) => !inherited.has(r.name));
    console.log(`\npassed: ${results.length - failed.length}  new: ${fresh.length}  inherited: ${inherited.size}`);
    if (inherited.size) console.log(`inherited: ${[...inherited].join(', ')}`);
    if (fresh.length) { console.log(`new: ${fresh.map((r) => r.name).join(', ')}`); printTails(fresh); }
    return fresh.length ? 1 : 0;
  } finally {
    cleanup();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

const opts = parseArgs(process.argv.slice(2));
const manifest = loadManifest(opts.cwd ?? process.cwd());
if (opts.mode === 'list') {
  for (const c of manifest.checks) console.log(`${c.name}${c.tags?.length ? ` [${c.tags.join(',')}]` : ''}  ${c.cmd}`);
  process.exit(0);
}
const checks = select(manifest, opts);
if (opts.mode === 'run') {
  const results = await runAll(checks, manifest.root, manifest);
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
  printTails(failed);
  process.exit(failed.length ? 1 : 0);
}
process.exit(await gate(manifest, checks, opts));
