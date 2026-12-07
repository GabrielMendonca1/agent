import { coreErrorMessage } from "./error-message.ts";
// O núcleo do Megamind visto pelo cliente: hello, who, send, read, reply, bye.
// Este arquivo fala a v6 direto; `core-v5.ts` implementa a mesma interface sobre
// as tools antigas. Quem decide qual dos dois vale é `resolveCore`, pelo
// `capabilities.<empresa>.core` do `initialize`.
import { randomUUID } from "node:crypto";
import { CHAT_GROUP, CORE_V6, INBOX_KINDS, SESSION_UUID, TOOL, groupAddress, serverProfile, type InboxKind } from "./contract.ts";
import { megamindProfile } from "./profile.ts";
import { agentClient } from "./release-notice.ts";
import {
  callGateway,
  checkedToolCall,
  gatewayError,
  gatewayScope,
  GatewayCallError,
  GatewayPreSendError,
  currentAuthContext,
  withGatewayAuth,
  withGatewayCompany,
  withGatewayLifetime,
  verifyGatewayAuth,
  type AuthContext,
  object,
  optional,
  resultList,

  resultRecord,
  text,
  toolCall,
  type JsonObject,
} from "./gateway.ts";

/** Sessão de agente como `who` a devolve. */
export type CoreSession = {
  session_id: string;
  label?: string;
  project_id?: string;
  harness?: string;
  note?: string;
  branch?: string;
  /** `working` | `idle` | `closed`. */
  status?: string;
  last_seen?: string;
  /** Sessão do mesmo dispositivo que chamou: fala-se com ela por megamind_local. */
  same_device?: boolean;
  device_label?: string;
  at?: number;
};

export type CorePerson = { handle: string; owner_id?: string; name?: string; org_role?: string; app_online: boolean; sessions: CoreSession[] };

/** Contexto de org/repo devolvido pelo who do servidor novo. */
export type CoreWhoInfo = { org?: string; maintainers?: string[]; orgSyncFailed?: boolean };

/** Prioridade do projeto, só quando o projeto tem uma. */
export type CorePriority = { title: string; done: number; total: number; next?: string; blocked: string[] };

export type CoreHello = { session: unknown; features?: string[]; handle?: string; priority?: CorePriority };

export type CoreFrom = { kind?: string; handle?: string; label?: string; session_id?: string; project_id?: string };

/** Item de `read`: uma mensagem, um pedido, o andamento de um pedido seu ou uma resposta. */
export type CoreItem = {
  id: string;
  kind: InboxKind;
  from: CoreFrom;
  /** Proveniência opcional atribuída pelo hub, não pelo conteúdo do item. */
  from_owner_id?: string;
  from_via?: string;
  to?: string;
  /** Hub: kind of the original address (actor = a person). */
  to_kind?: string;
  body?: string;
  result?: string;
  result_owner_id?: string;
  result_via?: string;
  reply_to?: string;
  reply_ref?: string;
  repo?: string;
  wireKind?: string;
  version?: number;
  generation?: number;
  message?: JsonObject;
  task?: JsonObject;
  ask?: { title?: string; status?: string };
  created_at?: string;
  /** Arquivos de uma mensagem do chat; baixados com megamind_fetch. */
  attachments?: CoreAttachment[];
  body_placeholder?: boolean;
  explicit?: boolean;
  expires_at?: string;
  held?: true;
  /** Hub verdict: an informational item (owner agent report) that must not start or steer a turn. */
  wake?: false;
  /** Hub: a session_steer item; interrupt asks to stop the running turn first. */
  steer?: { mode: "queue" | "interrupt" };
};

/** Drop echoed requests, not status updates or requests from the owner's other sessions. */
export function isOwnRequest(item: CoreItem, sessionId: string): boolean {
  return item.kind === "ask" && item.from?.session_id?.toLowerCase() === sessionId.toLowerCase();
}

/** O servidor só marca posts retidos e só mostra a marca à conta autora. */
export function parseHeld(value: JsonObject): Pick<CoreItem, "held"> {
  return value.held === true ? { held: true } : {};
}

export type CoreAttachment = { name: string; size?: number; mime?: string };

/** `attachments` do servidor, só com nome válido; ausente quando não há arquivo. */
export function parseAttachments(value: unknown): { attachments?: CoreAttachment[] } {
  const out: CoreAttachment[] = [];
  for (const raw of Array.isArray(value) ? value : []) {
    if (!object(raw)) continue;
    const name = text(raw.name);
    if (!name) continue;
    const size = integer(raw.size);
    out.push({ name, ...(size !== undefined ? { size } : {}), ...optional(raw, "mime") });
  }
  return out.length > 0 ? { attachments: out } : {};
}

