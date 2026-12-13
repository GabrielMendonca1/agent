import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { addUsage, meterLine } from "./lib/meter-line.mjs";

// The meter: after each turn one line of facts lands in a tool result and stays there,
// so the history is append-only. The budget is the host's limit on spending.
export default function (pi: ExtensionAPI) {
	const total = { input: 0, cached: 0, output: 0, cost: 0 };
	let turn = 0;
	let startedAt = Date.now();
	let pending = false;
	let refused = 0;
	let budget = Number(process.env.AGENT_BUDGET_USD) > 0 ? Number(process.env.AGENT_BUDGET_USD) : undefined;

	pi.registerFlag("budget", { description: "Spending limit for this run, in USD", type: "string" });

	pi.on("session_start", (_event, ctx) => {
		const flag = Number(pi.getFlag("budget"));
		if (flag > 0) budget = flag;
		try {
			const finished = new Set<string>();
			for (const entry of ctx.sessionManager.getBranch() as any[]) {
				// A detached script may finish *after* Pi saved its toolResult. Earlier
				// child runs are already included there. Nested IDs are <parent>/<n>.
				if (entry.type === "custom" && entry.customType === "agent-run") {
					const parent = entry.data?.toolCallId?.replace(/\/\d+$/, "");
					if (finished.has(parent)) addUsage(total, entry.data.usage);
				}
				if (entry.type !== "message") continue;
				if (entry.message?.role === "toolResult" && entry.message.toolName === "codemode") finished.add(entry.message.toolCallId);
				if (entry.message?.role === "assistant") turn++;
				if (["assistant", "toolResult"].includes(entry.message?.role)) addUsage(total, entry.message.usage);
			}
		} catch { /* a new session has no history to count */ }
	});

	pi.events.on("agent:child-env", (env: any) => {
		if (budget !== undefined) env.AGENT_BUDGET_USD = String(Math.max(Number.EPSILON, budget - total.cost));
	});

	pi.on("before_agent_start", () => { startedAt = Date.now(); });

	pi.on("message_end", (event: any) => {
		if (event.message?.role !== "assistant") return;
		addUsage(total, event.message.usage);
		turn++;
		pending = true;
	});

	pi.on("tool_call", async (_event, ctx: any) => {
		if (budget === undefined || total.cost < budget) return;
		if (ctx.hasUI && await ctx.ui.confirm("Budget reached", `$${total.cost.toFixed(2)} spent of $${budget.toFixed(2)}. Add another $${budget.toFixed(2)}?`)) {
			budget *= 2;
			refused = 0;
			return;
		}
		// The first refusal lets the model tell the user where things stand; after that the run ends.
		return { block: true, terminate: refused++ > 0, reason: `The budget of $${budget.toFixed(2)} for this run is spent. Only the user can raise it.` };
	});

	pi.on("tool_result", (event: any, ctx) => {
		// Pi folds nested usage into the outer result on persistence, after this hook.
		addUsage(total, event.usage);
		if (!pending || event.parentToolCallId) return;
		pending = false;
		const line = meterLine({ turn, context: ctx.getContextUsage()?.tokens, ...total, minutes: (Date.now() - startedAt) / 60_000, budget });
		return { content: [...event.content, { type: "text", text: line }], structuredContent: event.structuredContent };
	});

	pi.registerCommand("budget", {
		description: "Show or set the spending limit for this session, in USD",
		handler: async (args: string, ctx) => {
			const value = Number(args);
			if (args.trim() && !(value > 0)) { ctx.ui.notify("Usage: /budget <usd>", "warning"); return; }
			if (value > 0) { budget = value; refused = 0; }
			ctx.ui.notify(budget === undefined ? `No budget. $${total.cost.toFixed(2)} spent.` : `$${total.cost.toFixed(2)} spent of $${budget.toFixed(2)}.`, "info");
		},
	});
}
