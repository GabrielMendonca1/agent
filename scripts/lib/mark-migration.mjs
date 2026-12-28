import { constants, chmodSync, closeSync, copyFileSync, existsSync, lstatSync, linkSync, mkdirSync, mkdtempSync, openSync, readSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const info = p => { try { return lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
const within = (root, p) => p === root || p.startsWith(root + sep);

function probeForwarder(path, { platform, home, store }) {
  const env = { HOME: home, USERPROFILE: home };
  const allowed = ['PATH', 'TEMP', 'TMP', 'LANG', ...(platform === 'win32' ? ['SystemRoot', 'ComSpec', 'PATHEXT'] : [])];
  for (const name of allowed) {
    const key = platform === 'win32' ? Object.keys(process.env).find(key => key.toUpperCase() === name.toUpperCase()) : name;
    if (key && process.env[key] !== undefined) env[name] = process.env[key];
  }
  const pathKey = path => platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
  const physical = path => { try { return realpathSync(path); } catch { return path; } };
  const agentStore = join(home, '.local/share/agent');
  const node = join(agentStore, 'node');
  const nodeRoots = [pathKey(node), pathKey(physical(node))];
  const storeRoots = [agentStore, store, join(home, '.local/share/pi-overlay')]
    .flatMap(root => [pathKey(root), pathKey(physical(root))]);
  const updaterDirs = [dirname(process.execPath), dirname(physical(process.execPath))].map(pathKey);
  if (!updaterDirs.some(dir => storeRoots.some(root => within(root, dir)))) updaterDirs.length = 0;
  env.PATH = (env.PATH ?? '').split(delimiter).filter(dir => dir &&
    [dir, physical(dir)].map(pathKey).every(key => !updaterDirs.includes(key) &&
      !nodeRoots.some(root => within(root, key)))).join(delimiter);
  const options = { env, stdio: 'ignore', timeout: 15_000, windowsHide: true };
  if (platform !== 'win32') return spawnSync(path, ['--version'], options);
  if (path.endsWith('.ps1')) {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', path, '--version'],
      { ...options, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
    // The identifiers are locale-independent. Never include raw child output in the report.
    return { ...result, policyBlocked: /PSSecurityException/.test(result.stderr) &&
      /FullyQualifiedErrorId\s*:\s*UnauthorizedAccess\b/.test(result.stderr) };
  }
  return spawnSync(env.ComSpec || 'cmd.exe', ['/d', '/v:off', '/s', '/c', '"".\\pi.cmd" --version"'],
    { ...options, cwd: dirname(path), windowsVerbatimArguments: true });
}

export function migrateFromMark({ platform = process.platform, createSymlink = symlinkSync, renameLauncher = renameSync,
  probeLauncher = probeForwarder, dryRun = false, includeCredentials = true, home = homedir(),
  store = join(home, '.local/share/agent'), destination = join(home, '.agent') } = {}) {
  home = resolve(home); store = resolve(store); destination = resolve(destination);
  const source = join(home, '.pi/agent'), markStore = join(home, '.local/share/pi-overlay');
  const report = { dryRun, includeCredentials, destination, copied: [], alreadyExisted: [], skipped: [], manual: [], launchers: [] };
  const record = (kind, path, reason) => report[kind].push({ path, reason });
  // Never follow source or destination symlinks when copying profile data.
  function safeParents(path) {
    for (let p = path; ; p = dirname(p)) {
      if (info(p)?.isSymbolicLink()) throw new Error(`Symlink in profile path: ${p}`);
      if (p === home || dirname(p) === p) break;
    }
  }
  function copy(src, dst) {
    const st = info(src);
    if (!st) return;
    safeParents(dirname(dst));
    if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) { record('skipped', src, 'not a regular file/directory'); return; }
    const old = info(dst);
    if (st.isDirectory()) {
      if (old && !old.isDirectory()) { record('skipped', dst, 'destination is not a directory'); return; }
      for (const name of readdirSync(src).sort()) copy(join(src, name), join(dst, name));
    } else if (old) record('alreadyExisted', dst, 'never overwritten');
    else {
      record('copied', dst, 'copy missing file (private mode, preserved mtime)');
      if (!dryRun) {
        mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
        // copyFileSync initially inherits the source mode; stage under a private directory.
        const staging = mkdtempSync(join(dirname(dst), '.mark-migration-'));
        const temp = join(staging, 'file');
        try {
          copyFileSync(src, temp, constants.COPYFILE_EXCL);
          chmodSync(temp, 0o600);
          utimesSync(temp, st.atime, st.mtime);
          linkSync(temp, dst);
        } finally { rmSync(staging, { recursive: true, force: true }); }
      }
    }
  }
  function digest(path) {
    const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(64 * 1024);
    const fd = openSync(path, 'r');
    try {
      for (let n; (n = readSync(fd, buffer)) > 0;) hash.update(buffer.subarray(0, n));
      return hash.digest('hex');
    } finally { closeSync(fd); }
  }
  function copySessionTree(src, dst) {
    if (!info(src)) return;
    function walk(from, to) {
      if (!info(from)?.isDirectory()) throw new Error(`Not a session directory: ${from}`);
      safeParents(to);
      const target = info(to);
      if (target && !target.isDirectory()) throw new Error(`Not a session destination directory: ${to}`);
      if (!dryRun) mkdirSync(to, { recursive: true, mode: 0o700 });
      const names = readdirSync(from).sort();
      const nameKey = name => platform === 'win32' ? name.toLowerCase() : name;
      const reserved = new Set(names.map(nameKey));
      for (const name of names) {
        const input = join(from, name), st = info(input);
        if (!st?.isDirectory() && !st?.isFile()) throw new Error(`Not a regular session file or directory: ${input}`);
        const ext = st.isFile() ? extname(name) : '';
        let output = join(to, name), identical = false, sourceDigest, n = 1;
        for (;;) {
          const old = info(output);
          if (!old || (st.isDirectory() && old.isDirectory())) break;
          if (st.isFile() && old.isFile() && st.size === old.size && (sourceDigest ??= digest(input)) === digest(output)) {
            identical = true;
            break;
          }
          let candidate;
          do { candidate = `${name.slice(0, name.length - ext.length)}.mark-${n++}${ext}`; }
          while (reserved.has(nameKey(candidate)));
          output = join(to, candidate);
        }
        reserved.add(nameKey(relative(to, output)));
        if (identical) record('alreadyExisted', output, 'identical Mark session file');
        else if (st.isDirectory()) walk(input, output);
        else copy(input, output);
      }
    }
    walk(src, dst);
  }
  function sessionSnapshot(root) {
    const entries = [];
    function walk(name) {
      const path = join(root, name);
      const st = lstatSync(path, { bigint: true });
      if (!st.isDirectory() && !st.isFile()) throw new Error(`Not a regular durable session entry: ${path}`);
      entries.push({ name, directory: st.isDirectory(), size: String(st.size), mtime: String(st.mtimeNs) });
      if (st.isDirectory()) for (const child of readdirSync(path).sort()) walk(join(name, child));
    }
    walk('');
    return entries;
  }
  function archiveDurableSessions(src, dst) {
    safeParents(dst);
    if (info(dst) && !info(dst).isDirectory()) throw new Error(`Not a session destination directory: ${dst}`);
    if (!info(src)?.isDirectory()) throw new Error(`Not a session directory: ${src}`);
    const names = readdirSync(src).sort();
    const key = name => platform === 'win32' ? name.toLowerCase() : name;
    const reserved = new Set(names.map(key));
    for (const name of names) {
      const from = join(src, name), before = sessionSnapshot(from);
      if (!before[0].directory) throw new Error(`Not a session directory: ${from}`);
      const ensureUnchanged = () => {
        if (JSON.stringify(before) !== JSON.stringify(sessionSnapshot(from))) {
          throw new Error(`Durable session changed during archival: ${from}`);
        }
      };
      const sameBundle = to => {
        if (!info(to)?.isDirectory()) return false;
        let entries;
        try { entries = sessionSnapshot(to); } catch { return false; }
        return entries.length === before.length && entries.every(({ name, directory, size }, i) => {
          const original = before[i];
          return name === original.name && directory === original.directory && (directory ||
            (size === original.size && digest(join(from, name)) === digest(join(to, name))));
        });
      };
      let to = join(dst, name), n = 1;
      while (info(to) && !sameBundle(to)) {
        let candidate;
        do { candidate = `${name}.mark-${n++}`; } while (reserved.has(key(candidate)));
        to = join(dst, candidate);
      }
      reserved.add(key(relative(dst, to)));
      if (info(to)) {
        ensureUnchanged();
        record('alreadyExisted', to, 'identical durable session archive');
        continue;
      }
      if (!dryRun) {
        mkdirSync(dst, { recursive: true, mode: 0o700 });
        const staging = mkdtempSync(join(dst, '.mark-migration-'));
        try {
          for (const entry of before.slice(1)) {
            const input = join(from, entry.name), output = join(staging, entry.name);
            if (entry.directory) mkdirSync(output, { mode: 0o700 });
            else {
              const st = lstatSync(input);
              if (!st.isFile()) throw new Error(`Durable session changed during archival: ${from}`);
              copyFileSync(input, output, constants.COPYFILE_EXCL);
              chmodSync(output, 0o600);
              utimesSync(output, st.atime, st.mtime);
            }
          }
          ensureUnchanged();
          if (info(to)) throw new Error(`Durable session archive destination appeared during copy: ${to}`);
          renameSync(staging, to);
        } finally { rmSync(staging, { recursive: true, force: true }); }
      } else ensureUnchanged();
      record('copied', to, 'archive complete durable session');
    }
  }
  function backup(path) {
    const st = info(path);
    if (!st) return null;
    const base = `${path}.before-agent-migration`;
    let saved = base, n = 0;
    while (info(saved)) saved = `${base}-${++n}`;
    if (!dryRun) {
      if (st.isSymbolicLink()) createSymlink(readlinkSync(path), saved, platform === 'win32' ? 'file' : undefined);
      else copyFileSync(path, saved, constants.COPYFILE_EXCL);
    }
    return saved;
  }
  function isMarkLauncherLink(path) {
    try {
      const target = realpathSync(path), root = realpathSync(markStore);
      return target !== root && within(root, target) && info(target)?.isFile();
    } catch (e) {
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(e.code)) return false;
      throw e;
    }
  }
  const shellQuote = s => "'" + s.replaceAll("'", "'\\''") + "'";
  const cmdQuote = s => s.replaceAll('%', '%%');
  const psQuote = s => "'" + s.replaceAll("'", "''") + "'";
  const marker = 'agent Mark migration forwarding wrapper';
  // The default and other ASCII paths relative to HOME need no code page change,
  // even when the actual home directory contains non-ASCII characters.
  const relativeDestination = relative(home, destination);
  const fromHome = !isAbsolute(relativeDestination) && relativeDestination !== '..' && !relativeDestination.startsWith(`..${sep}`);
  const cmdDestination = fromHome ? `%USERPROFILE%\\${cmdQuote(relativeDestination)}` : cmdQuote(destination);
  const unsupportedCmd = /[^\x20-\x7e]/.test(cmdDestination);
  const cmdFallback = `for %%I in ("${cmdDestination}\\.") do set "PI_CODING_AGENT_DIR=%%~fI"`;
  const wrappers = platform === 'win32' ? [
    ['pi.cmd', `@echo off
rem ${marker} v3
setlocal EnableExtensions DisableDelayedExpansion
if not defined PI_CODING_AGENT_DIR goto :agent_default_profile
set "_agent_pi_profile=%PI_CODING_AGENT_DIR:"=%"
for %%I in ("%_agent_pi_profile:/=\\%\\.") do for %%J in ("%USERPROFILE%\\.pi\\agent\\.") do if /i "%%~fI"=="%%~fJ" goto :agent_default_profile
goto :agent_forward
:agent_default_profile
${cmdFallback}
:agent_forward
set "_agent_pi_profile="
"%~dp0agent.cmd" %*
`.replaceAll('\n', '\r\n')],
    ['pi.ps1', `\uFEFF# ${marker} v3
$profileDir = $env:PI_CODING_AGENT_DIR
$useDefault = -not $profileDir
if ($profileDir) {
  try {
    $normalized = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($profileDir).TrimEnd([char[]]'\\/')
    $useDefault = [string]::Equals($normalized, ${psQuote(source)}, [StringComparison]::OrdinalIgnoreCase)
  } catch { }
}
if ($useDefault) { $env:PI_CODING_AGENT_DIR = ${psQuote(destination)} }
& "$PSScriptRoot/agent.cmd" @args
exit $LASTEXITCODE
`],
  ] : [['pi', `#!/usr/bin/env bash
# ${marker} v3
is_mark_profile() {
  local path=$1 part normalized=''
  [[ $path == /* ]] || path=$PWD/$path
  path=$path/
  while [[ -n $path ]]; do
    part=\${path%%/*}
    path=\${path#*/}
    case $part in
      ''|.) ;;
      ..) normalized=\${normalized%/*} ;;
      *) normalized=$normalized/$part ;;
    esac
  done
  [[ \${normalized:-/} == "$2" ]]
}
if [[ -z \${PI_CODING_AGENT_DIR:-} ]] || is_mark_profile "$PI_CODING_AGENT_DIR" ${shellQuote(source)}; then
  export PI_CODING_AGENT_DIR=${shellQuote(destination)}
fi
exec ${shellQuote(join(home, '.local/bin/agent'))} "$@"
`]];
  function migrateProfile() {
    const comparable = path => platform === 'win32' ? path.toLowerCase() : path;
    if (within(comparable(source), comparable(destination)) || within(comparable(destination), comparable(source))) {
      throw new Error('Source and destination overlap');
    }
    safeParents(source); safeParents(destination);
    // Copy credentials as opaque files; never load or report their values.
    for (const name of ['auth.json', 'accounts.json', 'accounts-mirror.json', 'accounts.rotations', 'secrets', 'models.json']) {
      const path = join(source, name);
      if (includeCredentials) copy(path, join(destination, name));
      else if (info(path)) record('skipped', path, 'may contain credentials; requires --include-credentials');
    }
    for (const [name, reason] of Object.entries({
      'mcp.json': 'MCP configuration can contain credentials; reconfigure manually',
      'models-store.json': 'cached model headers can contain credentials; refresh the catalog instead',
    })) {
      const path = join(source, name);
      if (info(path)) record('skipped', path, reason);
    }
    copySessionTree(join(source, 'sessions'), join(destination, 'sessions'));
    for (const name of ['subagent-jobs', 'keybindings.json', 'project-overviews', 'session-list-index.json']) copy(join(source, name), join(destination, name));
    // Store-managed skills live outside the profile. Copy only personal resource files;
    // copy() skips symlinks, including any links from the profile back into the store.
    for (const name of ['skills', 'agents', 'prompts', 'themes']) copy(join(source, name), join(destination, name));
    const settings = join(source, 'settings.json'), targetSettings = join(destination, 'settings.json');
    if (info(settings)?.isFile()) {
      safeParents(targetSettings);
      const from = JSON.parse(readFileSync(settings, 'utf8'));
      const originalSettings = existsSync(targetSettings) ? readFileSync(targetSettings, 'utf8') : null;
      const to = originalSettings === null ? {} : JSON.parse(originalSettings);
      if (!from || typeof from !== 'object' || Array.isArray(from) || !to || typeof to !== 'object' || Array.isArray(to)) throw new Error('Settings must be JSON objects');
      let changed = false;
      for (const [key, value] of Object.entries(from)) {
        if (!['defaultProvider', 'defaultModel', 'theme', 'defaultThinkingLevel'].includes(key) || /mark-ii|pi-overlay/.test(JSON.stringify({ [key]: value }))) {
          record('skipped', `${settings}#${key}`, 'not an allowed user default; resource registrations never migrated');
          if (/mark-ii|pi-overlay/.test(JSON.stringify({ [key]: value }))) record('manual', `${settings}#${key}`, 'Mark-specific setting not migrated');
        } else if (Object.hasOwn(to, key)) record('alreadyExisted', `${targetSettings}#${key}`, 'user default preserved');
        else { to[key] = value; changed = true; record('copied', `${targetSettings}#${key}`, 'missing user default'); }
      }
      if (changed && !dryRun) {
        mkdirSync(destination, { recursive: true, mode: 0o700 });
        const temp = `${targetSettings}.migration-${process.pid}`;
        writeFileSync(temp, JSON.stringify(to, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        try {
          const current = existsSync(targetSettings) ? readFileSync(targetSettings, 'utf8') : null;
          if (current !== originalSettings) throw new Error('Destination settings changed during migration; retry');
          renameSync(temp, targetSettings);
        } finally { if (info(temp)) unlinkSync(temp); }
      }
    }
    const durable = join(source, 'durable-sessions');
    if (info(durable)) {
      archiveDurableSessions(durable, join(destination, 'mark-archive/durable-sessions'));
      const args = [fileURLToPath(new URL('../import-durable-sessions.mjs', import.meta.url)), '--source', durable, '--destination', join(destination, 'sessions')];
      if (dryRun) args.push('--dry-run');
      const result = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
      // Importer emits metadata only; do not expose raw child output or errors.
      if (result.status !== 0) record('manual', durable, 'durable importer failed; rerun import-durable-sessions.mjs with explicit source/destination');
      {
        for (const line of (result.stdout || '').split('\n')) {
          let event; try { event = JSON.parse(line); } catch { continue; }
          if (event.status === 'skipped' && /symlink in destination path/.test(event.reason)) record('manual', event.target || event.source || durable, event.reason);
          if (event.status) record(event.status === 'skipped' ? (/exists/.test(event.reason) ? 'alreadyExisted' : 'skipped') : 'copied', event.target || event.source || durable, event.reason || event.status);
        }
      }
    }
    if (info(join(source, 'superagent'))) record('manual', join(source, 'superagent'), 'daemon state not migrated; stop/reconfigure manually');
    const worktrees = join(source, 'mark/worktrees');
    function inspectTrees(path) {
      if (!info(path)?.isDirectory() || info(path).isSymbolicLink()) return;
      if (info(join(path, '.git'))) {
        const git = args => spawnSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', path, ...args], { encoding: 'utf8' });
        const dirty = git(['status', '--porcelain']), branch = git(['branch', '--show-current']);
        const ahead = git(['rev-list', '--count', '@{upstream}..HEAD']);
        if (dirty.status !== 0 || dirty.stdout.trim() || ahead.status !== 0 || Number(ahead.stdout) > 0) record('manual', path, `worktree preserved; branch ${branch.stdout.trim() || '(detached)'}; ${dirty.stdout.trim() ? 'dirty; ' : ''}${ahead.status !== 0 ? 'no upstream/integration unknown' : `${Number(ahead.stdout)} commits ahead of upstream`}`);
        return;
      }
      for (const name of readdirSync(path)) inspectTrees(join(path, name));
    }
    inspectTrees(worktrees);
  }
  function migrateSkills() {
    const skills = join(home, '.agents/skills');
    safeParents(dirname(skills));
    if (!info(skills)?.isDirectory()) return;
    if (!existsSync(join(store, 'skills'))) {
      record('manual', skills, 'Agent standard skills unavailable; activate Agent before migrating links');
      return;
    }
    for (const name of readdirSync(skills).sort()) {
      const link = join(skills, name);
      if (!info(link)?.isSymbolicLink() || !within(markStore, resolve(skills, readlinkSync(link)))) continue;
      const standard = join(store, 'skills', name), available = existsSync(standard);
      if (!dryRun) {
        unlinkSync(link);
        if (available) createSymlink(standard, link, platform === 'win32' ? 'junction' : undefined);
      }
      record('copied', link, available ? 'repoint to Agent' : 'remove obsolete Mark link');
    }
  }
  const candidates = wrappers.map(([name, forwarding]) => {
    const path = join(home, '.local/bin', name);
    const entry = { path, status: 'not-converted', backup: null, probe: null };
    report.launchers.push(entry);
    return { name, forwarding, entry };
  });
  const probe = path => {
    try { return probeLauncher(path, { platform, home, store }); }
    catch (error) { return { error }; }
  };
  const probePassed = result => result.status === 0 && !result.error && !result.signal;
  const fail = error => error.code || (error instanceof SyntaxError ? 'Invalid settings JSON' : error.message);
  try {
    migrateProfile();
    migrateSkills();
    if (report.manual.some(item => item.reason.startsWith('durable importer failed'))) report.error = 'Durable session import failed';
  } catch (error) {
    report.error = fail(error);
    return report;
  }
  for (const { entry, name, forwarding } of candidates) {
    let temp, installed = false;
    try {
      const st = info(entry.path);
      const content = st?.isFile() ? readFileSync(entry.path, 'utf8') : '';
      const markerLine = `${name === 'pi.cmd' ? 'rem' : '#'} ${marker}`;
      const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
      const managed = ['', ' v2', ' v3'].some(version => lines.includes(markerLine + version));
      const mark = /pi-overlay|mark-ii/.test(content) || (platform !== 'win32' && st?.isSymbolicLink() && isMarkLauncherLink(entry.path));
      if (st && !mark && !managed) {
        entry.status = 'skipped';
        record('skipped', entry.path, 'unrecognized launcher; preserved');
        continue;
      }
      if (name === 'pi.cmd' && unsupportedCmd) {
        entry.reason = 'Destination cannot be represented in an ASCII .cmd launcher';
        record('manual', entry.path, entry.reason);
        continue;
      }
      const current = managed && content === forwarding;
      if (!current) {
        entry.backup = backup(entry.path);
        if (!dryRun) {
          mkdirSync(dirname(entry.path), { recursive: true });
          temp = join(dirname(entry.path), `.mark-migration-${randomUUID()}-${name}`);
          writeFileSync(temp, forwarding, { flag: 'wx', mode: 0o755 });
          renameLauncher(temp, entry.path);
          installed = true;
        }
      }
      if (!dryRun) {
        const result = probe(entry.path);
        const passed = probePassed(result);
        entry.probe = passed ? 'passed' : 'failed';
        if (!passed) {
          const detail = result.policyBlocked ? 'PowerShell execution policy' : result.error?.code || (result.error ? 'could not run probe' : result.signal || `exit ${result.status}`);
          entry.reason = `Launcher --version probe failed (${detail})`;
          if (installed) {
            try {
              if (entry.backup) {
                renameLauncher(entry.backup, entry.path);
                entry.probe = probePassed(probe(entry.path)) ? 'passed' : 'failed';
              } else {
                unlinkSync(entry.path);
                entry.probe = null;
              }
              entry.status = 'rolled-back';
              entry.backup = null;
            } catch (error) {
              entry.status = 'rollback-failed';
              entry.reason += `; rollback failed (${fail(error)})`;
            }
          } else entry.status = 'blocked';
          const cmdPassed = candidates.some(item => item.name === 'pi.cmd' && ['converted', 'already-forwarding'].includes(item.entry.status) && item.entry.probe === 'passed');
          if (!(name === 'pi.ps1' && result.policyBlocked && cmdPassed && entry.status !== 'rollback-failed')) report.error ??= entry.reason;
          record('manual', entry.path, entry.reason);
          continue;
        }
      }
      entry.status = current ? 'already-forwarding' : dryRun ? 'planned' : 'converted';
      record(current ? 'alreadyExisted' : 'copied', entry.path, current ? 'managed Agent launcher' : 'forward to Agent');
    } catch (error) {
      entry.status = 'blocked';
      entry.reason = fail(error);
      report.error ??= entry.reason;
      record('manual', entry.path, entry.reason);
    } finally {
      if (temp) {
        try { rmSync(temp, { force: true }); }
        catch { record('manual', temp, 'Could not remove temporary launcher'); }
      }
    }
  }
  if (!dryRun && !report.launchers.some(entry => ['converted', 'already-forwarding'].includes(entry.status) && entry.probe === 'passed')) report.error ??= 'No Agent forwarding launcher passed --version';
  return report;
}