export type CoreTarget = { kind?: string; label?: string; handle?: string; session_id?: string };
export type DeliveryState = "live" | "queued" | "held";
export type CoreSent = { delivery?: DeliveryState; id?: string; to?: CoreTarget; woke: Array<{ session_id: string; label?: string }>; held: boolean };

export type HelloArgs = JsonObject & { session_id: string; project_id: string; harness: string; label: string; cwd?: string; last_input_at?: string; inbox_pin?: boolean; open_command_id?: string; spawn_command?: string; pid?: number; pid_birth?: string };
export type AskArgs = { title: string; ttl_hours?: number; project_id?: string };
export type SendArgs = { to: string; body: string; request_id?: string; to_session?: string; ask?: AskArgs; reply_to?: string; hold_without_session?: true };
export type ReadArgs = { with?: string; since?: string; limit?: number };
export type InboxBatch = { items: CoreItem[]; cursor?: string; discarded: number; malformed?: string[]; controls?: ControlItem[] };
export type ControlItem = {
  id: string;
  action: "close" | "transcript";
  command_id: string;
  from_owner_id?: string;
  from_via?: string;
  limit?: number;
  since?: string;
};
export type TranscriptRow = { role: "user" | "assistant" | "toolCall" | "toolResult"; at: string; text: string };
export type CommandResult = { command_id: string; ok: boolean; transcript?: TranscriptRow[] };
export type ReplyArgs = { id: string; status: string; result?: string };

/** Candidato de um endereço ambíguo (`conflict`, §endereço do contrato). */
export type AddressCandidate = { session_id?: string; label?: string; owner?: string; status?: string };

/** Recusa do servidor com o código do contrato: o cliente decide o que dizer. */
export class CoreError extends Error {
  readonly code: string | undefined;
  readonly candidates: AddressCandidate[];
  readonly detail?: unknown;

  constructor(message: string, code?: string, candidates: AddressCandidate[] = [], detail?: unknown) {
    super(message);
    this.code = code;
    this.candidates = candidates;
    this.detail = detail;
  }
}

export interface MegamindCore {
  /** 6 = núcleo novo; 5 = servidor antigo, atendido pelo adaptador. */
  readonly core: number;
  /** `true` quando a leitura da caixa ainda exige `acknowledge` (v5). */
  readonly acknowledges: boolean;
  /** Servidor anunciou `capabilities.<empresa>.direct_delivery`: aceita `to_session`. */
  readonly directDelivery: boolean;
  readonly features?: ReadonlySet<string>;
  readonly authContext?: AuthContext;
  /** Servidor anunciou `capabilities.<empresa>.agent_last_prompt`: pode levar a prévia do prompt. */
  readonly lastPrompt: boolean;
  /** Canal de grupo deste servidor (`arca` no antigo, `omni` no Omni novo). */
  readonly group: string;
  /** Metadados opcionais da última consulta who (servidores com metadados de org). */
  readonly whoInfo?: CoreWhoInfo;
  /** Servidor anunciou `capabilities.<empresa>.surface_v8`: serve as tools v8 (status, delegate, await...). */
  readonly surfaceV8?: boolean;
  /** Chama uma tool v8 pedindo o texto conciso do hub (só com `surfaceV8`). */
  v8?(name: string, args: JsonObject, signal?: AbortSignal, timeoutMs?: number): Promise<V8Result>;
  hello(args: HelloArgs, signal?: AbortSignal): Promise<CoreHello>;
  who(project_id?: string, signal?: AbortSignal): Promise<CorePerson[]>;
  send(session_id: string, args: SendArgs, signal?: AbortSignal): Promise<CoreSent>;
  read(session_id: string, args: ReadArgs, signal?: AbortSignal): Promise<CoreItem[]>;
  readInbox?(session_id: string, cursor: string, limit: number, signal?: AbortSignal): Promise<InboxBatch | CoreItem[]>;
  reply(session_id: string, args: ReplyArgs, signal?: AbortSignal): Promise<{ handoff?: string }>;
  bye(session_id: string, args: { summary: string; branch?: string; paths?: string[] }, signal?: AbortSignal): Promise<void>;
  ack(session_id: string, ids: string[], signal?: AbortSignal): Promise<void>;
}

/** Resposta de uma tool v8: texto conciso e dados, ou o erro com campo, dica e candidatos. */
export type V8Result = { text: string; data?: JsonObject; error?: { code?: string; message?: string; field?: string; expected?: string; hint?: string; candidates?: unknown } };

