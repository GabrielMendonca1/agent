#!/usr/bin/env node
// Every subprocess has a fixture HOME and explicit profile; never inherit the user's profile.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrateFromMark } from './lib/mark-migration.mjs';
import { writeAgentConfig } from './lib/agent-runtime.mjs';

const root = mkdtempSync(join(tmpdir(), 'agent-mark-migration-'));
const home = join(root, 'Usuário Ç'), store = join(home, '.local/share/agent'), source = join(home, '.pi/agent'), dest = join(home, '.agent');
const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_STORE: store, AGENT_REPO: resolve('.'), AGENT_FIXTURE: 'inherited', PI_FIXTURE: 'inherited', NODE_OPTIONS: '--no-warnings', PI_CODING_AGENT_DIR: join(home, 'inherited pane') };
const put = (path, data) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, data); };
const json = (path, data) => put(path, JSON.stringify(data));
function migrateCli(expectedStatus, ...args) {
  const r = spawnSync('bash', ['scripts/agent-wrapper.sh', 'migrate-from-mark', '--json', ...args], { env, encoding: 'utf8' });
  assert.equal(r.status, expectedStatus, r.stderr + r.stdout);
  assert.ok(!r.stdout.includes('SECRET_VALUE'));
  return JSON.parse(r.stdout);
}
const run = (...args) => migrateCli(0, ...args);
function snapshot(path) {
  const result = [];
  function walk(p) {
    const st = lstatSync(p);
    result.push([p, st.mode, st.mtimeMs, st.isSymbolicLink() ? readlinkSync(p) : st.isFile() ? readFileSync(p).toString('base64') : 'dir']);
    if (st.isDirectory()) for (const n of readdirSync(p).sort()) walk(join(p, n));
  }
  walk(path); return result;
}
let db;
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
  const destSession = join(dest, 'sessions/--repo--/one.jsonl');
  put(destSession, 'Agent session');
  put(join(dest, 'sessions/--repo--/one.mark-1.jsonl'), 'another Agent session');
  utimesSync(session, new Date('2024-01-01'), new Date('2024-01-01'));
  const credentialFiles = ['auth.json', 'accounts.json', 'accounts-mirror.json', 'accounts.rotations/one', 'secrets/key', 'mcp.json', 'models.json', 'models-store.json'];
  for (const name of credentialFiles) put(join(source, name), 'SECRET_VALUE');
  for (const name of ['subagent-jobs/one', 'keybindings.json', 'project-overviews/repo', 'session-list-index.json']) put(join(source, name), 'profile data');
  const personalResources = ['skills/personal/SKILL.md', 'agents/personal.md', 'prompts/personal.md', 'themes/personal.json'];
  for (const name of personalResources) put(join(source, name), 'Mark personal resource');
  symlinkSync(join(a, 'megamind'), join(source, 'skills/megamind'), 'junction');
  json(join(source, 'settings.json'), { defaultProvider: 'mark-provider', defaultModel: 'mark-model', theme: 'dark', extensions: ['mark-ii'], skills: ['pi-overlay'], 'mark-ii': true });
  json(join(dest, 'settings.json'), { defaultModel: 'agent-model', extensions: ['receipt'], skills: ['receipt'] });
  put(join(source, 'superagent/state'), 'not migrated');
  put(join(home, '.local/bin/pi'), '#!/bin/bash\nexec ~/.local/share/pi-overlay/current/bin/pi "$@"\n');
  put(join(home, '.local/bin/agent'), `#!/bin/bash\nif [[ $1 == --version ]]; then\n  [[ -z \${AGENT_STORE+x} && $PI_CODING_AGENT_DIR == '${dest}' ]] || exit 9\n  [[ :$PATH: != *':${join(store, 'node/current/bin')}:'* && :$PATH: == *':${dirname(process.execPath)}:'* ]] || exit 10\nfi\nprintf "%s" "$PI_CODING_AGENT_DIR"\n`);
  const managedNodeDir = join(store, 'node/current/bin');
  env.PATH = [managedNodeDir, dirname(process.execPath), env.PATH].join(':');
  chmodSync(join(home, '.local/bin/agent'), 0o755);
  const links = join(home, '.agents/skills'); mkdirSync(links, { recursive: true });
  symlinkSync(join(home, '.local/share/pi-overlay/skills/megamind'), join(links, 'megamind'), 'junction');
  symlinkSync(join(home, '.local/share/pi-overlay/skills/retired-skill'), join(links, 'retired-skill'), 'junction');
  symlinkSync('/unrelated', join(links, 'custom'), 'junction');
  const durable = join(source, 'durable-sessions/12345678-1234-4234-8234-123456789abc');
  // SQLite can flush the mapped -shm file after the first snapshot. Keep the WAL
  // and shared-memory bytes, but don't let the writer touch either fixture profile.
  const writer = join(root, 'sqlite-writer');
  mkdirSync(writer);
  db = new DatabaseSync(join(writer, 'session.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE entries (id INTEGER, record TEXT)');
  db.prepare('INSERT INTO entries VALUES (?, ?)').run(1, JSON.stringify({ id: 1, conversationId: 1, kind: 'pi.user', model: [{ role: 'user', content: 'hello', timestamp: 1704067200000 }] }));
  cpSync(writer, durable, { recursive: true });
  json(join(durable, 'meta.json'), { cwd: '/fixture/repo', created: 1704067200000 });
  const archive = join(dest, 'mark-archive/durable-sessions', durable.split('/').pop());
  put(join(archive, 'session.sqlite-wal'), 'existing WAL');
  const worktree = join(source, 'mark/worktrees/repo'); mkdirSync(worktree, { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', worktree], { env }).status, 0);
  put(join(worktree, 'dirty'), 'work');
  const before = snapshot(home), origin = snapshot(source);
  const dry = run('--dry-run'); assert.ok(dry.copied.length > 10); assert.ok(dry.manual.length >= 3);
  assert.deepEqual(snapshot(home), before, 'dry-run must not change fixture HOME');
  for (const name of personalResources) assert.ok(dry.copied.some(e => e.path === join(dest, name)), name);
  for (const name of ['mcp.json', 'models-store.json']) assert.ok(dry.skipped.some(e => e.path === join(source, name)));
  assert.ok(dry.skipped.some(e => e.path === join(source, 'skills/megamind')));
  put(join(dest, 'accounts.json'), 'Agent account preserved');
  const migrated = run(); assert.ok(migrated.copied.length > 10);
  for (const name of personalResources) assert.equal(readFileSync(join(dest, name), 'utf8'), 'Mark personal resource');
  assert.ok(!existsSync(join(dest, 'skills/megamind')));
  assert.deepEqual(snapshot(source), origin, 'Mark profile remains intact');
  assert.equal(readFileSync(destSession, 'utf8'), 'Agent session');
  const savedSession = join(dest, 'sessions/--repo--/one.mark-2.jsonl');
  assert.ok(dry.copied.some(entry => entry.path === savedSession));
  assert.deepEqual(readFileSync(savedSession), readFileSync(session));
  assert.equal(statSync(savedSession).mtimeMs, statSync(session).mtimeMs);
  assert.deepEqual(readdirSync(archive), ['session.sqlite-wal']);
  assert.equal(readFileSync(join(archive, 'session.sqlite-wal'), 'utf8'), 'existing WAL');
  const savedArchive = `${archive}.mark-1`;
  const bundle = ['meta.json', 'session.sqlite', 'session.sqlite-shm', 'session.sqlite-wal'];
  assert.deepEqual(readdirSync(savedArchive).sort(), bundle);
  for (const name of bundle) assert.deepEqual(readFileSync(join(savedArchive, name)), readFileSync(join(durable, name)));
  assert.equal(dry.launchers[0].probe, null);
  for (const name of credentialFiles.filter(name => !['accounts.json', 'mcp.json', 'models-store.json'].includes(name))) {
    for (const report of [dry, migrated]) assert.ok(report.copied.some(e => e.path === join(dest, name)), name);
    assert.equal(readFileSync(join(dest, name), 'utf8'), 'SECRET_VALUE');
    if (process.platform !== "win32") assert.equal(statSync(join(dest, name)).mode & 0o777, 0o600);
  }
  assert.ok(migrated.alreadyExisted.some(e => e.path === join(dest, 'accounts.json')));
  for (const name of ['mcp.json', 'models-store.json']) assert.ok(!existsSync(join(dest, name)));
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
  assert.ok(!existsSync(join(links, 'retired-skill'))); assert.equal(readlinkSync(join(links, 'custom')), '/unrelated');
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
  symlinkSync('releases/demo', join(home, '.local/share/pi-overlay/current'), 'junction');
  put(join(home, '.local/bin/agent'), '#!/bin/bash\nprintf "Agent %s %s\\n" "$1" "$PI_CODING_AGENT_DIR"\n');
  rmSync(pi);
  // A link lexically in pi-overlay but resolving outside it is not a Mark launcher.
  symlinkSync(join(home, '.local/bin/agent'), join(dirname(markPi), 'unrelated'), 'file');
  symlinkSync('../share/pi-overlay/current/bin/unrelated', pi, 'file');
  const beforeUnrelated = snapshot(home);
  assert.deepEqual(migrateCli(1).launchers[0], { path: pi, status: 'skipped', backup: null, probe: null });
  assert.deepEqual(snapshot(home), beforeUnrelated);
  rmSync(pi);
  symlinkSync(relativeMarkPi, pi, "file");
  const beforeSymlinkMigration = snapshot(home);
  const plannedLauncher = run('--dry-run').launchers[0];
  assert.equal(plannedLauncher.status, 'planned');
  assert.deepEqual(snapshot(home), beforeSymlinkMigration);
  const agent = join(home, '.local/bin/agent');
  const goodAgent = readFileSync(agent, 'utf8');
  put(agent, '#!/bin/bash\nprintf "SECRET_VALUE\\n" >&2\nexit 9\n');
  const failedProbe = migrateCli(1);
  assert.ok(failedProbe.error);
  assert.equal(failedProbe.launchers[0].status, 'rolled-back');
  assert.equal(failedProbe.launchers[0].probe, 'passed');
  assert.equal(failedProbe.launchers[0].backup, null);
  assert.equal(readlinkSync(pi), relativeMarkPi);
  put(agent, goodAgent);
  const converted = run().launchers[0];
  assert.deepEqual(converted, { path: pi, status: 'converted', backup: `${pi}.before-agent-migration-1`, probe: 'passed' });
  assert.ok(lstatSync(pi).isFile());
  assert.equal(readlinkSync(converted.backup), relativeMarkPi);
  assert.equal(realpathSync(converted.backup), realpathSync(markPi));
  for (const [profile, expected] of profileCases) {
    const version = spawnSync(pi, ['--version'], { env: launchEnv(profile), encoding: 'utf8' });
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stdout, `Agent --version ${expected}\n`);
  }
  assert.equal(run().launchers[0].status, 'already-forwarding');
  put(agent, '#!/bin/bash\nexit 9\n');
  assert.equal(migrateCli(1).launchers[0].status, 'blocked');
  put(agent, goodAgent);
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
    symlinkSync(join(source, 'sessions'), redirected, 'junction');
    const originBefore = snapshot(source), homeBefore = snapshot(home);
    const rootRedirected = redirected === join(dest, 'sessions');
    for (const args of [['--dry-run'], []]) {
      const report = migrateCli(rootRedirected ? 1 : 0, ...args);
      if (rootRedirected) {
        assert.match(report.error, /Symlink in profile path/);
        assert.equal(report.launchers[0].probe, null);
      } else assert.ok(report.manual.some(e => /symlink in destination path/.test(e.reason)));
      if (args.length) assert.deepEqual(snapshot(home), homeBefore, 'redirected dry-run must not write to either profile');
    }
    assert.deepEqual(snapshot(source), originBefore, 'redirected import must not alter Mark');
    assert.ok(!existsSync(join(source, 'sessions', planned.split('/').pop())));
    rmSync(redirected);
  }
  const badArchiveDest = join(home, 'blocked archive profile');
  put(join(badArchiveDest, 'mark-archive/durable-sessions'), 'not a directory');
  const failedArchive = migrateCli(1, '--destination', badArchiveDest);
  assert.match(failedArchive.error, /Not a session destination directory/);
  assert.equal(failedArchive.launchers[0].probe, null);
  assert.equal(readFileSync(join(badArchiveDest, 'mark-archive/durable-sessions'), 'utf8'), 'not a directory');
  // A destination symlink must never redirect credentials outside the fixture profile.
  rmSync(join(dest, 'auth.json'));
  symlinkSync(join(root, 'outside'), join(dest, 'auth.json'), 'file');
  assert.ok(run('--include-credentials').alreadyExisted.some(e => e.path === join(dest, 'auth.json')));
  assert.ok(!existsSync(join(root, 'outside')));
  // Simulate the Windows branch without touching the host profile or requiring symlink privileges.
  assert.equal(run('--destination', join(home, 'explicit Agent')).destination, join(home, 'explicit Agent'));
  const explicit = spawnSync(pi, ['--version'], { env: launchEnv(undefined), encoding: 'utf8' });
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(explicit.stdout, `Agent --version ${join(home, 'explicit Agent')}\n`);
  assert.ok(!existsSync(env.PI_CODING_AGENT_DIR));
  const winHome = join(root, 'Windows Usuário Ç'), winStore = join(winHome, '.local/share/agent');
  put(join(winHome, '.local/bin/agent.cmd'), '@echo off');
  for (const ext of ['cmd', 'ps1']) put(join(winHome, `.local/bin/pi.${ext}`), '# pi-overlay Mark launcher');
  const winSkill = join(winHome, '.agents/skills/demo');
  put(join(winStore, 'skills/demo/SKILL.md'), 'fixture');
  mkdirSync(dirname(winSkill), {recursive:true});
  const markTarget=join(winHome, '.local/share/pi-overlay/skills/demo');
  mkdirSync(markTarget, {recursive:true});
  symlinkSync(markTarget, winSkill, "junction");
  const options={home:winHome,store:winStore,destination:join(winHome,'.agent'),platform:'win32'};
  const cmdPath = join(winHome, '.local/bin/pi.cmd'), psPath = join(winHome, '.local/bin/pi.ps1');
  const markText = '# pi-overlay Mark launcher';
  const beforeWin=snapshot(winHome);
  migrateFromMark({...options,dryRun:true});
  assert.deepEqual(snapshot(winHome),beforeWin);
  const junctions = [];
  const probes = [];
  const failedWinProbe = migrateFromMark({ ...options, createSymlink: (target, path, type) => {
    junctions.push(type);
    symlinkSync(target, path, "junction");
  }, probeLauncher: path => {
    const restored = readFileSync(path, 'utf8') === markText;
    assert.equal(realpathSync(winSkill), realpathSync(join(winStore, 'skills/demo')));
    probes.push([path, restored]);
    return { status: path === psPath && !restored ? 1 : 0 };
  } });
  assert.deepEqual(probes, [[cmdPath, false], [psPath, false], [psPath, true]]);
  assert.deepEqual(junctions, ['junction']);
  assert.match(failedWinProbe.error, /probe failed/);
  assert.deepEqual(failedWinProbe.launchers.map(e => [e.status, e.probe]), [['converted', 'passed'], ['rolled-back', 'passed']]);
  assert.equal(readFileSync(psPath, 'utf8'), markText);
  assert.equal(realpathSync(winSkill), realpathSync(join(winStore, 'skills/demo')));
  const winReport = migrateFromMark({ ...options, probeLauncher: () => ({ status: 0 }) });
  assert.equal(winReport.error, undefined);
  const cmdBytes = readFileSync(cmdPath);
  assert.ok(cmdBytes.every(byte => byte < 128), 'default .cmd must be ASCII even in a Unicode home');
  const cmd = cmdBytes.toString('ascii');
  assert.ok(cmd.includes('%USERPROFILE%\\.agent'));
  assert.doesNotMatch(cmd, /chcp/i);
  assert.match(cmd, /if not defined PI_CODING_AGENT_DIR goto :agent_default_profile/);
  assert.match(cmd, /if \/i "%%~fI"=="%%~fJ" goto :agent_default_profile/);
  assert.match(cmd, /"%~dp0agent.cmd" %\*/);
  const psBytes = readFileSync(psPath);
  assert.deepEqual([...psBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  const ps = psBytes.toString('utf8');
  assert.ok(ps.includes(options.destination));
  assert.match(ps, /OrdinalIgnoreCase/);
  assert.match(ps, /if \(\$useDefault\) \{ \$env:PI_CODING_AGENT_DIR = /);
  assert.match(ps, /agent.cmd.*@args/);
  for (const ext of ['cmd','ps1']) assert.equal(readFileSync(join(winHome,`.local/bin/pi.${ext}.before-agent-migration`),'utf8'),'# pi-overlay Mark launcher');
  assert.equal(realpathSync(winSkill),realpathSync(join(winStore,'skills/demo')));
  const installedProbes = [];
  const installedReport = migrateFromMark({ ...options, probeLauncher: path => {
    installedProbes.push(path);
    return { status: 0 };
  } });
  assert.deepEqual(installedProbes, [cmdPath, psPath]);
  assert.deepEqual(installedReport.launchers.map(e => e.status), ['already-forwarding', 'already-forwarding']);
  put(cmdPath, '@echo off\r\nrem not our launcher; comments mention agent.cmd\r\n');
  const unmanaged = migrateFromMark({ ...options, probeLauncher: () => ({ status: 0 }) });
  assert.equal(unmanaged.launchers[0].status, 'skipped');
  assert.match(readFileSync(cmdPath, 'utf8'), /not our launcher/);
  put(cmdPath, markText);
  put(psPath, markText);
  const partial = migrateFromMark({ ...options, probeLauncher: path => path.endsWith('.ps1')
    ? { status: 1, policyBlocked: true } : { status: 0 } });
  assert.equal(partial.error, undefined);
  assert.deepEqual(partial.launchers.map(e => e.status), ['converted', 'rolled-back']);
  assert.match(partial.launchers[1].reason, /execution policy/);
  assert.equal(readFileSync(psPath, 'utf8'), markText);
  put(cmdPath, markText);
  const external = migrateFromMark({ ...options, destination: join(realpathSync(root), 'Outro Usuário'), probeLauncher: path => {
    assert.ok(path.endsWith('.ps1'));
    return { status: 0 };
  } });
  assert.deepEqual(external.launchers.map(e => e.status), ['not-converted', 'converted']);
  assert.equal(readFileSync(cmdPath, 'utf8'), markText);
  console.log('ok Mark migration: isolated HOME, dry-run, copy, durable import, repeat, privacy, backups, skill realpath');
} finally { db?.close(); rmSync(root, { recursive: true, force: true }); }
