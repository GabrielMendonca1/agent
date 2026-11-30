/**
 * Garime Plan — checklist expansível junto ao editor.
 *
 * Durante um goal, exibe os passos de state.md. Fora dele, o tool `plan`
 * persiste o plano na sessão. A expansão é visual e reinicia em cada sessão.
 *
 * Posição: na montagem Agent o widget vai para BAIXO do input
 * (placement público `belowEditor`). Por isso a
 * navegação é vertical coerente com isso: ↓ no input vazio desce para o plano,
 * ↑ (ou esc) no plano volta para o input.
 */

import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, Text, matchesKey, truncateToWidth, wrapTextWithAnsi, type Component, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { createTaskTool } from "./todos.ts";

const ENTRY_TYPE = "garime-plan";
const WIDGET_ID = "garime-plan";
const MAX_STEPS = 20;
const MAX_STEP_LENGTH = 120;
export const PLAN_FOCUS_EVENT = "garime:plan:focus";

export interface PlanFocusRequest {
	tui: TUI;
	editor: Component;
	handled: boolean;
}

export type Status = "pending" | "in_progress" | "done" | "skipped";
export interface Step {
	text: string;
	status: Status;
}

const StepSchema = Type.Object({
	text: Type.String({ description: "Short step description (one line)" }),
	status: StringEnum(["pending", "in_progress", "done", "skipped"] as const),
});

const PlanParams = Type.Object({
	steps: Type.Array(StepSchema, {
		description: `Full replacement of the session checklist (max ${MAX_STEPS}); [] clears it. At most one step in_progress.`,
		maxItems: MAX_STEPS,
	}),
});

let steps: Step[] = [];
type GoalPlan = { id: string; steps: Step[] };
let goalPlan: GoalPlan | undefined;
let expanded = false;

const ICON: Record<Status, string> = {
	pending: "◻",
	in_progress: "◉",
	done: "✓",
	skipped: "–",
};

interface WidgetTheme {
	fg(color: any, text: string): string;
	bold(text: string): string;
}

function cleanSteps(value: unknown): Step[] {
	if (!Array.isArray(value)) return [];
	const valid = new Set<Status>(["pending", "in_progress", "done", "skipped"]);
	return value
		.filter((step): step is Step => {
			if (!step || typeof step !== "object") return false;
			const candidate = step as Partial<Step>;
			return typeof candidate.text === "string" && valid.has(candidate.status as Status);
		})
		.slice(0, MAX_STEPS)
		.map((step) => ({
			text: step.text.replace(/\s+/g, " ").trim().slice(0, MAX_STEP_LENGTH),
			status: step.status,
		}))
		.filter((step) => step.text.length > 0);
}

const CHECKBOX_STATUS: Record<string, Status> = { x: "done", " ": "pending", "~": "in_progress", "-": "skipped" };

const MAX_STATE_BYTES = 64 * 1024;
const LIST_INTERVAL_MS = 3_000;
const REFRESH_DELAY_MS = 200;

type Checkpoint = { mtime: number; size: number; active: boolean; plan?: GoalPlan };

