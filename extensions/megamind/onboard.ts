// megamind_onboard: the Agent side of native project onboarding (alignment §8,
// docs/project-onboarding.md in site-resend-api). mm scans this machine and
// matches clones to each company's GitHub catalog; the Agent only reads that
// plan and, after the user approves it here, asks mm to apply it. It never
// scans disks or asks for folders itself.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { object, text, toolError, type JsonObject } from "./gateway.ts";
import { safeInline } from "./messaging.ts";

export type OnboardDeps = {
  /** Origin of the current turn: only the user typing here may apply a plan. */
  origin?: () => { kind: string };
  /** The user approved in this turn (typed, or answered ask_user at this terminal). */
  userApproved?: () => boolean;
  /** Company of a pane pinned to one; undefined in a Personal pane. */
  company?: () => string | undefined;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
};

type Endpoint = { url: string; token: string };
type Plan = JsonObject & { plan_id: string; companies: JsonObject[] };

export class MmUnavailableError extends Error {}

/** api.json of the running mm: MEGAMIND_HOME or ~/.config/megamind, then mm/api.json. */
export async function mmEndpoint(env: NodeJS.ProcessEnv = process.env): Promise<Endpoint> {
  const home = env.MEGAMIND_HOME?.trim();
  const root = home && isAbsolute(home) ? home : join(homedir(), ".config", "megamind");
  let raw: unknown;
  try { raw = JSON.parse(await readFile(join(root, "mm", "api.json"), "utf8")); }
  catch { throw new MmUnavailableError("mm_unavailable: mm is not running on this machine. Next: open the Megamind app (or run mm), then retry."); }
  const url = object(raw) ? text(raw.url) : undefined, token = object(raw) ? text(raw.token) : undefined;
  // The local API only listens on loopback; anything else is not mm's.
  if (!url || !token || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(url)) throw new MmUnavailableError("mm_unavailable: mm's api.json is invalid. Next: restart the Megamind app.");
  return { url, token };
}

