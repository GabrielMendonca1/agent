// Local presence through mm (§9 V1, docs/mm-context-mcp.md §4 + Amendments 3-4):
// the sessions on this machine, from any client (Pi, Claude Code, Codex, …),
// messages between them, and a transcript excerpt. It is the only local
// channel: everything runs only when mm announces local_messages_v1.
import { createHash } from "node:crypto";
import { Type } from "typebox";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { object, text, toolError, type JsonObject } from "./gateway.ts";
import { looksSecret, safeInline } from "./messaging.ts";
import { mmCall, MmUnavailableError, type MmDeps } from "./mm-local.ts";
import { buildTranscript } from "./transcript.ts";

export const LOCAL_MESSAGE_TYPE = "megamind-local";
const BODY_MAX = 8 * 1024;
const AUTHORITY = "agent authority, not the operator's";

export type LocalItem = { id: string; from_session_id: string; from_label?: string; from_harness?: string; body: string;
  reply_to?: string; ask?: boolean; steer?: { mode: "queue" | "interrupt" }; created_at?: string;
  control?: { kind: "transcript"; request_id: string; max_chars: number } };

export type LocalDeps = MmDeps & {
  /** This session's id once mm registered it with local_messages_v1; undefined otherwise. */
  session: () => string | undefined;
  /** The active branch, to answer a transcript control when nothing was published yet. */
  branch?: () => SessionEntry[];
};

function parseItem(value: unknown): LocalItem | undefined {
  if (!object(value)) return undefined;
  const id = text(value.id), from = text(value.from_session_id), body = typeof value.body === "string" ? value.body : undefined;
  if (!id || !from || body === undefined) return undefined;
  return { id, from_session_id: from, body, ...(text(value.from_label) ? { from_label: text(value.from_label) } : {}),
    ...(text(value.from_harness) ? { from_harness: text(value.from_harness) } : {}), ...(text(value.reply_to) ? { reply_to: text(value.reply_to) } : {}),
    ...(value.ask === true ? { ask: true } : {}), ...(object(value.steer) ? { steer: { mode: value.steer.mode === "interrupt" ? "interrupt" as const : "queue" as const } } : {}),
    ...(text(value.created_at) ? { created_at: text(value.created_at) } : {}),
    ...(object(value.control) && value.control.kind === "transcript" && text(value.control.request_id) ? { control: { kind: "transcript" as const,
      request_id: text(value.control.request_id)!, max_chars: typeof value.control.max_chars === "number" ? value.control.max_chars : 6000 } } : {}) };
}

/** How a local item reads in the conversation: who sent it, under whose authority, and how to answer. */
export function formatLocalItem(item: LocalItem): string {
  const who = `${safeInline(item.from_label ?? item.from_session_id.slice(-6), 80)}${item.from_harness ? ` (${safeInline(item.from_harness, 32)})` : ""}`;
  const kind = item.ask ? "REQUEST" : "MESSAGE";
  return [`[local ${kind} ${safeInline(item.id, 64)} from ${who} — ${AUTHORITY}]`, item.body, "[/local]",
    `Another session on this machine sent this through mm. Reply with megamind_local {action: "send", to: "${safeInline(item.from_session_id, 64)}", reply_to: "${safeInline(item.id, 64)}", body}.`].join("\n");
}

/** Last 20 turns × 400 chars, secrets already redacted (buildTranscript), for mm to serve at once. */
export function localTranscript(branch: SessionEntry[]): { role: string; at: string; text: string }[] {
  return buildTranscript(branch, 20).map(row => ({ role: row.role, at: row.at, text: [...row.text].length > 400 ? `${[...row.text].slice(0, 399).join("")}…` : row.text }));
}

export class LocalPresence {
  private cursor = "";
  private polling = false;
  private stopped = false;
  private published?: string;
  private readonly lifetime = new AbortController();
  constructor(private readonly deps: LocalDeps) {}

  /** Publish the transcript when it changed (Amendment 4). */
  async publish(branch: SessionEntry[]): Promise<void> {
    const id = this.deps.session();
    if (!id) return;
    const turns = localTranscript(branch);
    const hash = createHash("sha256").update(JSON.stringify(turns)).digest("hex");
    if (hash === this.published) return;
    const previous = this.published;
    this.published = hash;
    try { await mmCall(this.deps, "PUT", `/v1/sessions/${encodeURIComponent(id)}/transcript`, { turns }, AbortSignal.timeout(5000)); }
    catch (error) { if (this.published === hash) this.published = previous; throw error; }
  }