async function readCheckpoint(path: string, mtime: number, size: number): Promise<Checkpoint> {
	const file = await open(path, "r");
	const buffer = Buffer.alloc(Math.min(size, MAX_STATE_BYTES));
	let length = 0;
	try {
		while (length < buffer.length) {
			const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
			if (bytesRead === 0) break;
			length += bytesRead;
		}
	} finally {
		await file.close();
	}
	// Ignore a partial line at the size boundary.
	if (length === MAX_STATE_BYTES && size > length) length = buffer.lastIndexOf(0x0a) + 1;
	const lines = buffer.toString("utf8", 0, length).split(/\r?\n/);
	const header = /^# goal (\S+) — (?:running|blocked)\s*$/.exec(lines[0]);
	const checkpoint: Checkpoint = { mtime, size, active: !!header };
	if (!header) return checkpoint;
	const start = lines.findIndex(line => /^## Steps\s*$/.test(line));
	if (start === -1) return checkpoint; // Older checkpoints use the session plan.

	const items: Step[] = [];
	for (let i = start + 1; i < lines.length && items.length < MAX_STEPS; i++) {
		const line = lines[i];
		if (/^#{1,2}\s/.test(line)) break;
		const checkbox = /^- \[([xX ~-])\]\s+(\S.*)$/.exec(line);
		if (checkbox) items.push({ status: CHECKBOX_STATUS[checkbox[1].toLowerCase()], text: checkbox[2] });
	}
	checkpoint.plan = { id: header[1], steps: cleanSteps(items) };
	return checkpoint;
}

function createGoalReader(cwd: string) {
	const directory = join(cwd, ".pi", "goals");
	const checkpoints = new Map<string, Checkpoint | undefined>();
	let listedStamp: string | undefined;
	let nextListAt = 0;

	return async (retry: (delay: number) => void): Promise<GoalPlan | undefined> => {
		try {
			const info = await stat(directory);
			if (!info.isDirectory()) return undefined;
			const stamp = `${info.ino}:${info.mtimeMs}:${info.ctimeMs}`;
			if (stamp !== listedStamp) {
				const now = Date.now();
				if (now < nextListAt) {
					// Finish discovery even if no further tool or turn ends.
					retry(nextListAt - now);
				} else {
					nextListAt = now + LIST_INTERVAL_MS;
					const entries = await readdir(directory, { withFileTypes: true });
					const paths = new Set(entries.filter(dir => dir.isDirectory() || dir.isSymbolicLink())
						.map(dir => join(directory, dir.name, "state.md")));
					for (const path of checkpoints.keys()) if (!paths.has(path)) checkpoints.delete(path);
					for (const path of paths) if (!checkpoints.has(path)) checkpoints.set(path, undefined);
					listedStamp = stamp;
				}
			}
		} catch {
			listedStamp = undefined;
			checkpoints.clear();
			return undefined;
		}

		let latest: Checkpoint | undefined;
		for (const [path, cached] of checkpoints) {
			try {
				const info = await stat(path);
				if (!info.isFile()) {
					checkpoints.set(path, undefined);
					continue;
				}
				if (latest && info.mtimeMs <= latest.mtime) continue;
				const checkpoint = cached?.mtime === info.mtimeMs && cached.size === info.size
					? cached : await readCheckpoint(path, info.mtimeMs, info.size);
				checkpoints.set(path, checkpoint);
				if (checkpoint.active) latest = checkpoint;
			} catch {
				// A checkpoint can disappear between listing and reading; skip it.
				checkpoints.set(path, undefined);
			}
		}
		return latest?.plan;
	};
}

function visibleSteps(): Step[] {
	return goalPlan?.steps ?? steps;
}

function planSummary(items: Step[]): string {
	const done = items.filter((step) => step.status === "done" || step.status === "skipped").length;
	return `${done}/${items.length}`;
}

function currentStep(items: Step[]): Step | undefined {
	return items.find((step) => step.status === "in_progress") ?? items.find((step) => step.status === "pending");
}

/** Linhas puras do widget, exportadas para verificar largura e expansão. */
export function renderPlanLines(items: Step[], isExpanded: boolean, width: number, theme: WidgetTheme, focused = false, title = "plano"): string[] {
	if (width <= 0 || items.length === 0) return [];
	const disclosure = isExpanded ? "▾" : "▸";
	const hint = focused ? "Enter abre/fecha · ←/→ fecha/abre · ↑/esc volta" : "↓ seleciona · clique abre/fecha";
	let header = `${focused ? theme.fg("accent", "› ") : ""}${disclosure} ${theme.fg("muted", `${title} ${planSummary(items)}`)}`;

	if (!isExpanded) {
		const current = currentStep(items);
		if (current) {
			const color = current.status === "in_progress" ? "accent" : "muted";
			const text = current.status === "in_progress" ? theme.bold(current.text) : current.text;
			header += ` · ${theme.fg(color, ICON[current.status])} ${text}`;
		} else {
			header += ` · ${theme.fg("success", "✓ concluído")}`;
		}
	}
	header += ` ${theme.fg("dim", `· ${hint}`)}`;
	const lines = [truncateToWidth(header, width, "…")];
	if (!isExpanded) return lines;

	for (const step of items) {
		const color = step.status === "in_progress" ? "accent" : step.status === "done" ? "success" : "muted";
		const text = step.status === "in_progress" ? theme.bold(step.text) : step.text;
		lines.push(...wrapTextWithAnsi(`  ${theme.fg(color, ICON[step.status])} ${text}`, width));
	}
	return lines;
}

/**
 * handleMouse recebe coordenadas locais e bounds reais do renderer. Só a célula
 * do disclosure é clicável; não há interceptação global nem pedido de foco.
 */
export class PlanWidget implements Component {
	focused = false;
	private returnToEditor?: (data?: string) => void;

	constructor(
		private readonly getSteps: () => Step[],
		private readonly getExpanded: () => boolean,
		private readonly setExpanded: (value: boolean) => void,
		private readonly theme: WidgetTheme,
		private readonly requestRender: () => void = () => {},
		private readonly getTitle: () => string = () => "plano",
	) {}

	setEditorReturn(callback: (data?: string) => void): void {
		this.returnToEditor = callback;
	}

	releaseFocus(): void {
		if (this.focused) this.returnToEditor?.();
	}

	render(width: number): string[] {
		return renderPlanLines(this.getSteps(), this.getExpanded(), width, this.theme, this.focused, this.getTitle());
	}

	handleInput(data: string): void {
		if (matchesKey(data, Key.enter)) {
			this.setExpanded(!this.getExpanded());
			this.requestRender();
			return;
		}
		if (matchesKey(data, Key.right)) {
			if (!this.getExpanded()) this.setExpanded(true);
			this.requestRender();
			return;
		}
		if (matchesKey(data, Key.left)) {
			if (this.getExpanded()) this.setExpanded(false);
			this.requestRender();
			return;
		}
		if (matchesKey(data, Key.up) || matchesKey(data, Key.escape)) {
			this.returnToEditor?.();
			return;
		}
		// ↓ não tem para onde ir (o plano é o último bloco antes do rodapé): fica.
		if (matchesKey(data, Key.down)) return;
		// Texto e demais teclas voltam ao editor e são encaminhados para ele,
		// pois o plano não é um modo de edição.
		this.returnToEditor?.(data);
	}

	handleMouse(event: TuiMouseEvent) {
		if (event.type !== "click" || event.button !== "left" || event.x !== (this.focused ? 2 : 0) || event.y !== 0) return undefined;
		this.setExpanded(!this.getExpanded());
		return { handled: true, render: true } as const;
	}

	invalidate(): void {}
}

let activeWidget: PlanWidget | undefined;

function render(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	activeWidget?.releaseFocus();
	if (visibleSteps().length === 0) {
		activeWidget = undefined;
		ctx.ui.setWidget(WIDGET_ID, undefined);
		return;
	}
	if (ctx.mode !== "tui") return;
	ctx.ui.setWidget(
		WIDGET_ID,
		(tui, theme) => {
			activeWidget = new PlanWidget(
				visibleSteps, () => expanded, (value) => { expanded = value; }, theme, () => tui.requestRender(),
				() => goalPlan ? `goal ${goalPlan.id}` : "plano",
			);
			return activeWidget;
		},
		{ placement: "belowEditor" },
	);
}

function restore(ctx: ExtensionContext): void {
	let latest: unknown;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "custom" && entry.customType === ENTRY_TYPE) latest = (entry as { data?: { steps?: unknown } }).data?.steps;
	}
	steps = cleanSteps(latest);
}

