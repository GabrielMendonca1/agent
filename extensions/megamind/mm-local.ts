// mm's local API on this machine (loopback 127.0.0.1 + the api.json bearer; the
// same on macOS and Windows). The contract is site-resend-api docs/mm-context-mcp.md
// (§9 V1): features in /v1/status, the session registry (§1) and the two-layer
// context (§2). Every part is used only when mm announces its feature, so an
// older mm leaves the Agent exactly as it was.
import { forgetMmApi, mmStatusFeatures, readMmApi } from "./hub-proxy.ts";
import { carriesSecret } from "./egress.ts";
import { object, text } from "./gateway.ts";
import { safeInline } from "./messaging.ts";

export class MmUnavailableError extends Error {}

type Endpoint = { url: string; token: string };
export type MmDeps = { fetch?: typeof fetch; env?: NodeJS.ProcessEnv };

/** api.json of the running mm: MEGAMIND_HOME or ~/.config/megamind, then mm/api.json. */
export async function mmEndpoint(env: NodeJS.ProcessEnv = process.env): Promise<Endpoint> {
  const api = await readMmApi(env);
  if (!api) throw new MmUnavailableError("mm_unavailable: mm is not running on this machine. Next: open the Megamind app (or run mm), then retry.");
  return api;
}

/** One call to mm. 204 resolves to undefined; errors carry mm's flat {error,message}. */
export async function mmCall(deps: MmDeps, method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
  const { url, token } = await mmEndpoint(deps.env);
  // The caller scanned its body against the bearers known before this read; a
  // rotation in between is caught here, against the bearer this call carries.
  if (carriesSecret(body, [token])) throw new MmUnavailableError("secret_detected: the body carries mm's local credential; it never leaves this process.");
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(`${url}${path}`, { method, signal: signal ?? AbortSignal.timeout(120_000),
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  } catch (error) {
    if (signal?.aborted) throw error;
    // A refused or dead connection: mm may have restarted on another port.
    forgetMmApi();
    throw new MmUnavailableError("mm_unavailable: mm did not answer. Next: open the Megamind app (or run mm), then retry.");
  }
  // mm rejected the bearer: a restarted mm wrote a new one; the next call re-reads api.json.
  if (response.status === 401) forgetMmApi();
  if (response.status === 204) return undefined;
  const payload: unknown = await response.json().catch(() => undefined);
  if (response.ok) return payload;
  const code = object(payload) ? text(payload.error) : undefined;
  if (response.status === 404 && !code) throw new MmUnavailableError("mm_outdated: this mm does not have that feature yet. Next: update the Megamind app, then retry.");
  const message = object(payload) ? text(payload.message) : undefined;
  throw new MmUnavailableError(`${safeInline(code ?? `http_${response.status}`, 64)}${message ? `: ${safeInline(message, 300)}` : ""}`);
}

/** Features mm announces in /v1/status (empty when mm is absent or older). */
export async function mmFeatures(deps: MmDeps, signal?: AbortSignal): Promise<Set<string>> {
  try {
    // The same answer the hub proxy decision uses (one /v1/status per api.json version and 30 s).
    const api = await readMmApi(deps.env);
    return new Set(api ? await mmStatusFeatures(api, deps.fetch ?? fetch, signal) ?? [] : []);
  } catch { return new Set(); }
}

/** Layer 2 is a short delta; mm caps it, the Agent never forwards more than this. */
export const DELTA_MAX_CHARS = 800;
const NOTE_MAX = 120;

export type MmSessionInfo = {
  session_id: string; cwd: string; pid: number; pid_birth?: string; label?: string;
  origin_session_id?: string; open_command_id?: string;
};

/**
 * This Pi session in mm's registry (§1) and its context (§2). Layer 1 is read
 * once; Layer 2 only travels when its hash changed. While mm does not announce
 * mcp_v1 the Agent keeps its own hub presence, so the session is registered
 * with hub_presence "self" and mm does not mirror it.
 */
export class MmSession {
  private features = new Set<string>();
  private opened = false;
  private staticText?: string;
  /** The company mm mapped the cwd to at open, when any. */
  company?: string;
  private deltaHash?: string;
  // Layer 1 and the Layer 2 cursor belong to one opened session: open and close
  // start a new generation, and an answer for an older one changes nothing.
  private generation = 0;
  private openedId?: string;
  private last?: { busy: boolean; note?: string };
  constructor(private readonly deps: MmDeps = {}) {}

  has(feature: string): boolean { return this.features.has(feature); }

  async open(info: MmSessionInfo, signal?: AbortSignal): Promise<void> {
    this.company = undefined;
    this.generation++;
    this.openedId = undefined;
    this.staticText = undefined;
    this.deltaHash = undefined;
    const generation = this.generation;
    this.features = await mmFeatures(this.deps, signal);
    if (!this.features.has("sessions_v1")) return;
    // Pi keeps its own hub hello and intake until the Agent moves its hub
    // traffic to mm (V1.1), whatever mm offers; otherwise mm would mirror it twice.
    const opened = await mmCall(this.deps, "POST", "/v1/sessions", { ...info, harness: "pi", hub_presence: "self" }, signal);
    if (generation !== this.generation) return;
    this.opened = true;
    this.openedId = info.session_id;
    this.company = object(opened) && typeof opened.company === "string" ? opened.company : undefined;
    const context = object(opened) && object(opened.context) ? opened.context : undefined;
    const fixed = context && object(context.static) ? context.static : undefined;
    if (fixed && typeof fixed.text === "string") this.staticText = fixed.text;
  }

  /** Busy/idle and the short activity note; sent only when they change. */
  async heartbeat(id: string, busy: boolean, note?: string, lastInputAt?: string, force = false, signal?: AbortSignal): Promise<void> {
    if (!this.opened) return;
    const shortNote = note ? safeInline(note, NOTE_MAX) : undefined;
    if (!force && this.last?.busy === busy && this.last.note === shortNote) return;
    this.last = { busy, ...(shortNote ? { note: shortNote } : {}) };
    await mmCall(this.deps, "PUT", `/v1/sessions/${encodeURIComponent(id)}`, { busy, ...(shortNote ? { note: shortNote } : {}),
      ...(lastInputAt ? { last_input_at: lastInputAt } : {}) }, signal ?? AbortSignal.timeout(5000));
  }

  /** Layer 1: the text mm built at session open, or undefined without context_v1. */
  async staticContext(id: string, signal?: AbortSignal): Promise<string | undefined> {
    if (!this.opened || id !== this.openedId || !this.features.has("context_v1")) return undefined;
    if (this.staticText === undefined) {
      const generation = this.generation;
      const fixed = await mmCall(this.deps, "GET", `/v1/sessions/${encodeURIComponent(id)}/context/static`, undefined, signal ?? AbortSignal.timeout(5000));
      if (generation !== this.generation) return undefined;
      if (object(fixed) && typeof fixed.text === "string") this.staticText = fixed.text;
    }
    return this.staticText?.trim() || undefined;
  }

  /** Layer 2: the delta since the last one this session received, or undefined when nothing changed. */
  async delta(id: string, signal?: AbortSignal): Promise<string | undefined> {
    if (!this.opened || id !== this.openedId || !this.features.has("context_v1")) return undefined;
    const generation = this.generation;
    const since = this.deltaHash ? `?since=${encodeURIComponent(this.deltaHash)}` : "";
    const changed = await mmCall(this.deps, "GET", `/v1/sessions/${encodeURIComponent(id)}/context/delta${since}`, undefined, signal ?? AbortSignal.timeout(3000));
    if (generation !== this.generation || !object(changed) || typeof changed.text !== "string" || typeof changed.hash !== "string") return undefined;
    this.deltaHash = changed.hash;
    const body = changed.text.trim();
    return body ? (body.length > DELTA_MAX_CHARS ? `${body.slice(0, DELTA_MAX_CHARS - 1)}…` : body) : undefined;
  }

  async close(id: string): Promise<void> {
    if (!this.opened) return;
    this.opened = false;
    this.generation++;
    await mmCall(this.deps, "DELETE", `/v1/sessions/${encodeURIComponent(id)}`, undefined, AbortSignal.timeout(3000)).catch(() => undefined);
  }
}
