import { observedSecretValues, scanOutbound, SecretDetected } from "./egress.ts";
import { debuglog } from "node:util";
import { coreErrorMessage } from "./error-message.ts";
// Transporte da extensão arca-megamind: config do enrollment, credencial e a chamada
// JSON-RPC ao gateway MCP. Módulo puro — nenhuma dependência de `pi`.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { URL } from "node:url";
import { eventsUrl, FIELD } from "./contract.ts";
import { hubProxy, hubProxyEndpoint, isHubProxyUrl, readMmApi, resetHubProxy } from "./hub-proxy.ts";
import { enrolledCompanies, megamindName, megamindOffMessage, megamindProfile, type MegamindCompanyId, type MegamindProfile } from "./profile.ts";

const PROTOCOL = "2025-03-26";
const TIMEOUT_MS = 15_000;
const MAX_RESPONSE = 4 * 1024 * 1024;
/** Marcador interno que leva o erro MCP do execute até o hook tool_result. */
export const ERROR_DETAIL = "__arca_megamind_mcp_error";

export type JsonObject = Record<string, unknown>;
export type ToolContent = { type: string } & JsonObject;
export type ToolOutput = { content: ToolContent[]; details: JsonObject };

export function object(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** `{campo: valor}` quando o campo veio como string; `{}` quando faltou. */
export function optional<K extends string>(source: JsonObject, field: K): { [P in K]?: string } {
  const value = text(source[field]);
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a chave é `field`, com string ou ausente, que é exatamente o tipo declarado.
  return (value === undefined ? {} : { [field]: value }) as { [P in K]?: string };
}

export function configPath(): string | undefined {
  return megamindProfile().configPath;
}

export const MEGAMIND_OFF = "Megamind is off for this session";

export function megamindDisabled(): boolean {
  const { id } = megamindProfile();
  return id === "none" || (id === "personal" && enrolledCompanies().length === 0);
}

// Cache local (marcadores, varredura); ARCA_MEGAMIND_CACHE existe para testes.
export function cacheDir(): string {
  return process.env.ARCA_MEGAMIND_CACHE || join(homedir(), ".cache", "arca-projects");
}

export type Metadata = { endpoint: string; tokenFile: string; eventsUrl?: string };

export async function metadata(): Promise<Metadata> {
  return readMetadata(megamindProfile());
}

async function readMetadata({ configPath: path, enrollment }: MegamindProfile): Promise<Metadata> {
  if (!path) throw new Error(MEGAMIND_OFF);
  if (enrollment) return enrollment;
  const raw: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!object(raw) || typeof raw.endpoint !== "string" || typeof raw.token_file !== "string") {
    throw new Error(`${megamindName()} config is invalid`);
  }
  return {
    endpoint: raw.endpoint,
    tokenFile: raw.token_file,
    // O enrollment pode declarar a rota SSE; sem isso ela é derivada do endpoint.
    ...(typeof raw.events_url === "string" ? { eventsUrl: raw.events_url } : {}),
  };
}

/** Estado observável do transporte, para diagnóstico (`/megamind`). Sem segredo. */
export const gatewayStatus: { lastOkAt: number; lastErrorAt: number; lastError: string } = {
  lastOkAt: 0,
  lastErrorAt: 0,
  lastError: "",
};

export async function token(path: string): Promise<string> {
  const info = await lstat(path);
  if (!info.isFile()) throw new Error(`${megamindName()} credential file must be mode 0600`);
  // No Windows `mode` não reflete permissão real (a ACL do usuário protege
  // %USERPROFILE%\.config\arca-projects, onde a credencial mora):
  // checar bits ali reprovaria toda credencial válida.
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new Error(`${megamindName()} credential file must be mode 0600`);
  }
  const value = (await readFile(path, "utf8")).trim();
  if (!value) throw new Error(`${megamindName()} credential file is empty`);
  return value;
}

/**
 * Remove controle, separadores de linha/parágrafo e format chars (bidi, zero-width).
 * Mesmo conjunto que o gateway rejeita em `arcaNote`/`arcaLabel`: filtrar aqui
 * evita mandar presença que o servidor recusa.
 */
export function stripControl(value: string): string {
  return value.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Cf}]/gu, "");
}

/** Única redação de credencial da extensão (mensagem de erro e corpo de megamind_send). */
export function redactBearer(value: string): string {
  return value.replace(/Bearer\s+\S+/giu, "Bearer [redacted]");
}