export const SESSION_STATES = ["working", "idle", "closed"];
export const SESSION_HARNESSES = ["pi", "claude-code", "codex", "desktop"];
export const REQUEST_ITEM_STATES = ["sent", "accepted", "declined", "in_progress", "done", "failed", "expired", "approved", "denied", "pending"];

export function enumField<K extends string>(record: JsonObject, field: K, allowed: readonly string[]): Partial<Record<K, string>> {
  const value = text(record[field]);
  return value && allowed.includes(value) ? optional(record, field) : {};
}

function integer(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : undefined;
}

/** `priority` do hello; ausente quando o projeto não tem prioridade nenhuma. */
export function parsePriority(value: unknown): CorePriority | undefined {
  if (!object(value)) return undefined;
  const title = text(value.title)?.trim();
  if (!title) return undefined;
  const blocked = Array.isArray(value.blocked)
    ? value.blocked.filter((item): item is string => typeof item === "string")
    : [];
  return {
    title,
    done: integer(value.done) ?? 0,
    total: integer(value.total) ?? 0,
    ...optional(value, "next"),
    blocked,
  };
}

export function parseSession(value: unknown, sessionDevice = false): CoreSession | undefined {
  if (!object(value)) return undefined;
  const session_id = text(value.session_id);
  if (!session_id) return undefined;
  const stamp = text(value.last_seen);
  const at = stamp ? Date.parse(stamp) : Number.NaN;
  return {
    session_id,
    ...optional(value, "label"),
    ...(sessionDevice ? optional(value, "device_label") : {}),
    ...optional(value, "project_id"),
    ...enumField(value, "harness", SESSION_HARNESSES),
    ...optional(value, "note"),
    ...optional(value, "branch"),
    ...enumField(value, "status", SESSION_STATES),
    ...optional(value, "last_seen"),
    ...(value.same_device === true ? { same_device: true } : {}),
    ...(Number.isFinite(at) ? { at } : {}),
  };
}

export function parsePeople(value: unknown, sessionDevice = false): CorePerson[] {
  const record = resultRecord(value);
  const people: CorePerson[] = [];
  for (const item of Array.isArray(record?.people) ? record.people : []) {
    if (!object(item)) continue;
    const handle = text(item.handle);
    if (!handle) continue;
    const sessions: CoreSession[] = [];
    for (const raw of Array.isArray(item.sessions) ? item.sessions : []) {
      const session = parseSession(raw, sessionDevice);
      if (session) sessions.push(session);
    }
    people.push({ handle, ...optional(item, "owner_id"), ...optional(item, "name"), ...enumField(item, "org_role", ["owner", "member", "none", "unknown"]), app_online: item.app_online === true, sessions });
  }
  return people;
}

const ITEM_KINDS: readonly string[] = INBOX_KINDS;
/** Id de registro do servidor (`^[a-z0-9]{15}$`); nunca truncado. */
const RECORD_ID = /^[a-z0-9]{1,64}$/u;

/** Only inbox reads parse controls, separately from all model-visible items. */
export function parseControls(record: JsonObject | undefined, features: ReadonlySet<string>): ControlItem[] {
  if (!(record && Object.hasOwn(record, "features") ? parseFeatures(record.features).includes("operator_grants")
    : features.has("operator_grants"))) return [];
  const controls: ControlItem[] = [];
  for (const raw of resultList(record)) {
    if (!object(raw) || raw.kind !== "control" || (raw.action !== "close" && raw.action !== "transcript")) continue;
    const id = text(raw.id), command_id = text(raw.command_id);
    if (!id || !command_id || !RECORD_ID.test(id) || !RECORD_ID.test(command_id)) continue;
    if (raw.action === "transcript" && ((raw.limit !== undefined && (typeof raw.limit !== "number"
      || !Number.isInteger(raw.limit) || raw.limit < 1)) || (raw.since !== undefined && (typeof raw.since !== "string"
      || !Number.isFinite(Date.parse(raw.since)))))) continue;
    controls.push({ id, command_id, action: raw.action, ...optional(raw, "from_owner_id"), ...optional(raw, "from_via"),
      ...(typeof raw.limit === "number" ? { limit: Math.min(200, raw.limit) } : {}), ...optional(raw, "since") });
  }
  return controls;
}