async function mmCall(deps: OnboardDeps, method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
  const { url, token } = await mmEndpoint(deps.env);
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(`${url}${path}`, { method, signal: signal ?? AbortSignal.timeout(120_000),
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new MmUnavailableError("mm_unavailable: mm did not answer. Next: open the Megamind app (or run mm), then retry.");
  }
  const payload: unknown = await response.json().catch(() => undefined);
  if (response.ok) return payload;
  const code = object(payload) ? text(payload.error) : undefined;
  if (response.status === 404 && !code) throw new MmUnavailableError("mm_outdated: this mm has no project onboarding yet. Next: update the Megamind app, then retry.");
  const message = object(payload) ? text(payload.message) : undefined;
  throw new MmUnavailableError(`${safeInline(code ?? `http_${response.status}`, 64)}${message ? `: ${safeInline(message, 300)}` : ""}${code === "plan_stale" ? ". Next: call megamind_onboard {action:\"plan\"} again and show the new plan." : ""}`);
}

const list = (value: unknown): JsonObject[] => Array.isArray(value) ? value.filter(object) : [];
const s = (value: unknown, max = 200) => safeInline(text(value) ?? "", max);

/** The plan as the user must see it before approving: every map, move, clone and conflict. */
export function describePlan(plan: Plan): string {
  const lines = [`Plan ${s(plan.plan_id, 80)}${plan.partial === true ? " (partial: the scan hit its limit; some clones may be missing)" : ""}`];
  for (const company of plan.companies) {
    lines.push("", `Company ${s(company.name, 80) || s(company.slug, 64)} (${s(company.slug, 64)})${text(company.base) ? ` · base ${s(company.base, 300)}` : ""}`);
    const matched = list(company.matched);
    if (matched.length) lines.push(`Map (${matched.length}):`, ...matched.map(row =>
      `  ${s(row.project_id, 64)} → ${s(row.folder, 300)}${row.by === "name" ? " [by name only: check it]" : row.by === "already_mapped" ? " [already mapped]" : ""}${list(row.alternatives).length || (Array.isArray(row.alternatives) && row.alternatives.length) ? ` (other clones: ${(row.alternatives as unknown[]).map(a => s(object(a) ? a.folder : a, 300)).join(", ")})` : ""}`));
    const layout = object(company.layout) ? company.layout : undefined;
    if (layout?.spread === true) {
      // A move mm cannot make (folder in use, another volume) is a warning, never a from → to to apply.
      const moves = list(layout.moves), movable = moves.filter(move => move.movable !== false), stuck = moves.filter(move => move.movable === false);
      lines.push(`Layout: spread across ${Array.isArray(layout.parents) ? layout.parents.length : 0} folders. keep maps in place; organize moves (only these):`,
        ...(movable.length ? movable.map(move => `  ${s(move.from, 300)} → ${s(move.to, 300)}`) : ["  (no moves)"]),
        ...stuck.map(move => `  warning: ${s(move.from, 300)} stays where it is (${s(move.reason, 64) || "not movable"})`));
    }
    const missing = list(company.missing);
    if (missing.length) lines.push(`Not cloned here (${missing.length}; clone is opt-in per project):`, ...missing.map(row => `  ${s(row.project_id, 64)} ← ${s(row.clone_url, 300)} → ${s(row.target, 300)}`));
    const conflicts = list(company.conflicts);
    if (conflicts.length) lines.push(`Conflicts (not proposed):`, ...conflicts.map(row => `  ${s(row.folder, 300)}: ${(Array.isArray(row.projects) ? row.projects : []).map(p => s(p, 80)).join(", ")}`));
    if (!matched.length && !missing.length && !conflicts.length) lines.push("Nothing to do.");
  }
  lines.push("", "Next: show this plan to the user and ask once with ask_user (apply / apply and organize / clone which / cancel). Only after a yes, call megamind_onboard {action:\"apply\", plan_id, accept, layout, clone}.");
  return lines.join("\n");
}

function parsePlan(value: unknown): Plan {
  if (!object(value) || !text(value.plan_id) || !Array.isArray(value.companies)) throw new MmUnavailableError("mm_invalid: mm returned a plan without plan_id or companies. Next: update the Megamind app.");
  return { ...value, plan_id: text(value.plan_id)!, companies: list(value.companies) };
}

/** What apply may name: exactly what the plan proposed, nothing the model invented. */
function checkApply(plan: Plan, accept: string[], layout: Record<string, string>, clone: string[]): string | undefined {
  const matched = new Set(plan.companies.flatMap(c => list(c.matched).map(row => text(row.project_id)).filter(Boolean)));
  const missing = new Set(plan.companies.flatMap(c => list(c.missing).map(row => text(row.project_id)).filter(Boolean)));
  const spread = new Map(plan.companies.map(c => [text(c.slug), object(c.layout) && c.layout.spread === true]));
  const strange = accept.find(id => !matched.has(id));
  if (strange) return `${strange} is not a match in plan ${plan.plan_id}`;
  const notMissing = clone.find(id => !missing.has(id));
  if (notMissing) return `${notMissing} is not a missing clone in plan ${plan.plan_id}`;
  for (const [slug, choice] of Object.entries(layout)) {
    if (!spread.has(slug)) return `${slug} is not a company in plan ${plan.plan_id}`;
    if (choice !== "keep" && choice !== "organize") return `layout for ${slug} must be keep or organize`;
    if (choice === "organize" && !spread.get(slug)) return `${slug} is not spread; organize has nothing to move`;
  }
  return undefined;
}

export function registerOnboardTool(pi: Pick<ExtensionAPI, "registerTool">, deps: OnboardDeps = {}): void {
  // Plans this session has shown; apply names one of them.
  const plans = new Map<string, Plan>();
  pi.registerTool({
    name: "megamind_onboard",
    label: "Megamind Onboard",
    description: "Map this machine's clones to the company projects. action plan (default): mm scans and returns one plan per company (maps, folder moves for organize, missing clones, conflicts); show it to the user. action apply: after the user approves it with one ask_user, apply that plan_id (accept: project ids to map, layout: {slug: keep|organize}, clone: project ids to clone). action undo: reverse the folder moves of an applied plan_id, only when the user asks. Never scan disks or ask for folders yourself.",
    parameters: Type.Object({
      action: Type.Optional(Type.Union([Type.Literal("plan"), Type.Literal("apply"), Type.Literal("undo")])),
      company: Type.Optional(Type.String({ description: "plan: one company slug; omit for every company" })),
      plan_id: Type.Optional(Type.String({ description: "apply: the plan_id the user approved" })),
      accept: Type.Optional(Type.Array(Type.String(), { description: "apply: project ids from matched to map" })),
      layout: Type.Optional(Type.Record(Type.String(), Type.Union([Type.Literal("keep"), Type.Literal("organize")]), { description: "apply: per company slug, keep or organize" })),
      clone: Type.Optional(Type.Array(Type.String(), { description: "apply: project ids from missing to clone" })),
    }),
    async execute(_id, params, signal) {
      const args: JsonObject = object(params) ? params : {};
      try {
        if ((args.action ?? "plan") === "plan") {
          const company = text(args.company)?.trim() || deps.company?.();
          if (company !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/u.test(company)) return toolError("invalid_request: company must be a company slug");
          const plan = parsePlan(await mmCall(deps, "GET", `/v1/onboard/plan${company ? `?company=${encodeURIComponent(company)}` : ""}`, undefined, signal));
          plans.set(plan.plan_id, plan);
          if (plans.size > 20) plans.delete(plans.keys().next().value!);
          return { content: [{ type: "text" as const, text: describePlan(plan) }], details: { plan } };
        }
        if (args.action !== "apply" && args.action !== "undo") return toolError("invalid_request: action is plan, apply or undo");
        // Moving and cloning folders on this machine is the user's decision, made here.
        if (deps.origin && deps.origin().kind !== "local_user") return toolError("forbidden: only a turn the user typed here may apply an onboarding plan. Next: ask the user to request it directly.");
        if (deps.userApproved && !deps.userApproved()) return toolError("approval_required: the user has not approved this plan in this turn. Next: show the plan and ask once with ask_user, then retry after a yes.");
        const planId = text(args.plan_id)?.trim() ?? "";
        if (args.action === "undo") {
          if (!planId) return toolError("invalid_request: undo needs the plan_id that was applied");
          const undone = await mmCall(deps, "POST", "/v1/onboard/undo", { plan_id: planId }, signal);
          const moved = object(undone) ? list(undone.moved) : [];
          return { content: [{ type: "text" as const, text: `Undid plan ${s(planId, 80)}: ${moved.length ? moved.map(move => `${s(move.from, 300)} → ${s(move.to, 300)}`).join("; ") : "no folder moves to reverse"}.` }], details: { result: object(undone) ? undone : {} } };
        }
        const plan = plans.get(planId);
        if (!plan) return toolError("not_found: this session has not shown that plan. Next: call megamind_onboard {action:\"plan\"}, show it, ask the user, then apply its plan_id.");
        const strings = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
        const accept = strings(args.accept), clone = strings(args.clone);
        const layout = object(args.layout) ? Object.fromEntries(Object.entries(args.layout).filter((e): e is [string, string] => typeof e[1] === "string")) : {};
        const refused = checkApply(plan, accept, layout, clone);
        if (refused) return toolError(`invalid_request: ${refused}. Next: apply only what the plan shows.`);
        const result = await mmCall(deps, "POST", "/v1/onboard/apply", { plan_id: planId, accept, layout, clone }, signal);
        plans.delete(planId);
        const r = object(result) ? result : {};
        const ids = (value: unknown) => (Array.isArray(value) ? value : []).map(id => s(id, 64)).join(", ");
        const failed = list(r.failed);
        const summary = [`Applied plan ${s(planId, 80)}.`,
          `Mapped: ${ids(r.applied) || "none"}`,
          `Moved: ${list(r.moved).map(move => `${s(move.from, 300)} → ${s(move.to, 300)}`).join("; ") || "none"}`,
          `Cloned: ${ids(r.cloned) || "none"}`,
          ...(failed.length ? [`Failed: ${failed.map(row => `${s(row.project_id, 64)} (${s(row.error, 200)})`).join("; ")}`] : []),
          ...(list(r.moved).length ? [`To reverse the moves: megamind_onboard {action:"undo", plan_id:"${s(planId, 80)}"} after the user asks.`] : [])];
        return { content: [{ type: "text" as const, text: summary.join("\n") }], details: { result: r } };
      } catch (error) {
        if (error instanceof MmUnavailableError) return toolError(error.message);
        throw error;
      }
    },
  });
}
