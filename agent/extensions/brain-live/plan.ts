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

import { readFileSync, readdirSync, statSync } from "node:fs";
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
let goalPlan: { id: string; steps: Step[] } | undefined;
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

function readGoalPlan(cwd: string): typeof goalPlan {
	const goals = join(cwd, ".pi", "goals");
	let dirs;
	try {
		dirs = readdirSync(goals, { withFileTypes: true });
	} catch {
		return undefined;
	}

	let latest: { id: string; lines: string[]; mtime: number } | undefined;
	for (const dir of dirs) {
		if (!dir.isDirectory() && !dir.isSymbolicLink()) continue;
		const path = join(goals, dir.name, "state.md");
		try {
			const stat = statSync(path);
			if (!stat.isFile() || (latest && stat.mtimeMs <= latest.mtime)) continue;
			const lines = readFileSync(path, "utf8").split(/\r?\n/);
			const header = /^# goal (\S+) — (?:running|blocked)\s*$/.exec(lines[0]);
			if (header) latest = { id: header[1], lines, mtime: stat.mtimeMs };
		} catch {
			// A checkpoint can disappear between listing and reading; skip it.
		}
	}
	if (!latest) return undefined;
	const start = latest.lines.findIndex(line => /^## Steps\s*$/.test(line));
	if (start === -1) return undefined; // Older checkpoints use the session plan.

	const items: Step[] = [];
	for (let i = start + 1; i < latest.lines.length && items.length < MAX_STEPS; i++) {
		const line = latest.lines[i];
		if (/^#{1,2}\s/.test(line)) break;
		const checkbox = /^- \[([xX ~-])\]\s+(\S.*)$/.exec(line);
		if (checkbox) items.push({ status: CHECKBOX_STATUS[checkbox[1].toLowerCase()], text: checkbox[2] });
	}
	return { id: latest.id, steps: cleanSteps(items) };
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

function readGoalForTui(ctx: ExtensionContext): typeof goalPlan {
	if (!ctx.hasUI || ctx.mode !== "tui" || !ctx.cwd) return undefined;
	return readGoalPlan(ctx.cwd);
}

function refreshGoal(_event: unknown, ctx: ExtensionContext): void {
	const next = readGoalForTui(ctx);
	if (JSON.stringify(next) === JSON.stringify(goalPlan)) return;
	goalPlan = next;
	render(ctx);
}

export default function (pi: ExtensionAPI) {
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
		expanded = false;
		restore(ctx);
		goalPlan = readGoalForTui(ctx);
		render(ctx);
	});
	// Checkpoints are rewritten by tools. Refresh after writes, not on every frame.
	pi.on("tool_execution_end", refreshGoal);
	pi.on("turn_end", refreshGoal);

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
