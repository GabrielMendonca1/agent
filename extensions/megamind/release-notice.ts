import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const noticeKey = Symbol.for("agent.megamind.releaseNoticeShown");

type Identity = { tag?: string; repo?: string; assetId?: string };

function newer(current: Identity | undefined, loaded: Identity | undefined): boolean {
  if (!current?.repo || current.repo !== loaded?.repo || !current.assetId || !loaded.assetId) return false;
  const parse = (tag?: string) => /^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(tag ?? "");
  const a = parse(current.tag), b = parse(loaded.tag);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) {
    if (a[i] !== b[i]) return BigInt(a[i]!) > BigInt(b[i]!);
  }
  if (!a[4] || !b[4]) return !a[4] && Boolean(b[4]);
  const left = a[4].split("."), right = b[4].split(".");
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const x = left[i]!, y = right[i]!;
    if (x === y) continue;
    const xn = /^\d+$/u.test(x), yn = /^\d+$/u.test(y);
    return xn && yn ? BigInt(x) > BigInt(y) : xn !== yn ? yn : x > y;
  }
  return left.length > right.length;
}

// The launcher passes the physical package path; /reload does not re-run it.
async function loadedRelease(): Promise<{ loaded: string; store: string } | undefined> {
  const pinned = process.env.AGENT_PI_ROOT || process.env.AGENT_JUICE_PI_ROOT;
  if (!pinned) return undefined;
  let loaded = await realpath(pinned);
  while (dirname(loaded) !== loaded && basename(dirname(loaded)) !== "releases") loaded = dirname(loaded);
  return basename(dirname(loaded)) === "releases" ? { loaded, store: dirname(dirname(loaded)) } : undefined;
}

// Keys are release directories as the updater wrote them (absolute; older stores: basenames).
function identityOf(identities: Record<string, Identity>, dir: string): Identity | undefined {
  return identities[dir] ?? Object.entries(identities).find(([key]) => basename(key) === basename(dir))?.[1];
}

let client: Promise<string> | undefined;

// Tag grammar matches the installer's validReleaseTag (scripts/lib/agent-distribution.mjs).
/** Runtime/version this process runs (not `current`), e.g. `agent/v0.6.9`; reported on hello. */
export function agentClient(): Promise<string> {
  return client ??= (async () => {
    try {
      const release = await loadedRelease();
      if (!release) return "agent/unknown";
      const identities: Record<string, Identity> = JSON.parse(await readFile(join(release.store, "release-identities.json"), "utf8"));
      const tag = identityOf(identities, release.loaded)?.tag;
      return typeof tag === "string" && /^[\w.+-]{1,200}$/u.test(tag) && tag !== "." && tag !== ".." ? `agent/${tag}` : "agent/unknown";
    } catch {
      return "agent/unknown";
    }
  })();
}

export async function checkReleaseNotice(notify: (message: string) => void): Promise<void> {
  const shared = globalThis as Record<symbol, unknown>;
  if (shared[noticeKey]) return;
  try {
    const release = await loadedRelease();
    if (!release) return;
    const { loaded, store } = release;
    const current = await realpath(join(store, "current"));
    if (loaded === current || dirname(current) !== dirname(loaded)) return;
    const identities: Record<string, Identity> = JSON.parse(await readFile(join(store, "release-identities.json"), "utf8"));
    if (!newer(identities[basename(current)], identities[basename(loaded)]) || shared[noticeKey]) return;
    shared[noticeKey] = true;
    notify("Agent updated: open a new session to use it");
  } catch {
    // Source checkout, incomplete install, or an update in progress.
  }
}