export function parseItem(value: unknown): CoreItem | undefined {
  if (!object(value)) return undefined;
  const kind = value.kind === "message" && value.chat_kind === "channel" ? "channel" : text(value.kind) ?? "";
  if (!ITEM_KINDS.includes(kind)) return undefined;
  const id = text(value.id)?.trim();
  if (!id || !RECORD_ID.test(id)) return undefined;
  const from = object(value.from) ? value.from : {};
  const ask = object(value.ask) ? { ...optional(value.ask, "title"), ...enumField(value.ask, "status", REQUEST_ITEM_STATES) } : undefined;
  return {
    id,
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: `kind` acabou de ser conferido contra ITEM_KINDS.
    kind: kind as CoreItem["kind"],
    from: { ...optional(from, "kind"), ...optional(from, "handle"), ...optional(from, "label"), ...optional(from, "session_id"), ...optional(from, "project_id") },
    ...optional(value, "from_owner_id"),
    ...optional(value, "from_via"),
    ...optional(value, "to"),
    ...optional(value, "to_kind"),
    ...optional(value, "body"),
    ...optional(value, "result"),
    ...optional(value, "result_owner_id"),
    ...optional(value, "result_via"),
    ...optional(value, "reply_to"),
    ...optional(value, "reply_ref"),
    ...optional(value, "repo"),
    ...(object(value.message) ? { message: value.message } : {}),
    ...(object(value.task) ? { task: value.task } : {}),
    ...(Number.isSafeInteger(value.version) && typeof value.version === "number" ? { version: value.version, wireKind: kind === "ask" ? "request" : kind === "reply" ? "request_update"
      : text(value.reply_ref)?.startsWith("chat:") ? "chat" : text(value.kind) } : {}),
    ...(Number.isSafeInteger(value.generation) && typeof value.generation === "number" ? { generation: value.generation } : {}),
    ...(ask && (ask.title || ask.status) ? { ask } : {}),
    ...optional(value, "created_at"),
    ...parseAttachments(value.attachments),
    ...optional(value, "expires_at"),
    ...(typeof value.explicit === "boolean" ? { explicit: value.explicit } : {}),
    ...(value.wake === false ? { wake: false as const } : {}),
    ...(object(value.steer) ? { steer: { mode: value.steer.mode === "interrupt" ? "interrupt" as const : "queue" as const } } : {}),
    ...(value.body_placeholder === true ? { body_placeholder: true } : {}),
    ...(kind === "message" ? parseHeld(value) : {}),
  };
}

export function parseItems(value: unknown): CoreItem[] {
  const record = resultRecord(value);
  const items: CoreItem[] = [];
  for (const raw of Array.isArray(record?.items) ? record.items : []) {
    const item = parseItem(raw);
    if (item) items.push(item);
  }
  return items;
}

export function parseFeatures(value: unknown): string[] {
  return Array.isArray(value) && value.every(feature => typeof feature === "string" && feature.length > 0) ? value : [];
}

export function deliveryOf(record: JsonObject): { delivery?: DeliveryState } {
  const state = object(record.delivery) ? record.delivery.state : undefined;
  return state === "live" || state === "queued" || state === "held" ? { delivery: state } : {};
}

export function parseSent(value: unknown): CoreSent {
  const record = resultRecord(value) ?? {};
  const woke: CoreSent["woke"] = [];
  for (const raw of Array.isArray(record.woke) ? record.woke : []) {
    if (!object(raw)) continue;
    const session_id = text(raw.session_id);
    if (session_id) woke.push({ session_id, ...optional(raw, "label") });
  }
  const target = object(record.to) ? record.to : undefined;
  const id = text(record.id) ?? text(record.message_id);
  return {
    ...(id ? { id } : {}),
    ...deliveryOf(record),
    ...(target
      ? { to: { ...optional(target, "kind"), ...optional(target, "label"), ...optional(target, "handle"), ...optional(target, "session_id") } }
      : {}),
    woke,
    held: record.held === true || woke.length === 0,
  };
}

/** Candidatos de `conflict`: quem mais casou com o endereço. */
export function parseCandidates(detail: unknown): AddressCandidate[] {
  const list = object(detail) && Array.isArray(detail.candidates) ? detail.candidates : [];
  const candidates: AddressCandidate[] = [];
  for (const item of list) {
    if (!object(item)) continue;
    candidates.push({
      ...optional(item, "session_id"),
      ...optional(item, "label"),
      ...optional(item, "owner"),
      ...enumField(item, "status", SESSION_STATES),
    });
  }
  return candidates;
}

/** Resultado recusado pelo servidor vira `CoreError` com código e candidatos. */
export function requireOk(_name: string, result: unknown): unknown {
  const failure = gatewayError(result);
  if (!failure) return result;
  const message = coreErrorMessage(failure.code);
  throw new CoreError(message, failure.code, parseCandidates(failure.detail), failure.detail);
}

