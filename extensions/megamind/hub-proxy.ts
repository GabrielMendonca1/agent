// mm's transparent hub proxy (§9 V1.1, docs/mm-context-mcp.md Amendment 7):
// when mm announces hub_proxy_v1, every hub call of this Pi (MCP JSON-RPC,
// events SSE, attachments, SSH provisioning) goes to {mm}/hub/{company}/… with
// mm's local bearer, and mm injects the company's device credential. The Agent
// then never reads a company token. Without the feature (or without mm) the
// Agent keeps talking to the hub directly, exactly as before.
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export type MmApi = { url: string; token: string };

// api.json parsed once per file version: every mm RPC and hub call asks for it,
// so a hit costs one stat. The key is the file's identity (inode, size, mtime and
// ctime in ns): mm rewriting it (restart, new port or bearer) misses at once, and
// forgetMmApi drops it (and the shared status) on an auth failure or a refused
// connection, so the next call reads the file again.
let apiCache: { file: string; key: string; value: MmApi } | undefined;
let generation = 0;
export function forgetMmApi(): void { apiCache = undefined; status = undefined; statusFlight = undefined; generation++; }

/** api.json of the running mm (MEGAMIND_HOME or ~/.config/megamind); loopback only. */
export async function readMmApi(env: NodeJS.ProcessEnv = process.env): Promise<MmApi | undefined> {
  const home = env.MEGAMIND_HOME?.trim();
  const root = home && isAbsolute(home) ? home : join(homedir(), ".config", "megamind");
  const file = join(root, "mm", "api.json");
  let version: string;
  try { const info = await stat(file, { bigint: true }); version = `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`; }
  catch { return undefined; }
  if (apiCache?.file === file && apiCache.key === version) return apiCache.value;
  let raw: unknown;
  try { raw = JSON.parse(await readFile(file, "utf8")); }
  catch { return undefined; }
  if (!raw || typeof raw !== "object") return undefined;
  const { url, token } = raw as Record<string, unknown>;
  // The local API only listens on loopback; anything else is not mm's.
  if (typeof url !== "string" || typeof token !== "string" || !token || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(url)) return undefined;
  apiCache = { file, key: version, value: { url, token } };
  return { url, token };
}

const TTL_MS = 30_000;
// One /v1/status per mm instance and TTL, shared by the hub proxy check and
// mmFeatures. Keyed by mm's url and bearer (a new api.json is a new key); only
// an answer is cached, and only when no forgetMmApi happened while it was asked.
// A failure is asked again by the next caller.
let status: { key: string; at: number; features: string[] } | undefined;
let statusFlight: { key: string; pending: Promise<string[]> } | undefined;

/** The features mm announces in /v1/status (cached for 30 s); throws when mm does not answer. */
export async function mmStatusFeatures(api: MmApi, request: typeof fetch = fetch, signal?: AbortSignal): Promise<string[]> {
  const key = `${api.url}\n${api.token}`;
  if (status?.key === key && Date.now() - status.at < TTL_MS) return status.features;
  if (statusFlight?.key !== key) {
    const asked = generation;
    // Its own timeout only: one caller's abort must not fail the others sharing it.
    const pending = (async () => {
      const response = await request(`${api.url}/v1/status`, { headers: { authorization: `Bearer ${api.token}` }, redirect: "error", signal: AbortSignal.timeout(3000) });
      if (!response.ok) { await response.body?.cancel().catch(() => undefined); throw new Error(`mm status http_${response.status}`); }
      const body: unknown = await response.json();
      const listed = body && typeof body === "object" && Array.isArray((body as Record<string, unknown>).features) ? (body as Record<string, unknown[]>).features : [];
      const features = listed.filter((value): value is string => typeof value === "string");
      if (asked === generation) status = { key, at: Date.now(), features };
      return features;
    })();
    const flight = { key, pending };
    statusFlight = flight;
    void pending.finally(() => { if (statusFlight === flight) statusFlight = undefined; }).catch(() => undefined);
  }
  const pending = statusFlight.pending;
  if (!signal) return pending;
  signal.throwIfAborted();
  return new Promise<string[]>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

let cache: { at: number; key: string; value?: MmApi } | undefined;
let trusted: string | undefined;

/** The proxy when mm announces hub_proxy_v1; re-checked at most every 30 s. MEGAMIND_HUB_PROXY=0 turns it off. */
export async function hubProxy(env: NodeJS.ProcessEnv = process.env, request: typeof fetch = fetch): Promise<MmApi | undefined> {
  if (env.MEGAMIND_HUB_PROXY === "0") return undefined;
  const api = await readMmApi(env);
  const key = api ? `${api.url}\n${api.token}` : "";
  if (cache && cache.key === key && Date.now() - cache.at < TTL_MS) return cache.value;
  let value: MmApi | undefined;
  if (api) {
    try { if ((await mmStatusFeatures(api, request)).includes("hub_proxy_v1")) value = api; }
    catch { /* mm down: direct */ }
  }
  cache = { at: Date.now(), key, value };
  if (value) trusted = value.url;
  return value;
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
export function resetHubProxy(): void { cache = undefined; trusted = undefined; forgetMmApi(); }