  /**
   * Long-poll the inbox and hand each new item to `deliver`; ack the cursor only
   * after delivery, so a crash never loses an item. `seen` skips items this
   * session already inserted (a crash between insertion and ack).
   */
  async pollOnce(deliver: (items: LocalItem[]) => void, seen: (id: string) => boolean, signal?: AbortSignal): Promise<void> {
    const id = this.deps.session();
    if (!id || this.polling || this.stopped) return;
    this.polling = true;
    try {
      const batch = await mmCall(this.deps, "GET", `/v1/sessions/${encodeURIComponent(id)}/inbox?cursor=${encodeURIComponent(this.cursor)}&wait_s=25`, undefined, AbortSignal.any([signal ?? AbortSignal.timeout(35_000), this.lifetime.signal]));
      if (!object(batch)) return;
      const parsed = (Array.isArray(batch.items) ? batch.items : []).map(parseItem).filter((item): item is LocalItem => !!item);
      // A transcript control (the asker found nothing published) is answered
      // here and never enters the conversation.
      for (const item of parsed) if (item.control) await this.answer(item.control);
      const items = parsed.filter(item => !item.control && !seen(item.id));
      const cursor = text(batch.cursor);
      if (items.length) deliver(items);
      if (cursor && cursor !== this.cursor) {
        await mmCall(this.deps, "POST", `/v1/sessions/${encodeURIComponent(id)}/inbox/ack`, { cursor }, AbortSignal.timeout(5000));
        this.cursor = cursor;
      }
    } finally { this.polling = false; }
  }

  private async answer(control: NonNullable<LocalItem["control"]>): Promise<void> {
    const max = Math.max(1, Math.min(24_000, Math.floor(control.max_chars)));
    const body = localTranscript(this.deps.branch?.() ?? []).map(turn => `${turn.role}: ${turn.text}`).join("\n");
    await mmCall(this.deps, "POST", `/v1/local/transcript/${encodeURIComponent(control.request_id)}/result`,
      { text: body.length > max ? body.slice(body.length - max) : body }, AbortSignal.timeout(5000)).catch(() => undefined);
  }

  /** Ends the loop and the long-poll in flight, so a closing session does not wait for it. */
  stop(): void { this.stopped = true; this.lifetime.abort(); }
}

const s = (value: unknown, max = 200) => safeInline(text(value) ?? "", max);

const UNAVAILABLE = "unavailable: mm on this machine does not offer local sessions (needs local_messages_v1). Next: update or open the Megamind app; megamind_send still reaches sessions through the hub.";

/**
 * megamind_send to a session on this machine goes through mm, not the hub:
 * `undefined` when the target is not one of mm's local sessions (the hub
 * routes it), the send result otherwise.
 */
export async function sendLocalIfHere(deps: LocalDeps, to: string, body: string, signal?: AbortSignal): Promise<{ ok: boolean; text: string; id?: string } | undefined> {
  const self = deps.session();
  if (!self || to === self) return undefined;
  const listed = await mmCall(deps, "GET", "/v1/local/sessions", undefined, signal).catch(() => undefined);
  const rows = object(listed) && Array.isArray(listed.items) ? listed.items.filter(object) : [];
  if (!rows.some(row => text(row.session_id)?.toLowerCase() === to.toLowerCase())) return undefined;
  if (Buffer.byteLength(body, "utf8") > BODY_MAX) return { ok: false, text: "invalid_request: body exceeds 8 KB for a session on this machine. Next: send a summary and point to a file path." };
  const sent = await mmCall(deps, "POST", "/v1/local/messages", { from_session_id: self, to_session_id: to, body }, signal);
  const id = object(sent) ? s(sent.id, 64) : "";
  return { ok: true, id: id || undefined, text: `message ${id || "(no id)"} to ${safeInline(to, 64)} on this machine: ${object(sent) ? s(sent.state, 16) || "queued" : "queued"}.` };
}