const debug = debuglog("megamind");
function debugRemoteError(value: string | undefined, bearer: string): void {
  if (!value || !debug.enabled) return;
  const clean = stripControl(redactBearer(value.replaceAll(bearer, "[redacted]")))
    .replace(/\b(token|access_token|api_key|key|sig|signature|password|secret|code)\s*[:=]\s*[^&\s]+/giu, "$1=[redacted]");
  debug("remote error: %s", clean.slice(0, 512));
}

export class GatewayCallError extends Error {
  readonly rpcCode?: number;
  readonly validationHint: string;
  /** HTTP status when the gateway answered with a non-2xx response. */
  readonly status?: number;

  constructor(message: string, rpcCode?: number, validationHint = message, status?: number) {
    super(message);
    this.rpcCode = rpcCode;
    this.validationHint = validationHint;
    this.status = status;
  }
}

/** The request cannot have reached the peer. Other transport failures are ambiguous. */
export class GatewayPreSendError extends GatewayCallError {}

export function statusError(status: number): GatewayCallError {
  const code = new Map([[400, "invalid_request"], [401, "unauthenticated"], [403, "forbidden"], [404, "not_found"], [409, "conflict"], [429, "rate_limited"]]).get(status);
  const message = `${coreErrorMessage(code)} (HTTP ${status})`;
  return new GatewayCallError(message, undefined, message, status);
}

/**
 * An error mm's hub proxy produced itself (header `Megamind-Proxy: mm`, flat
 * {error,message}): the request never reached the hub, so it is not a hub or
 * credential verdict. mm's api.json is re-read on the next call.
 */
export async function proxyError(response: Response): Promise<GatewayPreSendError | undefined> {
  if (response.headers.get("megamind-proxy")?.trim().toLowerCase() !== "mm") return undefined;
  resetHubProxy();
  let code = `http_${response.status}`, detail = "";
  try {
    const body: unknown = await readBoundedJson(response, 16 * 1024);
    if (object(body)) { code = text(body.error) ?? code; detail = text(body.message) ?? ""; }
  } catch { await response.body?.cancel().catch(() => undefined); }
  const clean = (value: string, max: number) => redactBearer(stripControl(value)).slice(0, max);
  return new GatewayPreSendError(`mm_proxy: ${clean(code, 64)}${detail ? `: ${clean(detail, 300)}` : ""}. The hub was not reached. Next: retry; if it repeats, restart the Megamind app.`, undefined, "", response.status);
}

export function safeMessage(error: unknown): string {
  return error instanceof Error ? redactBearer(error.message) : `${megamindName()} request failed`;
}

/** Mesmo crivo de transporte para MCP e SSE: HTTPS (ou localhost explícito), sem credencial na URL. */
export function assertSafeUrl(value: string): URL {
  const url = new URL(value);
  if (isHubProxyUrl(url) && !url.username && !url.password && !url.search && !url.hash) return url;
  if (url.username || url.password || url.search || url.hash || (url.protocol !== "https:" && !(url.protocol === "http:" && process.env.ARCA_ALLOW_INSECURE_LOCALHOST === "1" && ["localhost", "127.0.0.1", "::1"].includes(url.hostname)))) {
    throw new Error(`${megamindName()} gateway must use HTTPS`);
  }
  return url;
}

// The identity object changes even when a previously observed account or hub returns.
export type AuthContext = Readonly<{ company: string; configPath: string; endpoint: string; credentialHash: string }>;
const observedSecrets = new Map<string | undefined, string>();
export function configuredSecretValues(): string[] {
  return [...observedSecrets.values(), ...observedSecretValues(), ...Object.entries(process.env).flatMap(([key, value]) => /(?:TOKEN|API_KEY|PASSWORD|SECRET|PRIVATE_KEY)$/iu.test(key) && value ? [value] : [])];
}
/** The same values plus mm's bearer as api.json has it now (a rotation since the last read is known), whatever the transport. */
export async function currentSecretValues(): Promise<string[]> {
  const mm = await readMmApi();
  return [...configuredSecretValues(), ...(mm ? [mm.token] : [])];
}
const observedAuth = new Map<string | undefined, AuthContext>();
const companyScope = new AsyncLocalStorage<MegamindCompanyId>();
export const gatewayScope = () => companyScope.getStore();
export function withGatewayCompany<T>(company: MegamindCompanyId, run: () => T): T {
  return companyScope.run(company, run);
}
const sessionSignal = new AsyncLocalStorage<AbortSignal>();

