// mm's transparent hub proxy (§9 V1.1, docs/mm-context-mcp.md Amendment 7):
// when mm announces hub_proxy_v1, every hub call of this Pi (MCP JSON-RPC,
// events SSE, attachments, SSH provisioning) goes to {mm}/hub/{company}/… with
// mm's local bearer, and mm injects the company's device credential. The Agent
// then never reads a company token. Without the feature (or without mm) the
// Agent keeps talking to the hub directly, exactly as before.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { observeSecret } from "./egress.ts";

export type MmApi = { url: string; token: string };

/** api.json of the running mm (MEGAMIND_HOME or ~/.config/megamind); loopback only. */
export async function readMmApi(env: NodeJS.ProcessEnv = process.env): Promise<MmApi | undefined> {
  const home = env.MEGAMIND_HOME?.trim();
  const root = home && isAbsolute(home) ? home : join(homedir(), ".config", "megamind");
  let raw: unknown;
  try { raw = JSON.parse(await readFile(join(root, "mm", "api.json"), "utf8")); }
  catch { return undefined; }
  if (!raw || typeof raw !== "object") return undefined;
  const { url, token } = raw as Record<string, unknown>;
  // The local API only listens on loopback; anything else is not mm's.
  if (typeof url !== "string" || typeof token !== "string" || !token || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(url)) return undefined;
  // Every mm call reads its bearer here: from now on no outbound text may carry it.
  observeSecret(`mm:${root}`, token);
  return { url, token };
}

const TTL_MS = 30_000;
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
    try {
      const response = await request(`${api.url}/v1/status`, { headers: { authorization: `Bearer ${api.token}` }, redirect: "error", signal: AbortSignal.timeout(3000) });
      const status: unknown = response.ok ? await response.json() : undefined;
      const features = status && typeof status === "object" && Array.isArray((status as Record<string, unknown>).features) ? (status as Record<string, unknown[]>).features : [];
      if (features.includes("hub_proxy_v1")) value = api;
    } catch { /* mm down: direct */ }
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

/** Tests only. */
export function resetHubProxy(): void { cache = undefined; trusted = undefined; }