/** `project_id` é anunciado no schema de `request_create`, sem flag no initialize. */
export async function requestProject(project_id: string | undefined, signal?: AbortSignal): Promise<string | undefined> {
  if (!project_id) return undefined;
  const listing = await callGateway("tools/list", {}, signal).catch((error: unknown) => {
    if (error instanceof GatewayCallError && error.rpcCode === -32601) return undefined;
    throw error;
  });
  if (object(listing) && Array.isArray(listing.tools) && listing.tools.some((tool) =>
    object(tool) && tool.name === TOOL.requestCreate && object(tool.inputSchema)
    && object(tool.inputSchema.properties) && object(tool.inputSchema.properties.project_id)
    && tool.inputSchema.properties.project_id.type === "string")) return project_id;
  return undefined;
}

/**
 * The hub answered and refused the payload (4xx, invalid params, or a coded tool
 * error). Transport failures, 401 and 429 say nothing about the fields sent.
 */
function rejectsPayload(error: unknown): boolean {
  if (!(error instanceof GatewayCallError) || error instanceof GatewayPreSendError) return false;
  if (error.status !== undefined) return error.status >= 400 && error.status < 500 && error.status !== 401 && error.status !== 429;
  return error.rpcCode === -32602 || /^(invalid_request|forbidden|not_found|conflict):/u.test(error.message);
}

/** Núcleo v6: cada chamada é uma tool do servidor, sem tradução. */
export class CoreV6 implements MegamindCore {
  readonly core = CORE_V6;
  readonly acknowledges = false;
  private readonly supportsDirectDelivery: boolean;
  private readonly supportsLastPrompt: boolean;
  get directDelivery(): boolean { return !this.awaitingHello && this.supportsDirectDelivery; }
  get lastPrompt(): boolean { return !this.awaitingHello && this.supportsLastPrompt; }
  readonly group: string;
  private readonly alias: string;
  readonly features: Set<string>;
  private readonly inboxCursor: boolean;
  private readonly agentCwd: boolean;
  private readonly sessionDevice: boolean;
  readonly surfaceV8: boolean;
  whoInfo?: CoreWhoInfo;

  private awaitingHello: boolean;

  constructor(capabilities: Omit<CoreProbe, "core"> = {}, awaitingHello = false) {
    this.awaitingHello = awaitingHello;
    this.features = new Set(parseFeatures(capabilities.features));
    this.inboxCursor = capabilities.inboxCursor === true;
    this.agentCwd = capabilities.agentCwd === true;
    this.sessionDevice = capabilities.sessionDevice === true;
    this.surfaceV8 = capabilities.surfaceV8 === true;
    this.supportsDirectDelivery = capabilities.directDelivery === true;
    this.supportsLastPrompt = capabilities.lastPrompt === true;
    this.group = capabilities.group ?? CHAT_GROUP;
    this.alias = capabilities.alias ?? this.group;
  }

  async hello(args: HelloArgs, signal?: AbortSignal): Promise<CoreHello> {
    const { cwd, repo_key, hidden, follow, active_task, ...legacy } = args;
    let sentClient = false;
    const send = async () => {
      const v7 = this.features.has("inbox_eligible_only");
      // `client` only goes to a hub whose current features advertise it.
      const client = this.features.has("agent_client") ? await agentClient() : undefined;
      sentClient = client !== undefined;
      const base = { ...legacy, ...(client ? { client } : {}), ...(this.features.has("collab_v7") ? { ...(follow ? { follow } : {}), ...(active_task !== undefined ? { active_task } : {}) } : {}), ...(v7 ? { agent_protocol: "v7", ...(repo_key ? { repo_key } : {}) } : {}),
        ...(v7 && hidden === true && this.features.has("hidden_sessions") ? { hidden: true } : {}) };
      const workingDir = cwd?.trim();
      const payload = !this.awaitingHello && this.agentCwd && workingDir !== undefined && !/\p{Cc}/u.test(workingDir) && [...workingDir].length <= 512
        ? { ...base, cwd: workingDir }
        : base;
      return resultRecord(await checkedToolCall(TOOL.hello, {
        ...payload, ...(this.features.has("channel_kind") ? { kinds: ["channel"] } : {}),
      }, signal)) ?? {};
    };
    let record;
    try { record = await send(); }
    catch (error) {
      // Never retry an uncertain write. A proven schema rejection can reflect
      // a flag rollback; reinitialize once, and never re-register hidden visibly.
      // A refusal does not prove nothing was written (the hub may store the
      // registration before validating other fields): `client` is dropped only
      // when the refreshed features show a hub that no longer advertises it.
      const refused = sentClient && rejectsPayload(error);
      const schemaRollback = error instanceof GatewayCallError && this.features.has("inbox_eligible_only") && error.validationHint.startsWith("invalid_request");
      if (!refused && !schemaRollback) throw error;
      const old = [...this.features].sort().join(",");
      const probe = await probeCore(signal);
      const features = probe.features ?? [];
      const clientWithdrawn = refused && !features.includes("agent_client");
      if (!clientWithdrawn && (!schemaRollback || features.slice().sort().join(",") === old)) throw error;
      this.features.clear();
      for (const feature of features) this.features.add(feature);
      if ((hidden && (!this.features.has("hidden_sessions") || !this.features.has("inbox_eligible_only"))) || (follow && !this.features.has("collab_v7"))) throw error;
      record = await send();
    }
    await verifyGatewayAuth();
    this.awaitingHello = false;
    if (Object.hasOwn(record, "features")) {
      this.features.clear();
      for (const feature of parseFeatures(record.features)) this.features.add(feature);
    }
    const you = object(record.you) ? record.you : undefined;
    const priority = parsePriority(record.priority);
    return {
      session: record.session,
      features: parseFeatures(record.features),
      ...(you ? optional(you, "handle") : {}),
      ...(priority ? { priority } : {}),
    };
  }

