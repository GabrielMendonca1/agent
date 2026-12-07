// The hub's tool capabilities, remembered across sessions. The tools declared to
// the model are part of the prompt cache key (§9.2), so a session declares them
// before its first request and keeps them; what a hub answers later in the
// session only reaches the next one, through this cache.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AuthContext } from "./gateway.ts";

export type ToolCapabilities = { features: string[]; surfaceV8: boolean };
type Entry = ToolCapabilities & { at: number };

/** The features alignMegamindTools reads; nothing else is stored. */
const TOOL_FEATURES = ["collab_v7"];
const MAX_ENTRIES = 32;
// Per Agent profile (PI_CODING_AGENT_DIR): each profile decides its own tools.
// ARCA_MEGAMIND_CACHE, the tests' cache root, replaces it.
const dir = () => process.env.ARCA_MEGAMIND_CACHE || join(getAgentDir(), "megamind");
const file = () => join(dir(), "hub-tool-capabilities-v1.json");

// One entry per company, hub endpoint and credential (AuthContext.credentialHash,
// itself a hash): another company, hub, account or a rotated credential never
// reads it. The key is hashed again, so the file names none of them.
const keyOf = (auth: AuthContext) => createHash("sha256").update(`${auth.company}\n${auth.endpoint}\n${auth.credentialHash}`).digest("hex");
const shape = (features: Iterable<string>, surfaceV8: boolean): ToolCapabilities =>
  ({ features: TOOL_FEATURES.filter(feature => [...features].includes(feature)), surfaceV8 });
const same = (a: ToolCapabilities, b: ToolCapabilities) => a.surfaceV8 === b.surfaceV8 && a.features.join() === b.features.join();

function load(): Record<string, Entry> {
  try {
    const raw: unknown = JSON.parse(readFileSync(file(), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const entries: Record<string, Entry> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (!/^[0-9a-f]{64}$/u.test(key) || !value || typeof value !== "object") continue;
      const { features, surfaceV8, at } = value as Record<string, unknown>;
      if (!Array.isArray(features) || typeof surfaceV8 !== "boolean" || typeof at !== "number") continue;
      entries[key] = { ...shape(features.filter((feature): feature is string => typeof feature === "string"), surfaceV8), at };
    }
    return entries;
  } catch { return {}; }
}

/** What this hub declared last time, when known. */
export function cachedToolCapabilities(auth: AuthContext): ToolCapabilities | undefined {
  const entry = load()[keyOf(auth)];
  return entry ? { features: entry.features, surfaceV8: entry.surfaceV8 } : undefined;
}

// Written only when the answer changes (a hello every minute would otherwise rewrite it).
const written = new Map<string, ToolCapabilities>();

/** Remember what the hub declares now, for the next session. Best effort. */
export function rememberToolCapabilities(auth: AuthContext, features: ReadonlySet<string>, surfaceV8: boolean): void {
  const key = keyOf(auth);
  const next = shape(features, surfaceV8);
  const known = written.get(`${file()}\n${key}`);
  if (known && same(known, next)) return;
  try {
    const entries = load();
    if (!entries[key] || !same(entries[key], next)) {
      entries[key] = { ...next, at: Date.now() };
      const kept = Object.fromEntries(Object.entries(entries).sort(([, a], [, b]) => b.at - a.at).slice(0, MAX_ENTRIES));
      mkdirSync(dir(), { recursive: true, mode: 0o700 });
      const temp = `${file()}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify(kept)}\n`, { mode: 0o600 });
      renameSync(temp, file());
    }
    written.set(`${file()}\n${key}`, next);
  } catch { /* The next session then waits for the hub, as without a cache. */ }
}
