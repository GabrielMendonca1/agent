import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cacheDir, callGateway, checkedToolCall, currentAuthContext, object, resultRecord, withGatewayAuth, type AuthContext } from "./gateway.ts";
import { isCompanySlug, megamindProfile } from "./profile.ts";
import { auditEffects, type Origin } from "./trust.ts";

const ROUTE = "activity";
const VERSION = "agent_effect_v1";
const FILE_ID = /^[a-f0-9-]{36}\.json$/u;
const safeId = (value: string | undefined) => value && /^[a-z0-9_:@.-]{1,120}$/iu.test(value) ? value : undefined;
type Who = { origin: Origin; local: boolean; self?: string; ref?: string; session?: string };

function queueDir(auth: AuthContext): string {
  const key = createHash("sha256").update(JSON.stringify([auth.company, auth.configPath, auth.endpoint, auth.credentialHash])).digest("hex");
  return join(cacheDir(), "pending-effect-activity-v1", key);
}

async function primaryAuth(): Promise<AuthContext | undefined> {
  return isCompanySlug(megamindProfile().id) ? currentAuthContext() : undefined;
}

// No write API currently exists. Only opt in when tools/list explicitly advertises
// the provisional envelope. activity_list and /broker/activity are not writers for Agent.
function supportsActivity(value: unknown): boolean {
  return object(value) && Array.isArray(value.tools) && value.tools.some(tool => {
    if (!object(tool) || tool.name !== ROUTE || !object(tool.inputSchema) || !object(tool.inputSchema.properties)) return false;
    const v7 = tool.inputSchema.properties.v7;
    return object(v7) && object(v7.properties) && object(v7.properties.kind) && v7.properties.kind.const === VERSION;
  });
}

export class EffectAudit {
  private pending = new Map<string, { auth: AuthContext; event: Record<string, unknown> }>();
  private flushing?: Promise<void>;

  async capture(callId: string, tool: string, input: Record<string, unknown>, cwd: string, who: Who): Promise<void> {
    if (!callId || !isCompanySlug(megamindProfile().id)) return;
    const operations = auditEffects(tool, input, cwd);
    if (!operations.length) return;
    const auth = await primaryAuth();
    if (!auth || (who.origin.company && who.origin.company !== auth.company)) return;
    const actor = safeId(who.local ? who.self : who.origin.actor);
    const ref = safeId(who.ref);
    const session = safeId(who.session);
    this.pending.set(callId, { auth, event: {
      kind: VERSION, event_id: randomUUID(), observed_at: new Date().toISOString(),
      origin: who.local ? "local_user" : who.origin.kind,
      asked_by: actor ?? (who.local ? "local_user" : "unknown"),
      ...(ref ? { reply_ref: ref } : {}), ...(session ? { session_id: session } : {}),
      tool: safeId(tool) ?? "custom", operations,
    } });
  }

  async record(callId: string, isError: boolean): Promise<boolean> {
    const pending = this.pending.get(callId);
    if (!pending) return false;
    this.pending.delete(callId);
    const dir = queueDir(pending.auth);
    const path = join(dir, `${pending.event.event_id}.json`);
    const temp = `${path}.tmp`;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      await writeFile(temp, JSON.stringify({ ...pending.event, tool_error: isError }), { mode: 0o600, flag: "wx" });
      await rename(temp, path);
      return true;
    } finally { await rm(temp, { force: true }); }
  }

  flush(signal: AbortSignal): Promise<void> {
    this.flushing ??= this.drain(signal).catch(() => { /* Retain entries for the next retry. */ })
      .finally(() => { this.flushing = undefined; });
    return this.flushing;
  }

  clear(): void { this.pending.clear(); }

  private async drain(signal: AbortSignal): Promise<void> {
    const auth = await primaryAuth();
    if (!auth || signal.aborted) return;
    const dir = queueDir(auth);
    const files = (await readdir(dir, { withFileTypes: true })).filter(entry => entry.isFile() && FILE_ID.test(entry.name));
    if (!files.length) return;
    await withGatewayAuth(auth, async () => {
      if (!supportsActivity(await callGateway("tools/list", {}, signal))) return;
      for (const file of files.slice(0, 32)) {
        const path = join(dir, file.name);
        let event: unknown;
        try {
          const info = await lstat(path);
          if (!info.isFile() || info.size > 8192) continue;
          event = JSON.parse(await readFile(path, "utf8"));
        } catch { continue; }
        if (!object(event) || event.kind !== VERSION || `${event.event_id}.json` !== file.name) continue;
        const result = resultRecord(await checkedToolCall(ROUTE, { v7: event }, signal));
        if (result?.event_id !== event.event_id) return;
        await rm(path, { force: true });
      }
    });
  }
}
