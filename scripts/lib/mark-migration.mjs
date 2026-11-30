import { constants, chmodSync, copyFileSync, existsSync, lstatSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const info = p => { try { return lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
const within = (root, p) => p === root || p.startsWith(root + sep);

function probeForwarder(path, { platform, home }) {
  // Exercise the baked fallback, not the Megamind pane that invoked migration.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !['PI_CODING_AGENT_DIR', 'HOME', 'USERPROFILE', 'AGENT_STORE', '_AGENT_MIGRATION_PROBE'].includes(key.toUpperCase())));
  Object.assign(env, { HOME: home, USERPROFILE: home });
  const options = { env, stdio: 'ignore', timeout: 15_000, windowsHide: true };
  if (platform !== 'win32') return spawnSync(path, ['--version'], options);
  if (path.endsWith('.ps1')) {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', path, '--version'],
      { ...options, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
    // The identifiers are locale-independent. Never include raw child output in the report.
    return { ...result, policyBlocked: /PSSecurityException/.test(result.stderr) &&
      /FullyQualifiedErrorId\s*:\s*UnauthorizedAccess\b/.test(result.stderr) };
  }
  env._AGENT_MIGRATION_PROBE = path;
  return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/v:off', '/s', '/c', '""%_AGENT_MIGRATION_PROBE%" --version"'],
    { ...options, windowsVerbatimArguments: true });
}

export function migrateFromMark({ platform = process.platform, createSymlink = symlinkSync, renameLauncher = renameSync,
  probeLauncher = probeForwarder, dryRun = false, includeCredentials = false, home = homedir(),
  store = process.env.AGENT_STORE || join(home, '.local/share/agent'), destination = join(home, '.agent') } = {}) {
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
  function backup(path, adjacent = false) {
    const st = info(path);
    const base = st.isSymbolicLink() && !adjacent ? join(dirname(dirname(path)), 'mark-migration-backups', basename(path)) : path;
    let dst = `${base}.before-agent-migration`, n = 0;
    while (info(dst)) dst = `${base}.before-agent-migration-${++n}`;
    if (!dryRun) {
      mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
      if (st.isSymbolicLink()) {
        const target = readlinkSync(path);
        createSymlink(adjacent ? target : resolve(dirname(path), target), dst, platform === 'win32' ? 'junction' : undefined);
      } else { copyFileSync(path, dst, constants.COPYFILE_EXCL); chmodSync(dst, st.mode & 0o777); }
    }
    return dst;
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
    // Opt in to copying credentials as opaque files; never load or report their values.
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
    for (const name of ['sessions', 'subagent-jobs', 'keybindings.json', 'project-overviews', 'session-list-index.json']) copy(join(source, name), join(destination, name));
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
  const skillChanges = [];
  let skillStaging;
  function planSkills() {
    const skills = join(home, '.agents/skills');
    safeParents(dirname(skills));
    if (info(skills)?.isDirectory() && !info(skills).isSymbolicLink() && !existsSync(join(store, 'skills'))) record('manual', skills, 'Agent standard skills unavailable; activate Agent before migrating links');
    else if (info(skills)?.isDirectory() && !info(skills).isSymbolicLink()) {
      for (const name of readdirSync(skills).sort()) {
        const link = join(skills, name);
        if (!info(link)?.isSymbolicLink()) continue;
        const target = resolve(skills, readlinkSync(link));
        if (!within(markStore, target)) continue;
        const standard = join(store, 'skills', name);
        skillChanges.push({ link, standard: existsSync(standard) ? standard : null });
      }
    }
  }
  const skillReason = ({ standard, saved }) => `${standard ? 'repoint to Agent' : 'remove obsolete Mark link'}; backup: ${saved}`;
  function prepareSkills() {
    for (const [index, change] of skillChanges.entries()) {
      if (!dryRun) {
        skillStaging ??= mkdtempSync(join(home, '.agents', '.mark-migration-'));
        change.original = join(skillStaging, `${index}-original`);
        if (change.standard) {
          change.replacement = join(skillStaging, `${index}-replacement`);
          createSymlink(change.standard, change.replacement, platform === 'win32' ? 'junction' : undefined);
          if (platform !== 'win32') symlinkSync(readlinkSync(change.link), change.original);
        }
      }
    }
    for (const change of skillChanges) change.saved = backup(change.link);
  }
  function cutOverSkills() {
    for (const change of skillChanges) {
      // Windows cannot reliably replace one junction with another in one rename.
      // Move (don't unlink) the original, after the replacement is ready.
      if (!change.replacement || platform === 'win32') {
        renameSync(change.link, change.original);
        change.restore = true;
      }
      if (change.replacement) {
        renameSync(change.replacement, change.link);
        change.installed = change.restore = true;
      }
    }
  }
  const candidates = wrappers.map(([name, forwarding]) => {
    const path = join(home, '.local/bin', name);
    const entry = { path, status: 'not-converted', backup: null };
    report.launchers.push(entry);
    return { name, forwarding, entry };
  });
  const pending = [];
  const swapped = [];
  const ready = [];
  let preserveSkillStaging = false;
  let active;
  try {
    for (const candidate of candidates) {
      active = candidate;
      const { entry, name, forwarding } = candidate;
      const st = info(entry.path);
      const content = st?.isFile() ? readFileSync(entry.path, 'utf8') : '';
      const markerLine = `${name === 'pi.cmd' ? 'rem' : '#'} ${marker}`;
      const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
      const managed = ['', ' v2', ' v3'].some(version => lines.includes(markerLine + version));
      const mark = /pi-overlay|mark-ii/.test(content) || (platform !== 'win32' && st?.isSymbolicLink() && isMarkLauncherLink(entry.path));
      if (!mark && !managed) {
        entry.status = 'skipped';
        record('skipped', entry.path, 'missing or unrecognized launcher; preserved');
      } else if (name === 'pi.cmd' && unsupportedCmd) {
        entry.reason = 'Destination cannot be represented in an ASCII .cmd launcher; use PowerShell or an ASCII path relative to USERPROFILE';
        record('manual', entry.path, entry.reason);
      } else {
        candidate.current = managed && content === forwarding;
        pending.push(candidate);
      }
    }
    active = undefined;
    migrateProfile();
    planSkills();
    if (report.manual.some(item => item.reason.startsWith('durable importer failed'))) {
      throw new Error('Durable session import failed; launchers unchanged');
    }
    for (const candidate of pending) {
      active = candidate;
      const { entry, name, forwarding } = candidate;
      if (dryRun && !candidate.current) {
        entry.backup = backup(entry.path, true);
        entry.status = 'planned';
        record('copied', entry.path, `forward to Agent; backup: ${entry.backup}`);
        continue;
      }
      if (!dryRun && !candidate.current) {
        // The probe must resolve the same sibling Agent command as the final launcher.
        candidate.temp = join(dirname(entry.path), `.mark-migration-${randomUUID()}-${name}`);
        writeFileSync(candidate.temp, forwarding, { flag: 'wx', mode: 0o755 });
      }
      if (!dryRun) {
        const result = probeLauncher(candidate.temp ?? entry.path, { platform, home });
        if (result.status !== 0 || result.error || result.signal) {
          const cmd = candidates.find(item => item.name === 'pi.cmd');
          if (name === 'pi.ps1' && result.policyBlocked && (ready.includes(cmd) || cmd?.entry.status === 'already-forwarding')) {
            entry.status = 'blocked';
            entry.reason = 'PowerShell execution policy blocked the --version probe; pi.ps1 was left unchanged';
            record('manual', entry.path, entry.reason);
            continue;
          }
          const detail = result.policyBlocked ? 'PowerShell execution policy' : result.error?.code || result.signal || `exit ${result.status}`;
          throw new Error(`Launcher --version probe failed (${detail}); launchers unchanged`);
        }
      }
      if (candidate.current) {
        entry.status = 'already-forwarding';
        record('alreadyExisted', entry.path, dryRun ? 'managed forwarder; not probed in dry-run' : 'already forwards to Agent');
      } else ready.push(candidate);
    }
    active = undefined;
    prepareSkills();
    if (!dryRun) {
      // Complete all backups before publishing any launcher or skill link.
      for (const candidate of ready) {
        active = candidate;
        candidate.entry.backup = backup(candidate.entry.path, true);
      }
      active = undefined;
      cutOverSkills();
      for (const candidate of ready) {
        active = candidate;
        const { entry, temp } = candidate;
        renameLauncher(temp, entry.path);
        entry.status = 'converted';
        swapped.push(candidate);
      }
      for (const { entry } of swapped) record('copied', entry.path, `forward to Agent; backup: ${entry.backup}`);
    }
    for (const change of skillChanges) record('copied', change.link, skillReason(change));
  } catch (error) {
    report.error = error.code || (error instanceof SyntaxError ? 'Invalid settings JSON' : error.message);
    if (active) {
      active.entry.status = 'blocked';
      active.entry.reason = report.error;
      record('manual', active.entry.path, report.error);
    }
    for (const { entry } of swapped.reverse()) {
      try {
        renameLauncher(entry.backup, entry.path);
        entry.backup = null; // The rename consumed the backup and restored the original.
        entry.status = 'rolled-back';
      } catch (rollbackError) {
        entry.status = 'rollback-failed';
        record('manual', entry.path, `Restore launcher from ${entry.backup} (${rollbackError.code || 'rename failed'})`);
      }
    }
    for (const change of skillChanges.reverse()) {
      if (!change.restore) continue;
      try {
        if (platform === 'win32' && change.installed) renameSync(change.link, change.replacement);
        renameSync(change.original, change.link);
      } catch (rollbackError) {
        preserveSkillStaging = true;
        record('manual', change.link, `Restore skill link from ${change.saved} (${rollbackError.code || 'rename failed'})`);
      }
    }
  } finally {
    if (skillStaging && !preserveSkillStaging) {
      try { rmSync(skillStaging, { recursive: true, force: true }); }
      catch { record('manual', skillStaging, 'Could not remove staged skill links'); }
    }
    for (const { temp } of pending) {
      if (!temp) continue;
      try { rmSync(temp, { force: true }); }
      catch { record('manual', temp, 'Could not remove staged launcher'); }
    }
  }
  return report;
}