  async who(project_id?: string, signal?: AbortSignal): Promise<CorePerson[]> {
    const result = await checkedToolCall(TOOL.who, project_id ? { project_id } : {}, signal);
    const record = resultRecord(result) ?? {};
    this.whoInfo = {
      ...optional(record, "org"),
      ...(text(record.org_sync_error)?.trim() ? { orgSyncFailed: true } : {}),
      ...(Array.isArray(record.maintainers) ? { maintainers: record.maintainers.filter((v): v is string => typeof v === "string") } : {}),
    };
    return parsePeople(result, !this.awaitingHello && this.sessionDevice);
  }

  async send(session_id: string, args: SendArgs, signal?: AbortSignal): Promise<CoreSent> {
    const project_id = await requestProject(args.ask?.project_id, signal);
    const address = args.to.trim();
    const person = /^(?:@|actor:)/u.test(address);
    const hold = (args.hold_without_session || address.startsWith("@")) && this.features.has("held_delivery") ? { hold_when_offline: true } : {};
    // Explicit projects require request_create; that route already holds actor requests.
    if (args.ask && !args.hold_without_session && (project_id || (person && !hold.hold_when_offline))) {
      const to = SESSION_UUID.test(address) ? address.toLowerCase() : address;
      const record = resultRecord(requireOk(TOOL.requestCreate, await toolCall(TOOL.requestCreate, {
        from_session: session_id,
        to,
        title: args.ask.title,
        body: args.body,
        request_id: randomUUID(),
        ...(project_id ? { project_id } : {}),
      }, signal))) ?? {};
      const id = text(record.id) ?? text(record.message_id);
      return { ...deliveryOf(record), ...(id ? { id } : {}), to: person ? { kind: "person", label: to } : { kind: "session", session_id: to }, woke: [], held: person };
    }
    if (args.to_session && !this.directDelivery) throw new CoreError("this Mainframe cannot deliver to a specific session yet");
    const payload: JsonObject = {
      session_id,
      to: groupAddress(args.to, this.group, this.alias),
      body: args.body,
      request_id: args.request_id ?? randomUUID(),
      ...(args.to_session && this.directDelivery ? { to_session: args.to_session } : {}),
      ...(args.reply_to ? { reply_to: args.reply_to } : {}),
      ...hold,
      ...(args.ask ? { ask: { title: args.ask.title } } : {}),
    };
    return parseSent(requireOk(TOOL.conversation, await toolCall(TOOL.conversation, payload, signal)));
  }

  async read(session_id: string, args: ReadArgs, signal?: AbortSignal): Promise<CoreItem[]> {
    const payload: JsonObject = {
      session_id,
      ...(args.with ? { with: groupAddress(args.with, this.group, this.alias) } : {}),
      ...(args.since ? { since: args.since } : {}),
      ...(args.limit ? { limit: args.limit } : {}),
    };
    return parseItems(requireOk(TOOL.read, await toolCall(TOOL.read, payload, signal)));
  }

