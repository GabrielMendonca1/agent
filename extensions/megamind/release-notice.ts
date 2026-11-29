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

export async function checkReleaseNotice(notify: (message: string) => void): Promise<void> {
  const shared = globalThis as Record<symbol, unknown>;
  const pinned = process.env.AGENT_PI_ROOT || process.env.AGENT_JUICE_PI_ROOT;
  if (!pinned || shared[noticeKey]) return;
  try {
    // The launcher passes the physical package path; /reload does not re-run it.
    let loaded = await realpath(pinned);
    while (dirname(loaded) !== loaded && basename(dirname(loaded)) !== "releases") loaded = dirname(loaded);
    if (basename(dirname(loaded)) !== "releases") return;
    const store = dirname(dirname(loaded));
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
