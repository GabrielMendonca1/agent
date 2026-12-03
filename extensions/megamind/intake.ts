import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join, win32 } from "node:path";
import { checkedToolCall, object, resultRecord, type AuthContext } from "./gateway.ts";
import { TOOL } from "./contract.ts";
import { isOwnRequest, type CoreItem } from "./core.ts";

export function intakeRoot(platform = process.platform, env = process.env, home = homedir()): string {
  if (env.ARCA_MEGAMIND_CACHE) return env.ARCA_MEGAMIND_CACHE;
  if (platform !== "win32") return join(home, ".cache", "arca-projects");
  const artifact = env.AGENT_ARTIFACT_ROOT;
  // The wrapper may pass --store without exporting AGENT_STORE. In an
  // installed run, the artifact lives under <store>/runtime/releases/<id>.
  const installed = artifact && /^(.*)[\\/]runtime[\\/]releases[\\/][^\\/]+[\\/]?$/iu.exec(artifact)?.[1];
  return win32.join(env.AGENT_STORE || installed || (env.LOCALAPPDATA
    ? win32.join(env.LOCALAPPDATA, "Agent") : win32.join(home, ".local", "share", "agent")), "megamind");
}

type JournalRuntime = { platform?: NodeJS.Platform; rename?: typeof rename };
type Stage = { session: string; cursor: string; items: CoreItem[] };
// Unfenced items (a request update to the asking session) carry no version: the
// hub delivers each status of the same request once, so the status keys them.
export const deliveryKey = (item: CoreItem) => `${item.wireKind ?? item.kind}:${item.id}:${item.version ?? 0}${item.version === undefined && item.ask?.status ? `:${item.ask.status}` : ""}`;

/** Private write-ahead journal. The server serializes commit against transfer;
 * the local session branch is the durable enqueue receipt. */
export class IntakeJournal {
  readonly directory: string;
  constructor(root: string, auth: AuthContext, session: string, private readonly runtime: JournalRuntime = {}) {
    const key = createHash("sha256").update(JSON.stringify([auth.company, auth.endpoint, auth.credentialHash, session])).digest("hex");
    this.directory = join(root, "intake-v7", key);
  }

  async stage(session: string, cursor: string, items: CoreItem[]): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const path = join(this.directory, createHash("sha256").update(cursor).digest("hex") + ".json");
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      const file = await open(temp, "wx", 0o600);
      try { await file.writeFile(JSON.stringify({ session, cursor, items })); await file.sync(); }
      finally { await file.close(); }
      const windows = (this.runtime.platform ?? process.platform) === "win32";
      // Node's Windows rename replaces the destination. Never unlink it first:
      // an open reader/antivirus can temporarily deny replacement.
      for (let attempt = 0;; attempt++) {
        try { await (this.runtime.rename ?? rename)(temp, path); break; }
        catch (error) {
          if (!windows || attempt >= 4 || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
          await delay(15 * (attempt + 1));
        }
      }
      if (!windows) for (const path of [this.directory, dirname(this.directory), dirname(dirname(this.directory))]) {
        const dir = await open(path, "r");
        try { await dir.sync(); } finally { await dir.close(); }
      }
    } finally { await unlink(temp).catch(() => {}); }
  }

  /** `drop`: committed items this session consumes without inserting (ask_user
   * replies). The caller must record them durably, or a restart replays them. */
  async recover(inserted: ReadonlySet<string>, signal?: AbortSignal, drop?: (item: CoreItem) => boolean): Promise<CoreItem[]> {
    const names = await readdir(this.directory).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    const items = new Map<string, CoreItem>();
    for (const name of names.filter(name => /^[a-f0-9]{64}\.json$/u.test(name))) {
      const path = join(this.directory, name);
      const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let stage: Stage;
      try { stage = JSON.parse(await file.readFile("utf8")); } finally { await file.close(); }
      const pending = stage.items.filter(item => !inserted.has(deliveryKey(item)));
      if (!pending.length) { await unlink(path); continue; }
      const ack = resultRecord(await checkedToolCall(TOOL.acknowledge, { session_id: stage.session, cursor: stage.cursor }, signal));
      const states = new Map<string, unknown>();
      if (Array.isArray(ack?.intake)) for (const row of ack.intake) {
        if (object(row)) states.set(`${row.kind}:${row.id}:${row.version}`, row.state);
      }
      const legacy = new Set(Array.isArray(ack?.acknowledged) ? ack.acknowledged : []);
      let retained = false;
      for (const item of pending) {
        const key = deliveryKey(item);
        const state = states.get(key);
        if (state === "fenced") continue;
        if (item.version === undefined && !legacy.has(item.id)) continue;
        if (state !== "committed" && item.version !== undefined) {
          throw new Error("Megamind did not confirm the staged delivery.");
        }
        if (isOwnRequest(item, stage.session) || drop?.(item)) continue;
        retained = true;
        items.set(key, item);
      }
      if (!retained) await unlink(path);
    }
    return [...items.values()];
  }
}