  async readInbox(session_id: string, cursor: string, limit: number, signal?: AbortSignal): Promise<InboxBatch | CoreItem[]> {
    const v7 = this.features.has("inbox_eligible_only");
    if (!this.inboxCursor && !v7) {
      if (!this.features.has("operator_grants")) return this.read(session_id, { limit }, signal);
      const result = requireOk(TOOL.read, await toolCall(TOOL.read, { session_id, limit }, signal));
      return { items: parseItems(result), discarded: 0, controls: parseControls(resultRecord(result), this.features) };
    }
    const result = requireOk(TOOL.read, await toolCall(TOOL.read, v7 ? { session_id, cursor: "" } : { session_id, cursor, limit, ...(this.features.has("channel_kind") ? { kinds: ["channel"] } : {}) }, signal));
    const record = resultRecord(result);
    if (!Array.isArray(record?.items) || record.items.length > (v7 ? 50 : limit)
      || typeof record.cursor !== "string" || (record.items.length === 0) !== (record.cursor === "")) {
      throw new CoreError("malformed Megamind inbox batch");
    }
    const items: CoreItem[] = [];
    const malformed: string[] = [];
    let discarded = 0;
    const controls = parseControls(record, this.features);
    for (const raw of record.items) {
      const kind = object(raw) ? text(raw.kind) : undefined;
      if (kind === "control") {
        if (v7 && object(raw) && !controls.some(control => control.id === raw.id && control.command_id === raw.command_id)) discarded++;
        continue;
      }
      if (!kind || !ITEM_KINDS.includes(kind)) { discarded++; continue; } // inclui decision legada
      const item = parseItem(raw);
      // O recibo é do lote inteiro: avise e pule itens inválidos para não travar a caixa.
      const fenced = object(raw) && (Object.hasOwn(raw, "version") || Object.hasOwn(raw, "generation"));
      if (!item || (v7 && fenced && (!(item.version && item.version > 0) || !(item.generation && item.generation > 0)))) malformed.push(`${kind} (id ${object(raw) && Object.hasOwn(raw, "id") ? "present" : "missing"})`);
      else items.push(item);
    }
    if (v7 && (discarded || malformed.length)) throw new CoreError("malformed Megamind fenced inbox batch");
    return { items, cursor: record.cursor, discarded, malformed, controls };
  }

  async reply(session_id: string, args: ReplyArgs, signal?: AbortSignal): Promise<{ handoff?: string }> {
    const payload: JsonObject = { session_id, id: args.id, status: args.status, ...(args.result ? { result: args.result } : {}) };
    const record = resultRecord(requireOk(TOOL.reply, await toolCall(TOOL.reply, payload, signal)));
    const handoff = record ? text(record.handoff_id) : undefined;
    return handoff ? { handoff } : {};
  }

  async bye(session_id: string, args: { summary: string; branch?: string; paths?: string[] }, signal?: AbortSignal): Promise<void> {
    await toolCall(TOOL.bye, {
      session_id,
      summary: args.summary,
      ...(args.branch ? { branch: args.branch } : {}),
      ...(args.paths ? { paths: args.paths } : {}),
    }, signal);
  }

  async ack(): Promise<void> {
    // A v6 confirma no `read` (via recibo ou auto-ack), nunca por ID.
  }

  /** Tool v8: `_meta` pede o texto conciso e o `structuredContent`; o erro vem com campo, dica e candidatos. */
  async v8(name: string, args: JsonObject, signal?: AbortSignal, timeoutMs?: number): Promise<V8Result> {
    const result = await toolCall(name, args, signal, { meta: { "megamind/surface": "v8" }, ...(timeoutMs ? { timeoutMs } : {}) });
    const record = object(result) ? result : {};
    const parts = Array.isArray(record.content) ? record.content : [];
    const body = parts.map((part) => object(part) ? text(part.text) : undefined).find((value) => value !== undefined) ?? "";
    if (record.isError === true) {
      let parsed: unknown;
      try { parsed = JSON.parse(body); } catch { parsed = undefined; }
      const error = object(parsed) && object(parsed.error) ? parsed.error : {};
      return { text: "", error: {
        ...optional(error, "code"), ...optional(error, "message"), ...optional(error, "field"), ...optional(error, "expected"), ...optional(error, "hint"),
        ...(error.candidates !== undefined ? { candidates: error.candidates } : {}),
      } };
    }
    return { text: body, ...(object(record.structuredContent) ? { data: record.structuredContent } : {}) };
  }
}

/** O que o `initialize` revela: a versão do núcleo e os campos opcionais. */
export type CoreProbe = { core?: number; surfaceV8?: boolean; features?: string[]; lastPrompt?: boolean; directDelivery?: boolean; inboxCursor?: boolean; agentCwd?: boolean; sessionDevice?: boolean; group?: string; alias?: string };

