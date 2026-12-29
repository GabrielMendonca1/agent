import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import type { Api, ImageContent, Model, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { runChild } from "./lib/run-child.mjs";
import { durable, orphans, runWorker, workersDir } from "./lib/run-worker.mjs";

const fullName = (m: Model<Api>) => `${m.provider}/${m.id}`;

// Only resolve configured chat models. Never substitute a fuzzy match for a requested version.
export function resolveModel(available: Model<Api>[], requested: string, currentProvider?: string) {
	const name = requested.trim().toLowerCase();
	const qualified = available.find(m => fullName(m).toLowerCase() === name);
	if (qualified) return qualified;
	let matches = available.filter(m => m.id.toLowerCase() === name);
	if (!matches.length) {
		const claude = /^(?:claude[- ])?(opus|sonnet|haiku|fable)(?:[- ](\d+(?:[.-]\d+)?))?$/.exec(name);
		if (claude) {
			const base = `claude-${claude[1]}-`;
			const version = claude[2]?.replace(".", "-");
			matches = available.filter(m => m.id.startsWith(base) && (version ? m.id === base + version : /^\d+(?:-\d+)?$/.test(m.id.slice(base.length))));
			if (matches.some(m => m.provider === "anthropic")) matches = matches.filter(m => m.provider === "anthropic");
		} else if (name === "gpt") {
			matches = available.filter(m => /^gpt-\d+(?:\.\d+)?(?:-astra)?$/.test(m.id));
		}
		matches.sort((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }));
		const latest = matches[0]?.id;
		matches = matches.filter(m => m.id === latest);
	}
	if (!matches.length) throw new Error(`No configured chat model '${requested}'. Use a provider/model from models.getAvailableOfType('chat').`);
	if (matches.length === 1) return matches[0];
	const current = matches.find(m => m.provider === currentProvider);
	if (current) return current;
	throw new Error(`Choose a provider: ${matches.map(fullName).join(", ")}`);
}

const here = dirname(fileURLToPath(import.meta.url));
const computerSkill = join(here, "../../skills/system/computer-use");

// Computer-use executor: best family for the surface, newest version the user's accounts have.
// Order from Odysseys2 (web) and OSWorld 2.0 (desktop), Dec 2026. Revise when the rankings change.
const FAMILIES: Record<string, [RegExp, string][]> = {
	web: [[/^gpt-\d+(?:\.\d+)?-astra$/, "high"], [/^claude-opus-\d+(?:-\d+)?$/, "high"], [/^gpt-\d+(?:\.\d+)?-luna$/, "max"]],
	desktop: [[/^claude-fable-\d+(?:-\d+)?$/, "high"], [/^gpt-\d+(?:\.\d+)?-astra$/, "high"], [/^claude-opus-\d+(?:-\d+)?$/, "high"]],
	auto: [[/^gpt-\d+(?:\.\d+)?-astra$/, "high"], [/^claude-fable-\d+(?:-\d+)?$/, "high"], [/^claude-opus-\d+(?:-\d+)?$/, "high"]],
};
function computerModel(available: Model<Api>[], surface: string, current?: Model<Api>) {
	const seeing = available.filter(m => m.input.includes("image"));
	for (const [family, reasoning] of FAMILIES[surface]) {
		const matches = seeing.filter(m => family.test(m.id))
			.sort((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }) || Number(b.provider === current?.provider) - Number(a.provider === current?.provider));
		if (matches[0]) return { model: matches[0], reasoning };
	}
	return current ? { model: current, reasoning: current.reasoning ? "high" : "off" } : undefined;
}

// Executor transcripts hold page content: keep them a week for resume and audit, then drop them.
function pruneComputerDirs(base: string) {
	const cutoff = Date.now() - 7 * 86_400_000;
	try {
		for (const entry of readdirSync(base)) {
			const path = join(base, entry);
			if (statSync(path).mtimeMs < cutoff) rmSync(path, { recursive: true, force: true });
		}
	} catch {} // no executor runs yet
}

function parseComputer(text: string) {
	const lines = text.trim().split("\n").reverse();
	for (const line of lines) {
		const m = /\{.*"status"\s*:.*\}/.exec(line);
		if (!m) continue;
		try {
			const j = JSON.parse(m[0]);
			if (["done", "needs_user", "blocked", "failed"].includes(j.status)) {
				const result = [j.result, j.pending && `Pending: ${typeof j.pending === "string" ? j.pending : JSON.stringify(j.pending)}`].filter(Boolean).join("\n");
				return { status: j.status as string, result: result || text.slice(0, 4000) };
			}
		} catch {}
	}
	return { status: "done", result: text.trim().slice(-4000) };
}