export function withGatewayLifetime<T>(signal: AbortSignal, run: () => T): T {
  return sessionSignal.run(signal, run);
}

const requiredAuth = new AsyncLocalStorage<AuthContext>();
const authObservation = new AsyncLocalStorage<Set<AuthContext>>();

async function loadAuth() {
  const profile = megamindProfile();
  const scope = gatewayScope();
  try {
    if (profile.id === "none") throw new Error(megamindOffMessage(profile));
    const selected = scope === undefined || scope === profile.id ? profile : enrolledCompanies().find(company => company.id === scope);
    if (!selected?.configPath) throw new Error(MEGAMIND_OFF);
    const path = resolve(selected.configPath);
    // A company mm enrolled goes through mm's hub proxy when it offers one: the
    // company token is then never read here (§9 V1.1). The auth context keeps
    // naming the hub and the enrollment, not mm's port or local bearer, so an mm
    // restart is not an enrollment change (presence, journals and grants stay).
    const proxy = selected.enrollment ? await hubProxy() : undefined;
    const config = await readMetadata(selected);
    const url = assertSafeUrl(config.endpoint);
    const hub = url.href;
    const endpoint = proxy ? assertSafeUrl(hubProxyEndpoint(proxy, selected.id)).href : hub;
    // A custom config file can still be enrolled at a canonical tenant MCP route.
    const id = selected.id === "custom" ? /\/api\/(arca|omni)\/mcp\/?$/u.exec(url.pathname)?.[1] ?? selected.id : selected.id;
    const bearer = proxy ? proxy.token : await token(config.tokenFile);
    // mm's bearer is recorded where it is read (readMmApi, one entry per mm
    // root), so a rotation leaves no second copy here; a company token stays.
    if (!proxy) observedSecrets.set(scope, bearer);
    const credentialHash = createHash("sha256").update(proxy ? `mm-hub-proxy\n${resolve(config.tokenFile)}` : bearer).digest("hex");
    let context = observedAuth.get(scope);
    if (context?.company !== id || context.configPath !== path || context.endpoint !== hub || context.credentialHash !== credentialHash) {
      context = { company: id, configPath: path, endpoint: hub, credentialHash };
      observedAuth.set(scope, context);
    }
    // mm's proxy serves only the account this session was opened under (409 account_changed otherwise).
    const extraHeaders: Record<string, string> = proxy && selected.enrollment ? { "Megamind-Account": selected.enrollment.account } : {};
    return { endpoint, bearer, context, eventsEndpoint: proxy ? undefined : config.eventsUrl, viaMm: proxy !== undefined, extraHeaders };
  } catch (error) {
    observedAuth.delete(scope);
    throw error;
  }
}

export async function currentAuthContext(): Promise<AuthContext | undefined> {
  try { return (await loadAuth()).context; } catch { return undefined; }
}

export function isCurrentAuth(context: AuthContext): boolean {
  return context === observedAuth.get(gatewayScope());
}

/** Observe the exact auth used by the RPCs, not a separate preflight snapshot. */
export async function observeAuth<T>(run: () => Promise<T>): Promise<{ result: T; context?: AuthContext }> {
  const contexts = new Set<AuthContext>();
  const result = await authObservation.run(contexts, run);
  const context = contexts.size === 1 ? contexts.values().next().value : undefined;
  return { result, context };
}

export function withGatewayAuth<T>(context: AuthContext, run: () => T): T {
  return requiredAuth.run(context, run);
}

export async function verifyGatewayAuth(): Promise<void> {
  if (requiredAuth.getStore()) await gatewayAuth();
}

export async function gatewayAuth() {
  const lifetime = sessionSignal.getStore();
  lifetime?.throwIfAborted();
  const auth = await loadAuth();
  lifetime?.throwIfAborted();
  const expected = requiredAuth.getStore();
  if (expected && expected !== auth.context) throw new GatewayCallError("Megamind enrollment changed. Retry the request.");
  return auth;
}

