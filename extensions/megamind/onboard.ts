// megamind_onboard: the Agent side of native project onboarding (alignment §8,
// docs/project-onboarding.md in site-resend-api). mm scans this machine and
// matches clones to each company's GitHub catalog; the Agent only reads that
// plan and, after the user approves it here, asks mm to apply it. It never
// scans disks or asks for folders itself.
import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { object, text, toolError, type JsonObject } from "./gateway.ts";
import { safeInline } from "./messaging.ts";
import { mmCall as mmLocalCall, MmUnavailableError } from "./mm-local.ts";

export { mmEndpoint, MmUnavailableError } from "./mm-local.ts";

export type OnboardDeps = {
  /** Origin of the current turn: only the user typing here may apply a plan. */
  origin?: () => { kind: string };
  /**
   * The user decided this action in this turn, after the plan on screen was shown
   * (typed, or answered ask_user at this terminal). A yes to apply never approves
   * undo, nor the reverse. `organize`: the call moves folders, so the yes must
   * have chosen organize itself.
   */
  userApproved?: (request: { action: "apply" | "undo"; organize: boolean }) => boolean;
  /** A new plan was shown (earlier words are not about it), or one is applied or undone (its yes is used up). */
  planChanged?: () => void;
  /** Company of a pane pinned to one; undefined in a Personal pane. */
  company?: () => string | undefined;
  /** The current session's generation: a plan shown in another session was not shown in this one. */
  session?: () => number;
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
};

type Plan = JsonObject & { plan_id: string; companies: JsonObject[] };

async function mmCall(deps: OnboardDeps, method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
  try { return await mmLocalCall(deps, method, path, body, signal); }
  catch (error) {
    if (error instanceof MmUnavailableError && /^plan_stale\b/u.test(error.message)) throw new MmUnavailableError(`${error.message}. Next: call megamind_onboard {action:"plan"} again and show the new plan.`);
    if (error instanceof MmUnavailableError && /^mm_outdated:/u.test(error.message)) throw new MmUnavailableError("mm_outdated: this mm has no project onboarding yet. Next: update the Megamind app, then retry.");
    throw error;
  }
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
  // Plans this session has shown; apply names the one shown last, the one the user answered.
  const plans = new Map<string, Plan>();
  let latest: string | undefined, shownIn: number | undefined;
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
      const session = deps.session?.();
      if (session !== shownIn) { plans.clear(); latest = undefined; shownIn = session; }
      try {
        if ((args.action ?? "plan") === "plan") {
          // A pane bound to a company plans only that company; a Personal pane (none bound) may plan any enrolled one.
          const bound = deps.company?.(), requested = text(args.company)?.trim();
          if (bound && requested && requested !== bound) return toolError(`forbidden: this pane works for ${safeInline(bound, 64)}; it does not plan ${safeInline(requested, 64)}. Next: plan from a pane of that company or a Personal pane.`);
          const company = requested || bound;
          if (company !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/u.test(company)) return toolError("invalid_request: company must be a company slug");
          const plan = parsePlan(await mmCall(deps, "GET", `/v1/onboard/plan${company ? `?company=${encodeURIComponent(company)}` : ""}`, undefined, signal));
          plans.set(plan.plan_id, plan);
          latest = plan.plan_id;
          deps.planChanged?.();
          if (plans.size > 20) plans.delete(plans.keys().next().value!);
          return { content: [{ type: "text" as const, text: describePlan(plan) }], details: { plan } };
        }
        if (args.action !== "apply" && args.action !== "undo") return toolError("invalid_request: action is plan, apply or undo");
        // Moving and cloning folders on this machine is the user's decision, made here.
        if (deps.origin && deps.origin().kind !== "local_user") return toolError("forbidden: only a turn the user typed here may apply an onboarding plan. Next: ask the user to request it directly.");
        const layout = object(args.layout) ? Object.fromEntries(Object.entries(args.layout).filter((e): e is [string, string] => typeof e[1] === "string")) : {};
        const organize = args.action === "apply" && Object.values(layout).includes("organize");
        const planId = text(args.plan_id)?.trim() ?? "";
        if (args.action === "undo") {
          if (!planId) return toolError("invalid_request: undo needs the plan_id that was applied");
          if (deps.userApproved && !deps.userApproved({ action: "undo", organize: false })) return toolError("approval_required: the user has not asked to undo in this turn (a yes to apply is not one). Next: undo only after the user asks for it.");
          deps.planChanged?.();
          const undone = await mmCall(deps, "POST", "/v1/onboard/undo", { plan_id: planId }, signal);
          const moved = object(undone) ? list(undone.moved) : [];
          return { content: [{ type: "text" as const, text: `Undid plan ${s(planId, 80)}: ${moved.length ? moved.map(move => `${s(move.from, 300)} → ${s(move.to, 300)}`).join("; ") : "no folder moves to reverse"}.` }], details: { result: object(undone) ? undone : {} } };
        }
        if (deps.userApproved && !deps.userApproved({ action: "apply", organize })) return toolError(organize
          ? "approval_required: the user has not chosen organize (moving folders) for this plan in this turn. Next: ask once with ask_user; after keep or apply, pass layout keep."
          : "approval_required: the user has not approved this plan in this turn. Next: show the plan and ask once with ask_user, then retry after a yes.");
        const plan = plans.get(planId);
        if (!plan) return toolError("not_found: this session has not shown that plan. Next: call megamind_onboard {action:\"plan\"}, show it, ask the user, then apply its plan_id.");
        // The user's yes answered the plan shown last; an earlier plan is not what they saw.
        if (planId !== latest) return toolError(`approval_required: plan ${s(planId, 80)} is not the plan shown last (${s(latest, 80)}); the user's answer is about that one. Next: apply the plan shown last, or show this one again and ask once with ask_user.`);
        const strings = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
        const accept = strings(args.accept), clone = strings(args.clone);
        const refused = checkApply(plan, accept, layout, clone);
        if (refused) return toolError(`invalid_request: ${refused}. Next: apply only what the plan shows.`);
        // The yes is used up here, whatever mm answers: one apply per approval.
        deps.planChanged?.();
        const result = await mmCall(deps, "POST", "/v1/onboard/apply", { plan_id: planId, accept, layout, clone }, signal);
        plans.delete(planId);
        if (latest === planId) latest = undefined;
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
