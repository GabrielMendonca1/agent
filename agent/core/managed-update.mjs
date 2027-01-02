// One non-blocking check per installation per day, after a managed project has
// successfully synced. No timer, service, project command or session restart.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { artifactPin } from './artifact-pin.mjs';
import { withDirectoryLock } from './lock.mjs';

export function checkManagedUpdate() {
  const env = process.env;
  if (env.AGENT_AUTO_UPDATE === '0' || env.PI_OFFLINE || env.CI || env.AGENT_CHILD === '1' ||
      env.AGENT_VERSION || env.AGENT_REPO || env.AGENT_PROFILE || env.AGENT_RELEASE_DIR ||
      env.AGENT_RELEASE_BASE_URL || env.AGENT_RELEASE_REPO || env.AGENT_RELEASE_PUBLIC_KEY) return;
  const pin = artifactPin(import.meta.url);
  if (!pin || pin.store !== join(homedir(), '.local', 'share', 'agent') ||
      (env.PI_CODING_AGENT_DIR && resolve(env.PI_CODING_AGENT_DIR) !== join(homedir(), '.agent'))) return;
  const bytes = readFileSync(join(pin.store, 'active.json'));
  const active = JSON.parse(bytes.toString());
  if (!active.agent?.enabled || active.agent.artifactId !== pin.artifactId || active.rolledBackAt ||
      active.partialActivation || active.release?.repo !== 'GabrielMendonca1/agent' || active.release.baseUrl ||
      dirname(active.overlayRepo) !== join(pin.store, 'overlay-bundles')) return;
  const marker = join(pin.store, 'managed-update-check');
  const due = withDirectoryLock(`${marker}.lock`, () => {
    const last = lstatSync(marker, { throwIfNoEntry: false });
    if (last && (!last.isFile() || Date.now() - last.mtimeMs < 86_400_000)) return false;
    writeFileSync(marker, '', { mode: 0o600 });
    return true;
  }, { waitMs: 0 });
  if (!due) return;
  // Reuse the signed installer in this installation, not a PATH lookup. Never
  // forward project settings, tokens, preload hooks or signing key overrides.
  const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    /^(HOME|USERPROFILE|PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|TMP|TEMP|TMPDIR|LOCALAPPDATA|APPDATA)$/i.test(key)));
  const child = spawn(process.execPath, [join(active.overlayRepo, 'scripts', 'agent-update.mjs'), '--install-artifact', 'latest'], {
    cwd: pin.store, stdio: 'ignore', windowsHide: true, detached: true,
    env: { ...childEnv, AGENT_INSTALL_DEPS: '0', AGENT_WARM_START: '0', AGENT_MANAGED_FROM: createHash('sha256').update(bytes).digest('hex') },
  });
  child.on('error', () => {});
  child.unref();
}