/** Bound streamed JSON, even when the peer omitted Content-Length. */
export async function readBoundedJson(response: Response, maxBytes: number, signal?: AbortSignal): Promise<unknown> {
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d+$/u.test(length) || Number(length) > maxBytes)) {
    throw new Error("gateway response is too large");
  }
  if (!response.body) throw new Error("gateway returned an empty response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      signal?.throwIfAborted();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) throw new Error("gateway response is too large");
      chunks.push(next.value);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** `signal` do chamador cancela junto com o timeout próprio da chamada. */
export async function callGateway(method: string, params: JsonObject, signal?: AbortSignal, timeoutMs = TIMEOUT_MS): Promise<unknown> {
  const lifetime = sessionSignal.getStore();
  signal = lifetime && signal ? AbortSignal.any([lifetime, signal]) : lifetime ?? signal;
  let auth: Awaited<ReturnType<typeof gatewayAuth>>;
  try {
    signal?.throwIfAborted();
    auth = await gatewayAuth();
    signal?.throwIfAborted();
  } catch {
    throw new GatewayPreSendError("Megamind enrollment could not be verified or the request was cancelled before sending.");
  }
  let { endpoint, bearer, extraHeaders } = auth;
  const { context } = auth;
  // mm may have rotated its bearer since the last read: the scan takes the current one.
  try { scanOutbound(params, await currentSecretValues()); }
  catch (error) {
    if (error instanceof SecretDetected) throw new GatewayPreSendError(error.message);
    throw error;
  }
  authObservation.getStore()?.add(context);
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, timeoutMs);
  try {
    const send = () => fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "MCP-Protocol-Version": PROTOCOL,
        Authorization: `Bearer ${bearer}`,
        ...extraHeaders,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: controller.signal,
    });
    let response = await send();
    signal?.throwIfAborted();
    let local = await proxyError(response);
    // mm restarted with a new local bearer: the hub never saw the call, so one retry is safe.
    if (local?.status === 401) {
      const again = await gatewayAuth();
      if (again.context !== context) throw local;
      // The refresh may have read a bearer the first scan did not know: scan again before the retry.
      try { scanOutbound(params, await currentSecretValues()); }
      catch (error) {
        if (error instanceof SecretDetected) throw new GatewayPreSendError(error.message);
        throw error;
      }
      ({ endpoint, bearer, extraHeaders } = again);
      response = await send();
      signal?.throwIfAborted();
      local = await proxyError(response);
    }
    if (local) throw local;
    if (!response.ok) throw statusError(response.status);
    const rpc = await readBoundedJson(response, MAX_RESPONSE, signal);
    if (!object(rpc)) throw new Error("gateway returned invalid JSON");
    // Keep the numeric RPC code for compatibility checks, not the remote prose.
    if (object(rpc.error)) {
      const message = typeof rpc.error.message === "string" ? rpc.error.message : "gateway RPC error";
      const code = typeof rpc.error.code === "number" && Number.isFinite(rpc.error.code) ? rpc.error.code : undefined;
      debugRemoteError(message, bearer);
      throw new GatewayCallError(coreErrorMessage(code === -32602 ? "invalid_request" : undefined), code,
        code === -32602 ? "invalid params" : "");
    }
    const result = rpc.result ?? {};
    const failure = gatewayError(result);
    if (failure) {
      debugRemoteError(failure.message, bearer);
      gatewayStatus.lastErrorAt = Date.now();
      gatewayStatus.lastError = coreErrorMessage(failure.code);
    } else gatewayStatus.lastOkAt = Date.now();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    gatewayStatus.lastErrorAt = Date.now();
    const cause: unknown = error instanceof TypeError ? error.cause : undefined;
    const noConnection = object(cause) && ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"].includes(text(cause.code) ?? "");
    const local = error instanceof GatewayCallError ? error : noConnection
      ? new GatewayPreSendError(coreErrorMessage(undefined)) : new GatewayCallError(coreErrorMessage(undefined));
    gatewayStatus.lastError = local.message;
    throw local;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

/** Atalho de `tools/call`: só o nome e os argumentos mudam entre chamadas. */
export function toolCall(name: string, args: JsonObject, signal?: AbortSignal, options: { meta?: JsonObject; timeoutMs?: number } = {}): Promise<unknown> {
  return callGateway("tools/call", { name, arguments: args, ...(options.meta ? { _meta: options.meta } : {}) }, signal, options.timeoutMs);
}

