import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkedToolCall, object, resultRecord, type AuthContext } from "./gateway.ts";
import { TOOL } from "./contract.ts";
import type { CoreItem } from "./core.ts";

type Stage = { session: string; cursor: string; items: CoreItem[] };
export const deliveryKey = (item: CoreItem) => `${item.wireKind ?? item.kind}:${item.id}:${item.version ?? 0}`;

/** Private write-ahead journal. The server serializes commit against transfer;
 * the local session branch is the durable enqueue receipt. */
export class IntakeJournal {
  readonly directory: string;
  constructor(root: string, auth: AuthContext, session: string) {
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
      await rename(temp, path);
      if (process.platform !== "win32") for (const path of [this.directory, dirname(this.directory), dirname(dirname(this.directory))]) {
        const dir = await open(path, "r");
        try { await dir.sync(); } finally { await dir.close(); }
      }
    } finally { await unlink(temp).catch(() => {}); }
  }

  async recover(inserted: ReadonlySet<string>, signal?: AbortSignal): Promise<CoreItem[]> {
    const names = await readdir(this.directory).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    const items = new Map<string, CoreItem>();
    for (const name of names.filter(name => /^[a-f0-9]{64}\.json$/u.test(name))) {
      const path = join(this.directory, name);
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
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
        retained = true;
        items.set(key, item);
      }
      if (!retained) await unlink(path);
    }
    return [...items.values()];
  }
}