/** `capabilities.<empresa>.core` e `serverInfo` do `initialize`. */
export async function probeCore(signal?: AbortSignal): Promise<CoreProbe> {
  const result = await callGateway("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "arca-megamind-pi", version: "6" },
  }, signal);
  const record = object(result) ? result : undefined;
  const capabilities = record && object(record.capabilities) ? record.capabilities : undefined;
  const scope = gatewayScope();
  const { server, group, alias } = serverProfile(capabilities, scope ?? megamindProfile().id);
  const info = record && object(record.serverInfo) ? record.serverInfo : undefined;
  const core = server ? integer(server.core) : undefined;
  // Servidor antigo não anuncia os campos opcionais e pode recusar o argumento desconhecido.
  const optionalCapabilities = {
    features: parseFeatures(server && Object.hasOwn(server, "features") ? server.features : capabilities?.features),
    lastPrompt: server?.agent_last_prompt === true,
    directDelivery: server?.direct_delivery === true,
    inboxCursor: server?.inbox_cursor === true,
    agentCwd: server?.agent_cwd === true,
    sessionDevice: server?.session_device === true,
    surfaceV8: server?.surface_v8 === true,
  };
  if (core !== undefined) return { core, group, alias, ...optionalCapabilities };
  const version = info ? Number.parseInt(text(info.version) ?? "", 10) : Number.NaN;
  return { ...(Number.isFinite(version) ? { core: version } : {}), group, alias, ...optionalCapabilities };
}

// AuthContext is interned by endpoint, tenant and credential hash. Replacing the
// context (even on a return to a prior hub) deliberately invalidates discovery.
const cores = new Map<string | undefined, { auth: AuthContext; lifetime?: AbortSignal; pending: Promise<MegamindCore> }>();

function bindCore(core: MegamindCore, auth: AuthContext, signal?: AbortSignal): MegamindCore {
  const scope = gatewayScope();
  return new Proxy(core, {
    get(target, key, receiver) {
      if (key === "authContext") return auth;
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const call = () => withGatewayAuth(auth, () => Reflect.apply(value, target, args));
        const run = () => signal ? withGatewayLifetime(signal, call) : call();
        return scope === undefined ? run() : withGatewayCompany(scope, run);
      };
    },
  });
}

/** O núcleo desta sessão: v6 quando o servidor o anuncia, senão o adaptador v5. */
export async function resolveCore(signal?: AbortSignal, requireProbe = false, auth?: AuthContext, reconnect = false, lifetime?: AbortSignal): Promise<MegamindCore> {
  lifetime?.throwIfAborted();
  auth ??= await currentAuthContext();
  lifetime?.throwIfAborted();
  if (!auth) { resetCore(); throw new GatewayCallError(coreErrorMessage("unauthenticated")); }
  const context = auth;
  const scope = gatewayScope();
  let cached = cores.get(scope);
  if (cached?.auth !== context || cached.lifetime !== lifetime) {
    const awaitingHello = scope === undefined && (reconnect || cached !== undefined);
    const pending = withGatewayAuth(context, async () => {
      const probe = await probeCore(signal);
      lifetime?.throwIfAborted();
      // The new hub must first complete hello before optional comms are enabled.
      if (awaitingHello) probe.features = probe.features?.filter(feature => feature === "inbox_eligible_only" || feature === "collab_v7" || feature === "hidden_sessions" || feature === "agent_client");
      if (probe.core !== undefined && probe.core >= CORE_V6) return bindCore(new CoreV6(probe, awaitingHello), context, lifetime);
      const { CoreV5 } = await import("./core-v5.ts");
      lifetime?.throwIfAborted();
      return bindCore(new CoreV5(probe, awaitingHello), context, lifetime);
    });
    cached = { auth: context, lifetime, pending };
    cores.set(scope, cached);
  }
  const entry = cached;
  try {
    const core = await entry.pending;
    signal?.throwIfAborted();
    lifetime?.throwIfAborted();
    return core;
  } catch (error) {
    if (cores.get(scope) === entry) cores.delete(scope);
    signal?.throwIfAborted();
    lifetime?.throwIfAborted();
    // Falha transitória não autoriza ler a caixa por um protocolo que confirma por ID.
    if (requireProbe && !(error instanceof GatewayCallError && error.rpcCode === -32601)) throw error;
    const names = serverProfile(undefined, scope ?? megamindProfile().id);
    const { CoreV5 } = await import("./core-v5.ts");
    lifetime?.throwIfAborted();
    return bindCore(new CoreV5(names), context, lifetime);
  }
}

/** Esquece o núcleo detectado (fim de sessão e testes). */
export function resetCore(): void {
  cores.delete(gatewayScope());
}