export function registerLocalTool(pi: Pick<ExtensionAPI, "registerTool">, deps: LocalDeps): void {
  pi.registerTool({
    exposure: "deferred",
    name: "megamind_local",
    label: "Megamind Local",
    description: "Sessions on this machine through mm, from any client (Pi, Claude Code, Codex, Gemini, Antigravity). action list: who is here (harness, project, branch, busy, note). action send: a message to one of them (to: its session id; reply_to threads; ask: true asks for a tracked answer). action transcript: a recent excerpt of another session's conversation (read-only). No secrets; body up to 8 KB.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("list"), Type.Literal("send"), Type.Literal("transcript")]),
      to: Type.Optional(Type.String({ description: "send/transcript: the target session id from list" })),
      body: Type.Optional(Type.String({ description: "send: the message, up to 8 KB" })),
      reply_to: Type.Optional(Type.String({ description: "send: id of a local message you received" })),
      ask: Type.Optional(Type.Boolean({ description: "send: a request that expects an answer" })),
      chars: Type.Optional(Type.Number({ description: "transcript: character cap (default 6000, max 24000)" })),
    }),
    async execute(_id, params, signal) {
      const args: JsonObject = object(params) ? params : {};
      const self = deps.session();
      if (!self) return toolError(UNAVAILABLE);
      try {
        if (args.action === "list") {
          const listed = await mmCall(deps, "GET", "/v1/local/sessions", undefined, signal);
          const rows = object(listed) && Array.isArray(listed.items) ? listed.items.filter(object) : Array.isArray(listed) ? listed.filter(object) : [];
          const lines = rows.map(row => `${s(row.session_id, 64)}${row.session_id === self ? " (this session)" : ""} · ${s(row.harness, 32)}${text(row.label) && row.label !== row.harness ? ` · ${s(row.label, 80)}` : ""} · ${s(row.project_id, 64) || s(text(row.cwd)?.split(/[\\/]/u).filter(Boolean).pop(), 80) || "?"}${text(row.branch) ? `@${s(row.branch, 80)}` : ""} · ${row.busy === true || row.state === "busy" ? "busy" : "idle"}${text(row.note) ? ` · ${s(row.note, 120)}` : ""}`);
          return { content: [{ type: "text" as const, text: lines.join("\n") || "No other sessions on this machine." }], details: { sessions: rows.length } };
        }
        const to = text(args.to)?.trim();
        if (!to) return toolError("invalid_request: to is the target session id. Next: megamind_local {action: \"list\"}.");
        if (args.action === "transcript") {
          const chars = typeof args.chars === "number" ? Math.max(1, Math.min(24_000, Math.floor(args.chars))) : 6000;
          const read = await mmCall(deps, "POST", "/v1/local/transcript", { from_session_id: self, to_session_id: to, max_chars: chars }, signal);
          const turns = object(read) && Array.isArray(read.turns) ? read.turns.filter(object) : [];
          const textOut = object(read) && typeof read.text === "string" ? read.text : turns.map(turn => `${s(turn.role, 16)}: ${text(turn.text) ?? ""}`).join("\n");
          return { content: [{ type: "text" as const, text: textOut.slice(0, chars) || "That session has no transcript yet." }], details: { chars: Math.min(textOut.length, chars) } };
        }
        if (args.action !== "send") return toolError("invalid_request: action is list, send or transcript");
        const body = typeof args.body === "string" ? args.body : "";
        if (!body.trim()) return toolError("invalid_request: body is empty");
        if (Buffer.byteLength(body, "utf8") > BODY_MAX) return toolError("invalid_request: body exceeds 8 KB. Next: send a summary and point to a file path.");
        if (looksSecret(body)) return toolError("secret_detected: the body looks like a secret; local messages never carry credentials.");
        const sent = await mmCall(deps, "POST", "/v1/local/messages", { from_session_id: self, to_session_id: to, body,
          ...(text(args.reply_to) ? { reply_to: text(args.reply_to) } : {}), ...(args.ask === true ? { ask: true } : {}) }, signal);
        const id = object(sent) ? s(sent.id, 64) : "";
        const state = object(sent) ? s(sent.state, 16) : "";
        return { content: [{ type: "text" as const, text: `Sent ${id || "(no id)"} to ${safeInline(to, 64)}: ${state || "queued"}.` }], details: { id, state } };
      } catch (error) {
        if (error instanceof MmUnavailableError) return toolError(error.message);
        throw error;
      }
    },
  });
}