/** Chamadas internas só avançam estado depois de aceitas pelo MCP. */
export async function checkedToolCall(name: string, args: JsonObject, signal?: AbortSignal): Promise<unknown> {
  const result = await toolCall(name, args, signal);
  const failure = gatewayError(result);
  if (failure) {
    const message = coreErrorMessage(failure.code, failure.detail);
    const hint = failure.code === "invalid_request" && /\bidle\b/iu.test(failure.message ?? "") ? "invalid_request idle" : message;
    throw new GatewayCallError(message, undefined, hint);
  }
  return result;
}

/** Erro de tool com o `detail` preservado: a v6 manda ali os candidatos de um endereço ambíguo. */
export type GatewayError = { code?: string; message?: string; detail?: unknown };

export function gatewayError(result: unknown): GatewayError | undefined {
  if (!object(result) || result.isError !== true) return undefined;
  const record = resultRecord(result);
  const error = record && object(record.error) ? record.error : undefined;
  if (!error) return {};
  return {
    ...optional(error, "code"),
    ...optional(error, "message"),
    ...(error.detail === undefined ? {} : { detail: error.detail }),
  };
}

// Resultado MCP: o record vem como JSON no primeiro content textual.
export function resultRecord(value: unknown): JsonObject | undefined {
  if (!object(value)) return undefined;
  if (!Array.isArray(value.content)) return value;
  for (const part of value.content) {
    const raw = object(part) ? text(part.text) : undefined;
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (object(parsed)) return parsed;
    } catch {
      // conteúdo não-JSON: ignora
    }
  }
  return undefined;
}

/** Lista de um resultado MCP: o contrato devolve sempre `{"items":[…]}`. */
export function resultList(value: unknown, field: string = FIELD.items): unknown[] {
  const items = resultRecord(value)?.[field];
  return Array.isArray(items) ? items : [];
}

function contentParts(value: unknown[]): ToolContent[] {
  return value.filter((part): part is ToolContent => object(part) && typeof part.type === "string");
}

export function toolResult(value: unknown): ToolOutput {
  if (object(value) && Array.isArray(value.content)) {
    const details = object(value.details) ? { ...value.details } : {};
    if (value.isError === true) details[ERROR_DETAIL] = true;
    return { content: contentParts(value.content), details };
  }
  const result = object(value) ? value : { value };
  return { content: [{ type: "text", text: JSON.stringify(result) }], details: {} };
}

/** Resultado de erro já pronto para o modelo (mantém o marcador interno). */
export function toolError(message: string): { content: Array<{ type: "text"; text: string }>; details: JsonObject } {
  return { content: [{ type: "text", text: message }], details: { [ERROR_DETAIL]: true } };
}

/** Evento do SSE do device: só `{kind, id}` — o conteúdo vem do `inbox`. */
export type GatewayEvent = { kind: string; id: string };
export type EventsHandle = { close: () => void };
export type EventsOptions = {
  /** Falhas desde a última conexão estável; 401/403 são sinalizados à parte. */
  onError?: (error: unknown, failures: number, authError: boolean) => void;
  /** Cota de conexões do dispositivo estourada (429): o stream desiste e sobra o polling. */
  onQuota?: () => void;
  /** Stream aberto: o Pi pode antecipar uma leitura de inbox. */
  onOpen?: () => void;
  /** Conexão sustentada por EVENTS_STABLE_MS: rearma os avisos de falha. */
  onStable?: () => void;
  /** Backoff da reconexão, em ms. */
  backoffMs?: readonly number[];
};

export const EVENTS_BACKOFF_MS = [1_000, 2_000, 5_000, 15_000, 30_000, 60_000] as const;
/** Frame de SSE maior que isto é lixo: o stream é reiniciado. */
const EVENTS_MAX_BUFFER = 64 * 1024;
/**
 * Conexão que durou menos que isto não conta como boa: proxy que aceita o 200 e
 * fecha em seguida geraria reconexão a cada 1 s, sem backoff.
 */
export const EVENTS_STABLE_MS = 10_000;

/** Um frame SSE (`data:` acumulado) vira evento quando traz `kind`. */
export function parseEventFrame(frame: string): GatewayEvent | undefined {
  const data: string[] = [];
  for (const line of frame.split(/\r?\n/u)) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    if (field !== "data") continue;
    const value = colon === -1 ? "" : line.slice(colon + 1);
    data.push(value.startsWith(" ") ? value.slice(1) : value);
  }
  if (data.length === 0) return undefined;
  let payload: unknown;
  try {
    payload = JSON.parse(data.join("\n"));
  } catch {
    return undefined;
  }
  if (!object(payload)) return undefined;
  const kind = text(payload.kind);
  // Eventos legados não têm mais efeito no cliente.
  if (!kind || kind === "decision" || kind === "approval_decision") return undefined;
  const id = text(payload.id) ?? (typeof payload.id === "number" ? String(payload.id) : "");
  return { kind, id };
}

