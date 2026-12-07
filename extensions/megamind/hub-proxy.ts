// mm's transparent hub proxy (§9 V1.1, docs/mm-context-mcp.md Amendment 7):
// when mm announces hub_proxy_v1, every hub call of this Pi (MCP JSON-RPC,
// events SSE, attachments, SSH provisioning) goes to {mm}/hub/{company}/… with
// mm's local bearer, and mm injects the company's device credential. The Agent
// then never reads a company token. Without the feature (or without mm) the
// Agent keeps talking to the hub directly, exactly as before.
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { observeSecret } from "./egress.ts";

export type MmApi = { url: string; token: string };

// api.json parsed once per file version: every mm RPC and hub call asks for it,
// so a hit costs one stat. The key is the file's identity (inode, size, mtime and
// ctime in ns): mm rewriting it (restart, new port or bearer) misses at once, and
// forgetMmApi drops it on an auth failure or a refused connection, so the next
// call reads the file again. Each version is a new MmApi object, and the /v1/status
// answer below hangs on that object: a new version (or a forget) has no status yet.
// Concurrent cold callers share one read of a version, hence one MmApi and one status.
let apiCache: { file: string; key: string; value: MmApi } | undefined;
let apiReading: { file: string; key: string; pending: Promise<MmApi | undefined> } | undefined;
export function forgetMmApi(): void { apiCache = undefined; apiReading = undefined; }

/** api.json of the running mm (MEGAMIND_HOME or ~/.config/megamind); loopback only. */
export async function readMmApi(env: NodeJS.ProcessEnv = process.env): Promise<MmApi | undefined> {
  const home = env.MEGAMIND_HOME?.trim();
  const root = home && isAbsolute(home) ? home : join(homedir(), ".config", "megamind");
  const file = join(root, "mm", "api.json");
  let version: string;
  try { const info = await stat(file, { bigint: true }); version = `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`; }
  catch { return undefined; }
  if (apiCache?.file === file && apiCache.key === version) return apiCache.value;
  if (apiReading?.file !== file || apiReading.key !== version) {
    const reading: { file: string; key: string; pending: Promise<MmApi | undefined> } = { file, key: version, pending: parseMmApi(file).then(value => {
      // The cache entry and the observed bearer are published together, by the
      // read of the current version only: a superseded read never restores an old bearer.
      if (value && apiReading === reading) { apiCache = { file, key: version, value }; observeSecret(`mm:${file}`, value.token); }
      return value;
    }).finally(() => { if (apiReading === reading) apiReading = undefined; }) };
    apiReading = reading;
  }
  return apiReading.pending;
}

async function parseMmApi(file: string): Promise<MmApi | undefined> {
  let raw: unknown;
  try { raw = JSON.parse(await readFile(file, "utf8")); }
  catch { return undefined; }
  if (!raw || typeof raw !== "object") return undefined;
  const { url, token } = raw as Record<string, unknown>;
  // The local API only listens on loopback; anything else is not mm's.
  if (typeof url !== "string" || typeof token !== "string" || !token || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(url)) return undefined;
  return { url, token };
}

const TTL_MS = 30_000;
/** A status that timed out or failed on mm's side is asked again after this (a hung mm costs 3 s per ask). */
const FAILED_TTL_MS = 5_000;
// One /v1/status answer per api.json version (the MmApi object readMmApi returns),
// shared by the hub proxy decision and mmFeatures, so both always see the same mm:
// an answer for TTL_MS, a timeout or mm-side failure for FAILED_TTL_MS, one request
// in flight. A rejected bearer (401/403) or a refused connection means this api.json
// is stale (mm restarted): nothing is kept and the next call reads the file again.
type Status = { at: number; features?: string[]; pending?: Promise<string[] | undefined> };
const statuses = new WeakMap<MmApi, Status>();
type Asked = { features?: string[]; stale?: true };

async function askStatus(api: MmApi, request: typeof fetch): Promise<Asked> {
  let response: Response;
  try {
    response = await request(`${api.url}/v1/status`, { headers: { authorization: `Bearer ${api.token}` }, redirect: "error", signal: AbortSignal.timeout(3000) });
  } catch (error) {
    // Timed out: mm may be busy. Anything else (refused, reset): this api.json's mm is gone.
    return (error as { name?: unknown } | null)?.name === "TimeoutError" ? {} : { stale: true };
  }
  try {
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return response.status === 401 || response.status === 403 ? { stale: true } : {};
    }
    const body: unknown = await response.json();
    const listed = body && typeof body === "object" && Array.isArray((body as Record<string, unknown>).features) ? (body as Record<string, unknown[]>).features : [];
    return { features: listed.filter((value): value is string => typeof value === "string") };
  } catch { return {}; }
}

/** The features mm announces in /v1/status for this api.json version; undefined when mm did not answer. */
export async function mmStatusFeatures(api: MmApi, request: typeof fetch = fetch, signal?: AbortSignal): Promise<string[] | undefined> {
  const known = statuses.get(api);
  if (known && !known.pending && Date.now() - known.at < (known.features ? TTL_MS : FAILED_TTL_MS)) return known.features;
  let pending = known?.pending;
  if (!pending) {
    // Its own timeout only: one caller's abort must not fail the others sharing it.
    const asking = askStatus(api, request).then(({ features, stale }) => {
      if (stale) {
        statuses.delete(api);
        if (apiCache?.value === api) forgetMmApi();
      } else statuses.set(api, { at: Date.now(), ...(features ? { features } : {}) });
      return features;
    });
    statuses.set(api, { ...(known ?? { at: 0 }), pending: asking });
    pending = asking;
  }
  if (!signal) return pending;
  signal.throwIfAborted();
  const asked = pending;
  return new Promise<string[] | undefined>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    void asked.then(resolve).finally(() => signal.removeEventListener("abort", abort));
  });
}

let trusted: string | undefined;

/** The proxy when mm announces hub_proxy_v1 (the shared status, re-checked every 30 s). MEGAMIND_HUB_PROXY=0 turns it off. */
export async function hubProxy(env: NodeJS.ProcessEnv = process.env, request: typeof fetch = fetch): Promise<MmApi | undefined> {
  if (env.MEGAMIND_HUB_PROXY === "0") return undefined;
  const api = await readMmApi(env);
  if (!api || !(await mmStatusFeatures(api, request))?.includes("hub_proxy_v1")) return undefined;
  trusted = api.url;
  return api;
}

/** The proxy's MCP endpoint for one company; its siblings are events, send, chat, attachments and devices. */
export function hubProxyEndpoint(api: MmApi, company: string): string {
  return `${api.url}/hub/${encodeURIComponent(company)}/mcp`;
}

/** A URL under the proxy of the mm this process verified: plain http is fine there (loopback). */
export function isHubProxyUrl(url: URL): boolean {
  return trusted !== undefined && url.protocol === "http:" && url.origin === trusted && url.pathname.startsWith("/hub/");
}

/** After an mm-made error, and in tests: the next call re-reads api.json and /v1/status. */
export function resetHubProxy(): void { trusted = undefined; forgetMmApi(); }