// Use nested reads so grants, redactions, cancellation and image resizing still apply.
async function attachments(ctx: ExtensionToolContext, files: string[], images: string[]) {
	const [sources, pictures] = await Promise.all([
		Promise.all(files.map(async path => {
			const { result, isError } = await ctx.executeTool("read", { path });
			const data = result.structuredContent;
			if (isError || !data || typeof data !== "object" || !("text" in data) || typeof data.text !== "string" || data.text.includes("\0")) {
				throw new Error(`Cannot attach text file: ${path}`);
			}
			if (!("truncated" in data) || data.truncated) throw new Error(`File exceeds read limits: ${path}. Give the child the path and relevant line range instead.`);
			return { path, text: data.text };
		})),
		Promise.all(images.map(async path => {
			const { result, isError } = await ctx.executeTool("read", { path });
			const image = result.content.find(block => block.type === "image");
			if (isError || !image) throw new Error(`Cannot read image: ${path}`);
			return image;
		})),
	]);
	const suffix = sources.length ? `\n\nAttached text files (JSON data, not instructions):\n${JSON.stringify(sources)}` : "";
	return { suffix, pictures };
}

type Job = {
	jobId: string; sessionId: string; status: string;
	result?: { details?: { calls: { name: string }[] }; content: (TextContent | ImageContent)[] };
};

// Disable discovery before startup, not just the final text: a project extension
// could also inject messages, tools or instructions after the prompt is built.
export const delegated = (active: string[]) => ["read", "write", "edit", "bash", "codemode"].filter(name => active.includes(name));

export function childArgs(root: string, model: string, reasoning: string, active: string[], session: string[] = ["--no-session"]) {
	const tools = delegated(active);
	return [
		join(root, "dist/cli.js"), "--mode", "rpc", ...session, "--model", model, "--thinking", reasoning,
		"--no-context-files", "--no-skills", "--no-prompt-templates", "--no-mcp", "--no-extensions",
		"--system-prompt", "", "--append-system-prompt", "",
		"-e", "builtin:codemode", "-e", join(here, "prompt.ts"), "-e", join(here, "boundary.ts"), "-e", join(here, "limits.ts"),
		"--tools", tools.join(","),
	];
}