/**
 * SSE do device com reconexão e backoff, em `fetch` streaming (sem dependência).
 * Só antecipa a leitura da inbox: o polling continua sendo o caminho garantido.
 */
export function openEvents(onEvent: (event: GatewayEvent) => void, options: EventsOptions = {}): EventsHandle {
  const backoff = options.backoffMs ?? EVENTS_BACKOFF_MS;
  let closed = false;
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let failures = 0;

  async function connect(): Promise<void> {
    // Controller criado antes de qualquer await: `close()` durante a leitura da
    // config/credencial precisa ter o que abortar, senão a conexão nasce órfã.
    const local = new AbortController();
    controller = local;
    let stableTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { endpoint, bearer, eventsEndpoint, extraHeaders } = await gatewayAuth();
      const url = assertSafeUrl(eventsEndpoint ?? eventsUrl(endpoint)).toString();
      if (closed) return;
      const response = await fetch(url, {
        method: "GET",
        redirect: "error",
        headers: { Accept: "text/event-stream", "Cache-Control": "no-store", Authorization: `Bearer ${bearer}`, ...extraHeaders },
        signal: local.signal,
      });
      // 429 = o dispositivo já tem conexões demais (contrato v6: 16). Nada a
      // avisar ao usuário: a leitura periódica continua entregando tudo.
      if (response.status === 429) {
        options.onQuota?.();
        schedule(60_000);
        return;
      }
      const viaMm = response.ok ? undefined : await proxyError(response);
      if (viaMm) {
        reportError(viaMm, false);
        return;
      }
      if (!response.ok) {
        const error = statusError(response.status);
        reportError(error, response.status === 401 || response.status === 403);
        return;
      }
      if (!response.body) throw new Error("events stream is empty");
      gatewayStatus.lastOkAt = Date.now();
      stableTimer = setTimeout(() => {
        if (closed) return;
        attempt = 0;
        failures = 0;
        options.onStable?.();
      }, EVENTS_STABLE_MS);
      stableTimer.unref?.();
      options.onOpen?.();
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      try {
        while (!closed) {
          const next = await reader.read();
          if (next.done) throw new Error("events stream closed");
          buffer += decoder.decode(next.value, { stream: true });
          if (buffer.length > EVENTS_MAX_BUFFER) throw new Error("events frame is too large");
          // Frames são separados por linha em branco (CRLF tolerado).
          for (;;) {
            const match = /\r?\n\r?\n/u.exec(buffer);
            if (!match) break;
            const frame = buffer.slice(0, match.index);
            buffer = buffer.slice(match.index + match[0].length);
            const event = parseEventFrame(frame);
            if (event) onEvent(event);
          }
        }
      } finally {
        // Erro no loop (frame grande demais) também precisa fechar o socket:
        // sem isto a conexão velha fica aberta e consome a cota do device.
        void reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    } finally {
      if (stableTimer !== undefined) clearTimeout(stableTimer);
      local.abort();
      if (controller === local) controller = undefined;
    }
  }

  function schedule(minDelay = 0): void {
    if (closed || timer !== undefined) return;
    const delay = Math.max(minDelay, backoff[Math.min(attempt, backoff.length - 1)]!);
    attempt += 1;
    timer = setTimeout(() => {
      timer = undefined;
      void loop();
    }, delay);
    timer.unref?.();
  }

  function reportError(error: unknown, authError = false): void {
    gatewayStatus.lastErrorAt = Date.now();
    gatewayStatus.lastError = error instanceof GatewayCallError ? error.message : coreErrorMessage(undefined);
    failures += 1;
    options.onError?.(error, failures, authError);
  }

  async function loop(): Promise<void> {
    if (closed) return;
    try {
      await connect();
      // Stream fechado pelo servidor (deploy, timeout do proxy): reconecta.
      if (!closed) schedule();
    } catch (error) {
      if (closed) return;
      reportError(error);
      schedule();
    }
  }

  void loop();
  return {
    close() {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      controller?.abort();
      controller = undefined;
    },
  };
}
