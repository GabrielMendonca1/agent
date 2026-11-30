#!/usr/bin/env node
// Every subprocess has a fixture HOME and explicit profile; never inherit the user's profile.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrateFromMark } from './lib/mark-migration.mjs';
import { writeAgentConfig } from './lib/agent-runtime.mjs';

const root = mkdtempSync(join(tmpdir(), 'agent-mark-migration-'));
const home = join(root, 'home'), store = join(home, '.local/share/agent'), source = join(home, '.pi/agent'), dest = join(home, '.agent');
const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_STORE: store, AGENT_REPO: resolve('.'), PI_CODING_AGENT_DIR: dest };
const put = (path, data) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, data); };
const json = (path, data) => put(path, JSON.stringify(data));
function run(...args) {
  const r = spawnSync('bash', ['scripts/agent-wrapper.sh', 'migrate-from-mark', '--json', ...args], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.ok(!r.stdout.includes('SECRET_VALUE'));
  return JSON.parse(r.stdout);
}
function snapshot(path) {
  const result = [];
  function walk(p) {
    const st = lstatSync(p);
    result.push([p, st.mode, st.mtimeMs, st.isSymbolicLink() ? readlinkSync(p) : st.isFile() ? readFileSync(p).toString('base64') : 'dir']);
    if (st.isDirectory()) for (const n of readdirSync(p).sort()) walk(join(p, n));
  }
  walk(path); return result;
}
try {
  const idA = 'a'.repeat(64), idB = 'b'.repeat(64);
  const a = join(store, 'runtime/releases', idA, 'agent/skills/standard');
  const b = join(store, 'runtime/releases', idB, 'agent/skills/standard');
  put(join(a, 'megamind/SKILL.md'), 'a'); put(join(b, 'megamind/SKILL.md'), 'b');
  // This is the same config commit path used for activation, pair switch and rollback.
  const config = artifactId => ({ version: 2, enabled: true, artifactId, piRoot: join(root, 'pi') });
  writeAgentConfig({ store, config: config(idA) });
  assert.equal(realpathSync(join(store, 'skills/megamind')), realpathSync(join(a, 'megamind')));
  writeAgentConfig({ store, config: config(idB) }); assert.equal(realpathSync(join(store, 'skills')), realpathSync(b));
  writeAgentConfig({ store, config: config(idA) });
  const session = join(source, 'sessions/--repo--/one.jsonl');
  put(session, '{"type":"session","version":3,"id":"existing"}\n');
  utimesSync(session, new Date('2024-01-01'), new Date('2024-01-01'));
  const credentialFiles = ['auth.json', 'accounts.json', 'accounts-mirror.json', 'accounts.rotations/one', 'secrets/key', 'mcp.json', 'models.json', 'models-store.json'];
  const credentialPaths = credentialFiles.map(name => name.split('/')[0]);
  for (const name of credentialFiles) put(join(source, name), 'SECRET_VALUE');
  for (const name of ['subagent-jobs/one', 'keybindings.json', 'project-overviews/repo', 'session-list-index.json']) put(join(source, name), 'profile data');
  const personalResources = ['skills/personal/SKILL.md', 'agents/personal.md', 'prompts/personal.md', 'themes/personal.json'];
  for (const name of personalResources) put(join(source, name), 'Mark personal resource');
  symlinkSync(join(a, 'megamind'), join(source, 'skills/megamind'));
  json(join(source, 'settings.json'), { defaultProvider: 'mark-provider', defaultModel: 'mark-model', theme: 'dark', extensions: ['mark-ii'], skills: ['pi-overlay'], 'mark-ii': true });
  json(join(dest, 'settings.json'), { defaultModel: 'agent-model', extensions: ['receipt'], skills: ['receipt'] });
  put(join(source, 'superagent/state'), 'not migrated');
  put(join(home, '.local/bin/pi'), '#!/bin/bash\nexec ~/.local/share/pi-overlay/current/bin/pi "$@"\n');
  put(join(home, '.local/bin/agent'), '#!/bin/bash\nprintf "%s" "$PI_CODING_AGENT_DIR"\n');
  chmodSync(join(home, '.local/bin/agent'), 0o755);
  const links = join(home, '.agents/skills'); mkdirSync(links, { recursive: true });
  symlinkSync(join(home, '.local/share/pi-overlay/skills/megamind'), join(links, 'megamind'));
  symlinkSync(join(home, '.local/share/pi-overlay/skills/prometheus'), join(links, 'prometheus'));
  symlinkSync('/unrelated', join(links, 'custom'));
  const durable = join(source, 'durable-sessions/12345678-1234-4234-8234-123456789abc');
  mkdirSync(durable, { recursive: true });
  const db = new DatabaseSync(join(durable, 'session.sqlite'));
  db.exec('CREATE TABLE entries (id INTEGER, record TEXT)');
  db.prepare('INSERT INTO entries VALUES (?, ?)').run(1, JSON.stringify({ id: 1, conversationId: 1, kind: 'pi.user', model: [{ role: 'user', content: 'hello', timestamp: 1704067200000 }] })); db.close();
  json(join(durable, 'meta.json'), { cwd: '/fixture/repo', created: 1704067200000 });
  const worktree = join(source, 'mark/worktrees/repo'); mkdirSync(worktree, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', worktree], { env }).status, 0);
  put(join(worktree, 'dirty'), 'work');
  const before = snapshot(home), origin = snapshot(source);
  const dry = run('--dry-run'); assert.ok(dry.copied.length > 10); assert.ok(dry.manual.length >= 3);
  assert.deepEqual(snapshot(home), before, 'dry-run must not change fixture HOME');
  for (const name of personalResources) assert.ok(dry.copied.some(e => e.path === join(dest, name)), name);
  for (const name of credentialPaths) assert.ok(dry.skipped.some(e => e.path === join(source, name) && e.reason), name);
  assert.ok(dry.skipped.some(e => e.path === join(source, 'skills/megamind')));
  const migrated = run(); assert.ok(migrated.copied.length > 10);
  for (const name of personalResources) assert.equal(readFileSync(join(dest, name), 'utf8'), 'Mark personal resource');
  assert.ok(!existsSync(join(dest, 'skills/megamind')));
  assert.deepEqual(snapshot(source), origin, 'Mark origin remains intact');
  assert.equal(statSync(join(dest, 'sessions/--repo--/one.jsonl')).mtimeMs, statSync(session).mtimeMs);
  assert.equal(statSync(join(dest, personalResources[0])).mode & 0o777, 0o600);
  for (const name of credentialPaths) {
    assert.ok(migrated.skipped.some(e => e.path === join(source, name) && e.reason), name);
    assert.ok(!existsSync(join(dest, name)), `must not migrate ${name}`);
  }
  put(join(dest, 'accounts.json'), 'Agent account preserved');
  const beforeOptIn = snapshot(home);
  const optInDry = run('--include-credentials', '--dry-run');
  assert.deepEqual(snapshot(home), beforeOptIn);
  const optIn = run('--include-credentials');
  for (const name of ['auth.json', 'accounts-mirror.json', 'accounts.rotations/one', 'secrets/key', 'models.json']) {
    for (const report of [optInDry, optIn]) assert.ok(report.copied.some(e => e.path === join(dest, name)), name);
    assert.equal(readFileSync(join(dest, name), 'utf8'), 'SECRET_VALUE');
    assert.equal(statSync(join(dest, name)).mode & 0o777, 0o600);
  }
  assert.ok(optIn.alreadyExisted.some(e => e.path === join(dest, 'accounts.json')));
  for (const name of ['mcp.json', 'models-store.json']) {
    assert.ok(optIn.skipped.some(e => e.path === join(source, name)), name);
    assert.ok(!existsSync(join(dest, name)), name);
  }
  assert.deepEqual(snapshot(source), origin, 'opt-in must preserve Mark credentials');
  assert.deepEqual(JSON.parse(readFileSync(join(dest, 'settings.json'))), { defaultModel: 'agent-model', extensions: ['receipt'], skills: ['receipt'], defaultProvider: 'mark-provider', theme: 'dark' });
  assert.equal(realpathSync(join(links, 'megamind')), realpathSync(join(a, 'megamind')));
  writeAgentConfig({ store, config: config(idB) });
  assert.equal(realpathSync(join(links, 'megamind')), realpathSync(join(b, 'megamind')));
  writeAgentConfig({ store, config: config(idA) });
  const customProfile = join(home, 'pane profile');
  const { PI_CODING_AGENT_DIR: _profile, ...envWithoutProfile } = env;
  const profileCases = [[undefined, dest], [customProfile, customProfile], [source, dest], [`${source}/../agent//`, dest]];
  const launchEnv = profile => profile === undefined ? envWithoutProfile : { ...env, PI_CODING_AGENT_DIR: profile };
  for (const [profile, expected] of profileCases) {
    const forwarded = spawnSync(join(home, '.local/bin/pi'), [], { env: launchEnv(profile), encoding: 'utf8' });
    assert.equal(forwarded.status, 0, forwarded.stderr);
    assert.equal(forwarded.stdout, expected);
  }
  assert.ok(!existsSync(join(links, 'prometheus'))); assert.equal(readlinkSync(join(links, 'custom')), '/unrelated');
  assert.ok(lstatSync(join(home, '.agents/mark-migration-backups/prometheus.before-agent-migration')).isSymbolicLink());
  put(join(dest, personalResources[0]), 'Agent skill edited locally');
  const after = snapshot(home), repeated = run();
  assert.equal(repeated.copied.length, 0);
  for (const name of personalResources) assert.ok(repeated.alreadyExisted.some(e => e.path === join(dest, name)), name);
  assert.deepEqual(snapshot(home), after);
  assert.equal(readFileSync(join(dest, 'accounts.json'), 'utf8'), 'Agent account preserved');
  // Mark on macOS installs pi as a symlink to the active overlay release.
  const pi = join(home, '.local/bin/pi'), markPi = join(home, '.local/share/pi-overlay/releases/demo/bin/pi');
  const relativeMarkPi = '../share/pi-overlay/current/bin/pi';
  put(markPi, '#!/bin/bash\nprintf "Mark\\n"\n');
  chmodSync(markPi, 0o755);
  symlinkSync('releases/demo', join(home, '.local/share/pi-overlay/current'));
  put(join(home, '.local/bin/agent'), '#!/bin/bash\nprintf "Agent %s %s\\n" "$1" "$PI_CODING_AGENT_DIR"\n');
  rmSync(pi);
  // A link lexically in pi-overlay but resolving outside it is not a Mark launcher.
  symlinkSync(join(home, '.local/bin/agent'), join(dirname(markPi), 'unrelated'));
  symlinkSync('../share/pi-overlay/current/bin/unrelated', pi);
  const beforeUnrelated = snapshot(home);
  assert.equal(run().launchers[0].status, 'skipped');
  assert.deepEqual(snapshot(home), beforeUnrelated);
  rmSync(pi);
  symlinkSync(relativeMarkPi, pi);
  const beforeSymlinkMigration = snapshot(home);
  const plannedLauncher = run('--dry-run').launchers[0];
  assert.equal(plannedLauncher.status, 'planned');
  assert.deepEqual(snapshot(home), beforeSymlinkMigration);
  const converted = run().launchers[0];
  assert.deepEqual(converted, { path: pi, status: 'converted', backup: `${pi}.before-agent-migration-1` });
  assert.ok(lstatSync(pi).isFile());
  assert.equal(readlinkSync(converted.backup), relativeMarkPi);
  assert.equal(realpathSync(converted.backup), realpathSync(markPi));
  for (const [profile, expected] of profileCases) {
    const version = spawnSync(pi, ['--version'], { env: launchEnv(profile), encoding: 'utf8' });
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stdout, `Agent --version ${expected}\n`);
  }
  assert.equal(run().launchers[0].status, 'already-forwarding');
  // Re-running migration also repairs an installed launcher from the previous release.
  const oldForwarder = `#!/usr/bin/env bash\n# agent Mark migration forwarding wrapper\nexport PI_CODING_AGENT_DIR='${dest}'\nexec '${join(home, '.local/bin/agent')}' "$@"\n`;
  put(pi, oldForwarder);
  assert.equal(run('--dry-run').launchers[0].status, 'planned');
  assert.equal(readFileSync(pi, 'utf8'), oldForwarder);
  const upgraded = run().launchers[0];
  assert.equal(upgraded.status, 'converted');
  assert.equal(readFileSync(upgraded.backup, 'utf8'), oldForwarder);
  const pane = spawnSync(pi, ['--version'], { env: launchEnv(customProfile), encoding: 'utf8' });
  assert.equal(pane.status, 0, pane.stderr);
  assert.equal(pane.stdout, `Agent --version ${customProfile}\n`);
  // Both a redirected root and project directory must skip durable publication with a pending item.
  const planned = dry.copied.find(e => e.path.endsWith('_12345678-1234-4234-8234-123456789abc.jsonl')).path;
  rmSync(planned);
  rmSync(join(dest, 'sessions'), { recursive: true });
  for (const redirected of [join(dest, 'sessions'), dirname(planned)]) {
    mkdirSync(dirname(redirected), { recursive: true });
    symlinkSync(join(source, 'sessions'), redirected);
    const originBefore = snapshot(source), homeBefore = snapshot(home);
    const redirectedDry = run('--dry-run');
    assert.ok(redirectedDry.manual.some(e => /symlink in destination path/.test(e.reason)));
    assert.deepEqual(snapshot(home), homeBefore, 'redirected dry-run must not write to either profile');
    const redirectedReport = run();
    assert.ok(redirectedReport.skipped.some(e => /symlink in destination path/.test(e.reason)));
    assert.ok(redirectedReport.manual.some(e => /symlink in destination path/.test(e.reason)));
    assert.deepEqual(snapshot(source), originBefore, 'redirected import must not alter Mark');
    assert.ok(!existsSync(join(source, 'sessions', planned.split('/').pop())));
    rmSync(redirected);
  }
  // A destination symlink must never redirect credentials outside the fixture profile.
  rmSync(join(dest, 'auth.json'));
  symlinkSync(join(root, 'outside'), join(dest, 'auth.json'));
  assert.ok(run('--include-credentials').alreadyExisted.some(e => e.path === join(dest, 'auth.json')));
  assert.ok(!existsSync(join(root, 'outside')));
  // Simulate the Windows branch without touching the host profile or requiring symlink privileges.
  const winHome = join(root, 'win-home'), winStore = join(winHome, '.local/share/agent');
  put(join(winHome, '.local/bin/agent.cmd'), '@echo off');
  for (const ext of ['cmd', 'ps1']) put(join(winHome, `.local/bin/pi.${ext}`), '# pi-overlay Mark launcher');
  const winSkill = join(winHome, '.agents/skills/demo');
  put(join(winStore, 'skills/demo/SKILL.md'), 'fixture');
  mkdirSync(dirname(winSkill), {recursive:true});
  const markTarget=join(winHome, '.local/share/pi-overlay/skills/demo');
  mkdirSync(markTarget, {recursive:true});
  symlinkSync(markTarget, winSkill);
  const options={home:winHome,store:winStore,destination:join(winHome,'.agent'),platform:'win32'};
  const beforeWin=snapshot(winHome);
  migrateFromMark({...options,dryRun:true});
  assert.deepEqual(snapshot(winHome),beforeWin);
  const junctions=[];
  migrateFromMark({...options,createSymlink:(target,path,type)=>{junctions.push([target,path,type]);symlinkSync(target,path);}});
  const cmd = readFileSync(join(winHome, '.local/bin/pi.cmd'), 'utf8');
  assert.ok(cmd.includes(`set "PI_CODING_AGENT_DIR=${options.destination}"`));
  assert.match(cmd, /if not defined PI_CODING_AGENT_DIR goto :agent_default_profile/);
  assert.match(cmd, /if \/i "%%~fI"=="%%~fJ" goto :agent_default_profile/);
  assert.match(cmd, /call "%~dp0agent.cmd" %\*/);
  const ps = readFileSync(join(winHome, '.local/bin/pi.ps1'), 'utf8');
  assert.match(ps, /OrdinalIgnoreCase/);
  assert.match(ps, /if \(\$useDefault\) \{ \$env:PI_CODING_AGENT_DIR = /);
  assert.match(ps, /agent.cmd.*@args/);
  for (const ext of ['cmd','ps1']) assert.equal(readFileSync(join(winHome,`.local/bin/pi.${ext}.before-agent-migration`),'utf8'),'# pi-overlay Mark launcher');
  assert.equal(junctions.length,2);
  assert.ok(junctions.every(([target,,type])=>resolve(target)===target&&type==='junction'));
  assert.equal(realpathSync(winSkill),realpathSync(join(winStore,'skills/demo')));
  assert.equal(migrateFromMark(options).alreadyExisted.filter(e=>/pi\.(cmd|ps1)$/.test(e.path)).length,2);
  console.log('ok Mark migration: isolated HOME, dry-run, copy, durable import, repeat, privacy, backups, skill realpath');
} finally { rmSync(root, { recursive: true, force: true }); }