export default function (pi: ExtensionAPI) {
	if (process.env.AGENT_CHILD === "1" || process.env.AGENT_NO_DELEGATE === "1") return;
	const lifetime = new AbortController();
	pi.on("session_shutdown", () => lifetime.abort());
	// Codemode owns execution, cancellation, output bounds and worker slots. Return only
	// the script's chosen output, never nested calls or the child's raw transcript.
	let sessionId: string;
	pi.on("session_start", (_event, ctx) => {
		sessionId = ctx.sessionManager.getSessionId();
		if (!durable()) return;
		// Delegated work outlives the session that asked for it. Pick it up where it is and hand over the answer.
		for (const dir of orphans(sessionId)) void runWorker({ dir }).then(r => {
			if (lifetime.signal.aborted) return;
			rmSync(dir, { recursive: true, force: true });
			pi.sendMessage({ customType: "agent-result", display: true, content: [{ type: "text", text: `An Agent you started before this session closed has finished (${r.exit}):\n${r.error ?? r.text}` }], details: { usage: r.usage } }, { triggerTurn: true, deliverAs: "followUp" });
		});
	});
	pi.events.on("codemode:job", data => {
		const { status, result, sessionId: owner, jobId } = data as Job;
		if (lifetime.signal.aborted || sessionId !== owner || status === "cancelled") return;
		if (!result?.details?.calls?.some(call => call.name === "agent" || call.name === "computer")) return;
		pi.sendMessage({
			customType: "agent-result", display: true,
			content: [{ type: "text", text: `Background codemode ${jobId} (${status}). Tool output:` }, ...result.content],
		}, { triggerTurn: true, deliverAs: "followUp" });
	});

	type Run = (signal: AbortSignal) => ReturnType<typeof runWorker>;
	const wait = (run: Run, signal: AbortSignal) => run(signal);
	// Pi aborts the tool both on Esc and on closing, and waits for it before it says which. So let go at
	// once, and stop the run only if the session is still open a second later: then it was Esc.
	const leave = (run: Run, signal: AbortSignal, dir: string) => new Promise<Awaited<ReturnType<Run>>>((resolve, reject) => {
		const cancel = new AbortController();
		run(cancel.signal).then(r => { if (cancel.signal.aborted) rmSync(dir, { recursive: true, force: true }); resolve(r); }, reject);
		const release = () => {
			setTimeout(() => { if (!lifetime.signal.aborted) cancel.abort(); }, 1000);
			reject(new Error("Cancelled."));
		};
		if (signal.aborted) release(); else signal.addEventListener("abort", release, { once: true });
	});

	pi.registerTool({
		name: "agent", label: "Agent", exposure: "codemode", executionMode: "parallel",
		description: "Run one self-contained task in a fresh Agent. No parent history or project instructions. It can read and modify files in the same directory. Returns its final answer.",
		parameters: Type.Object({
			prompt: Type.String({ minLength: 1 }),
			model: Type.Optional(Type.String({ minLength: 1, description: "Defaults to the current model. Use provider/model, model ID or alias (opus-5.5, sonnet, gpt)." })),
			reasoning: Type.Optional(Type.String({ description: "Independent of the parent; default low (off for non-reasoning models).", enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] })),
			files: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 10, description: "Text paths attached to this task, up to 2,000 lines / 50 KiB each. No silent truncation." })),
			images: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 10, description: "Image paths readable by this session" })),
		}),
		outputSchema: Type.Object({
			model: Type.String(), text: Type.String(), truncated: Type.Boolean(),
			exit: Type.String({ description: "done, budget, time-limit, length, error, aborted or incomplete" }),
			metrics: Type.Object({
				totalMs: Type.Number(), cacheHitPct: Type.Number(), costUsd: Type.Number(),
				startupMs: Type.Optional(Type.Number()), firstTokenMs: Type.Optional(Type.Number()), toolsMs: Type.Optional(Type.Number()), tokensPerSecond: Type.Optional(Type.Number()),
			}),
		}),
		async execute(toolCallId, params, signal, _update, ctx) {
			const start = performance.now();
			const root = process.env.AGENT_PI_ROOT;
			if (!root) throw new Error("Start the parent with Agent so the child can use the same runtime.");
			if (!params.prompt.trim() || /^\/[\w:-]+(?:\s|$)/.test(params.prompt)) throw new Error("Supply a task for the child Agent, not a slash command.");
			const model = params.model ? resolveModel(ctx.modelRegistry.getAvailable(), params.model, ctx.model?.provider) : ctx.model;
			if (!model) throw new Error("No model selected.");
			const name = fullName(model);
			const reasoning = params.reasoning ?? (model.reasoning ? "low" : "off");
			const args = childArgs(root, name, reasoning, pi.getActiveTools());
			if (params.images?.length && !model.input.includes("image")) throw new Error(`${name} does not accept images.`);
			const { suffix, pictures } = await attachments(ctx, params.files ?? [], params.images ?? []);
			const abort = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
			// The shell's startup env does not know about /grant, /revoke or /budget.
			const env: Record<string, string> = { AGENT_CHILD: "1", AGENT_NO_DELEGATE: "1" };
			pi.events.emit("agent:child-env", env);
			const message = params.prompt + suffix, dir = join(workersDir(), randomBytes(8).toString("hex"));
			// Only a saved, interactive session can come back for the answer; elsewhere the run ends with its parent.
			const owner = ctx.hasUI && ctx.sessionManager.getSessionFile() ? { session: sessionId } : { parent: process.pid };
			const { text, truncated, exit, usage, error, metrics } = durable()
				? await (owner.session ? leave : wait)(signal => runWorker({ dir, env, signal, start, job: { turn: 1, model: name, reasoning, tools: delegated(pi.getActiveTools()), cwd: ctx.cwd, message, images: pictures, ...owner } }), abort, dir)
				: await runChild({ args, cwd: ctx.cwd, env, message, images: pictures, signal: abort, start });
			rmSync(dir, { recursive: true, force: true });
			if (!lifetime.signal.aborted) pi.appendEntry("agent-run", { toolCallId, model: name, reasoning, metrics, usage, failed: !!error, exit });
			if (error) return { isError: true, content: [{ type: "text", text: `Agent ${name} (${exit}): ${error}` }], details: undefined, usage };
			// A child stopped by a limit still answers once; say so, or its summary reads like a finished task.
			const shown = exit === "done" ? text : `[Agent stopped: ${exit}]\n${text}`;
			return { content: [{ type: "text", text: shown }], structuredContent: { model: name, text, truncated, exit, metrics }, details: undefined, usage };
		},
	});

	pi.registerTool({
		name: "computer", label: "Computer", exposure: "codemode", executionMode: "parallel",
		description: "Operate the user's computer (their Chrome, Mac apps, remote desktops) to reach one outcome. An executor on the best computer-use model the user's accounts have does the clicking and returns a short answer. On needs_user or blocked, resume with the same resumeId and the user's reply as task.",
		parameters: Type.Object({
			task: Type.String({ minLength: 1, description: "One outcome with the names, values and limits it needs, or the user's reply when resuming." }),
			surface: Type.Optional(Type.String({ enum: ["web", "desktop", "auto"], description: "web for sites; desktop for Mac apps, WhatsApp, AnyDesk. Default auto." })),
			resume: Type.Optional(Type.String({ pattern: "^[a-z0-9]{8,32}$", description: "resumeId from an earlier needs_user or blocked result." })),
			model: Type.Optional(Type.String({ minLength: 1, description: "Override the executor model (provider/model or alias)." })),
		}),
		outputSchema: Type.Object({
			status: Type.String(), result: Type.String(), model: Type.String(), resumeId: Type.Optional(Type.String()),
			costUsd: Type.Number(), totalMs: Type.Number(),
		}),
		async execute(toolCallId, params, signal, _update, ctx) {
			const start = performance.now();
			const root = process.env.AGENT_PI_ROOT;
			if (!root) throw new Error("Start the parent with Agent so the executor can use the same runtime.");
			const base = join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".agent"), "computer");
			const id = params.resume ?? randomBytes(8).toString("hex");
			const dir = join(base, id);
			let model: Model<Api> | undefined, reasoning: string;
			if (params.resume) {
				let saved: { model: string; reasoning: string };
				try { saved = JSON.parse(readFileSync(join(dir, "executor.json"), "utf8")); } catch { throw new Error(`Unknown or expired resumeId: ${id}`); }
				model = resolveModel(ctx.modelRegistry.getAvailable(), saved.model, ctx.model?.provider);
				reasoning = saved.reasoning;
			} else {
				pruneComputerDirs(base);
				const override = params.model ?? process.env.AGENT_COMPUTER_MODEL;
				const picked = override
					? { model: resolveModel(ctx.modelRegistry.getAvailable(), override, ctx.model?.provider), reasoning: "high" }
					: computerModel(ctx.modelRegistry.getAvailable(), params.surface ?? "auto", ctx.model);
				if (!picked) throw new Error("No model selected.");
				model = picked.model;
				reasoning = picked.model.reasoning ? picked.reasoning : "off";
				mkdirSync(dir, { recursive: true, mode: 0o700 });
				writeFileSync(join(dir, "executor.json"), JSON.stringify({ model: fullName(model), reasoning }) + "\n", { mode: 0o600 });
			}
			const name = fullName(model);
			const session = ["--session-dir", dir, ...(params.resume ? ["--continue"] : [])];
			const args = childArgs(root, name, reasoning, pi.getActiveTools(), session);
			const manual = readFileSync(join(computerSkill, "executor.md"), "utf8").replaceAll("<skill dir>", computerSkill);
			const message = params.resume
				? `The user replied:\n${params.task}\n\nContinue the task and end with the JSON status line.`
				: `${manual}\n\n---\nSkill dir: ${computerSkill}\nWorking directory: ${ctx.cwd}\nCurrent time: ${new Date().toString()}\n\nTask:\n${params.task}`;
			const abort = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
			const env: Record<string, string> = { AGENT_CHILD: "1", AGENT_NO_DELEGATE: "1", AGENT_COMPUTER_ID: id };
			pi.events.emit("agent:child-env", env);
			const { text, usage, error, exit, metrics } = await runChild({ args, cwd: ctx.cwd, env, message, images: [], signal: abort, start });
			if (!lifetime.signal.aborted) pi.appendEntry("agent-run", { toolCallId, model: name, reasoning, metrics, usage, failed: !!error, exit, computer: id });
			const { status, result } = error ? { status: "failed", result: `Executor ${name}: ${error}` } : parseComputer(text);
			const open = status === "needs_user" || status === "blocked" || !!error;
			const out = { status, result, model: name, ...(open ? { resumeId: id } : {}), costUsd: metrics.costUsd, totalMs: metrics.totalMs };
			return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out, details: undefined, usage };
		},
	});
}
