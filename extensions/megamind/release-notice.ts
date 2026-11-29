import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const noticeKey = Symbol.for("agent.megamind.releaseNoticeShown");

async function installedAt(root: string): Promise<number> {
  const manifest = JSON.parse(await readFile(join(root, "agent-release.json"), "utf8"));
  return Date.parse(manifest.installedAt);
}

export async function checkReleaseNotice(notify: (message: string) => void): Promise<void> {
  const shared = globalThis as Record<symbol, unknown>;
  const pinned = process.env.AGENT_PI_ROOT || process.env.AGENT_JUICE_PI_ROOT;
  if (!pinned || shared[noticeKey]) return;
  try {
    // The launcher passes the physical package path; /reload does not re-run it.
    let loaded = await realpath(pinned);
    while (dirname(loaded) !== loaded && basename(dirname(loaded)) !== "releases") loaded = dirname(loaded);
    if (basename(dirname(loaded)) !== "releases") return;
    const current = await realpath(join(dirname(dirname(loaded)), "current"));
    if (loaded === current || !(await installedAt(current) > await installedAt(loaded)) || shared[noticeKey]) return;
    shared[noticeKey] = true;
    notify("Agent updated: open a new session to use it");
  } catch {
    // Source checkout, incomplete install, or an update in progress.
  }
}