export default function (pi: ExtensionAPI) {
	let reader: ReturnType<typeof createGoalReader> | undefined;
	let inFlight: Promise<void> | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let dueAt = Infinity;

	function cancelRefresh() {
		reader = undefined;
		clearTimeout(timer);
		timer = undefined;
		dueAt = Infinity;
	}

	function armRefresh(ctx: ExtensionContext) {
		if (!reader || inFlight || dueAt === Infinity) return;
		clearTimeout(timer);
		timer = setTimeout(() => {
			timer = undefined;
			if (inFlight) return; // Its completion will re-arm the pending refresh.
			dueAt = Infinity;
			void refresh(ctx).catch(error => console.error("[garime-plan] Goal refresh failed:", error));
		}, Math.max(0, dueAt - Date.now()));
		timer.unref();
	}

	function scheduleRefresh(ctx: ExtensionContext, delay: number) {
		if (!reader) return;
		const deadline = Date.now() + delay;
		if (deadline >= dueAt) return;
		dueAt = deadline;
		armRefresh(ctx);
	}

	function refresh(ctx: ExtensionContext, initial = false): Promise<void> {
		const read = reader!; // Only called with a reader and no scan in flight.
		inFlight = read(delay => {
			if (reader === read) scheduleRefresh(ctx, delay);
		}).then(next => {
			if (reader !== read || (!initial && JSON.stringify(next) === JSON.stringify(goalPlan))) return;
			const previous = goalPlan;
			goalPlan = next;
			try {
				render(ctx);
			} catch (error) {
				goalPlan = previous; // Retry the same checkpoint on the next refresh.
				throw error;
			}
		}).finally(() => {
			inFlight = undefined;
			armRefresh(ctx);
		});
		return inFlight;
	}

	// Persistent project tasks live in their own tool, found through tool_search (decision f, docs/harness-spec.md).
	pi.registerTool({ ...createTaskTool(), exposure: "deferred" });
	pi.events.on(PLAN_FOCUS_EVENT, (request: PlanFocusRequest) => {
		if (!activeWidget || visibleSteps().length === 0) return;
		activeWidget.setEditorReturn((data) => {
			request.tui.setFocus(request.editor);
			request.tui.requestRender();
			if (data) request.editor.handleInput?.(data);
		});
		request.tui.setFocus(activeWidget);
		request.tui.requestRender();
		request.handled = true;
	});

	pi.on("session_start", async (_event, ctx) => {
		cancelRefresh();
		expanded = false;
		restore(ctx);
		if (!ctx.hasUI || ctx.mode !== "tui" || !ctx.cwd) {
			goalPlan = undefined;
			render(ctx);
			return;
		}
		const read = reader = createGoalReader(ctx.cwd);
		if (inFlight) await inFlight;
		if (reader === read) await refresh(ctx, true);
	});
	pi.on("session_shutdown", cancelRefresh);
	// Coalesce nearby tool and turn ends without delaying the tool lifecycle.
	const onProgress = (_event: unknown, ctx: ExtensionContext) => scheduleRefresh(ctx, REFRESH_DELAY_MS);
	pi.on("tool_execution_end", onProgress);
	pi.on("turn_end", onProgress);

	pi.registerTool({
		name: "plan",
		label: "Plan",
		description:
			"Show the session step checklist below the editor. Each call replaces the whole list; [] clears it. " +
			"For persistent project tasks use the todo tool.",
		promptSnippet: "Publish and update the visible step checklist for multi-step work",
		parameters: PlanParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: true });
			if (!Array.isArray(params.steps)) return fail("steps is required; use [] to clear.");
			if (params.steps.filter(step => step.status === "in_progress").length > 1) return fail("Keep at most one step in_progress.");
			steps = cleanSteps(params.steps);
			pi.appendEntry(ENTRY_TYPE, { steps });
			if (!goalPlan) render(ctx);
			const text = steps.length === 0 ? "plan cleared" : `plan ${planSummary(steps)}\n${steps.map((step) => `${ICON[step.status]} ${step.text}`).join("\n")}`;
			return { content: [{ type: "text", text }], details: { steps } };
		},
		renderCall(args, theme) {
			const n = args.steps?.length ?? 0;
			const current = args.steps?.find((step: Step) => step.status === "in_progress")?.text;
			const head = theme.fg("toolTitle", theme.bold("plan ")) + theme.fg("accent", n === 0 ? "limpar" : `${n} passos`);
			return new Text(current ? `${head}${theme.fg("dim", ` → ${current}`)}` : head, 0, 0);
		},
		renderResult(result, _opts, theme) {
			const details = result.details as { steps?: Step[] } | undefined;
			if (result.isError || !details || !("steps" in details)) {
				const text = result.content.filter(item => item.type === "text").map(item => item.text).join("\n");
				return new Text(theme.fg(result.isError ? "error" : "dim", text), 0, 0);
			}
			if (!details?.steps?.length) return new Text(theme.fg("muted", "plano limpo"), 0, 0);
			return new Text(theme.fg("dim", `${planSummary(details.steps)} concluídos`), 0, 0);
		},
	});
}
