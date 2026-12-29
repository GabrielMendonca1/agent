/**
 * Tool cards: collapsed, a card is its one header line (`● Read(src/a.ts)`) and consecutive cards sit
 * together like a list of actions (text, or visible thinking, in between keeps the usual spacing;
 * hidden thinking becomes a `✻` line in the list); an error keeps its `⎿ Erro:` line. Ctrl+O expands every card to the
 * summary and the full result, with the usual spacing.
 */
import { relative, isAbsolute } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import activity, { activityVersion, followersOf, followsTool, thinkingBefore, touchActivity } from "./activity";
import { layoutFor } from "./claude-layout";
import {
	BULLET,
	ELBOW,
	claudeStyleEnabled,
	emit,
	markup,
	padBg,
	paint,
	stylesFor,
	T,
	type Styles,
	type ThemeLike,
	type Token,
	wrapTokens,
} from "./claude-style";

export interface Renderable {
	render(width: number): string[];
	invalidate(): void;
}

class Lines implements Renderable {
	// pi recria o componente a cada mudança de estado; só tema/largura mudam o desenho de uma instância.
	#width = -1;
	#lines: string[] = [];
	constructor(private readonly build: (width: number) => string[]) {}
	render(width: number): string[] {
		if (width !== this.#width) {
			this.#lines = this.build(width);
			this.#width = width;
		}
		return this.#lines;
	}
	invalidate(): void {
		this.#width = -1;
	}
}

export type CardStatus = "run" | "ok" | "error";

/** Nomes à moda Claude Code. O que não está aqui é PascalCase do nome da tool. */
const LABELS: Record<string, string> = {
	powershell: "PowerShell",
	edit: "Update",
	grep: "Search",
	find: "Glob",
	ls: "List",
};

export function toolLabel(name: string): string {
	if (LABELS[name]) return LABELS[name];
	return name
		.split(/[_\-.:]+/)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join("");
}

const str = (value: unknown): string => (typeof value === "string" ? value : "");

/** Caminho relativo ao cwd quando dá; caminho curto é referência, não endereço. */
export function shortPath(raw: string, cwd: string | undefined): string {
	if (!raw) return "";
	if (!cwd || !isAbsolute(raw)) return raw;
	const rel = relative(cwd, raw);
	return !rel || rel.startsWith("..") ? raw : rel;
}

function firstLine(text: string): string {
	for (const line of text.split("\n")) {
		if (line.trim()) return line.trim();
	}
	return "";
}

function oneLine(text: string, max = 90): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Argumentos resumidos entre parênteses, como o Claude Code faz. */
export function callArgs(toolName: string, args: any, cwd?: string): string {
	const a = (args ?? {}) as Record<string, unknown>;
	const path = shortPath(str(a.file_path) || str(a.path) || str(a.notebook_path), cwd);
	switch (toolName) {
		case "read":
		case "write":
		case "edit":
		case "ls":
			return path;
		case "bash":
		case "powershell":
			return oneLine(str(a.command));
		case "grep": {
			const parts = [`"${oneLine(str(a.pattern), 40)}"`];
			if (path) parts.push(`path: ${path}`);
			if (a.glob) parts.push(`glob: ${str(a.glob)}`);
			return parts.join(", ");
		}
		case "find":
			return oneLine(str(a.pattern) || path, 50);
		case "codemode":
			return oneLine(firstLine(str(a.code)), 60);
		case "tool_search":
			return `"${oneLine(str(a.query), 50)}"`;
		default:
			break;
	}
	const entries = Object.entries(a).filter(([, value]) => value !== undefined && value !== null && value !== "");
	if (entries.length === 0) return "";
	return oneLine(
		entries
			.slice(0, 3)
			.map(([key, value]) =>
				typeof value === "object" ? `${key}: …` : `${key}: ${oneLine(String(value), 28)}`,
			)
			.join(", "),
		70,
	);
}

// ---------------------------------------------------------------------------
// Blocos
// ---------------------------------------------------------------------------

/** Tools cujo argumento É um comando: o parentesco ganha a cor de comando. */
const COMMAND_TOOLS = new Set(["bash", "powershell", "codemode"]);

/** `⏺ Nome(args)` — a 1ª linha do card. Linhas seguintes indentam 2 col. */
export function headerLines(
	width: number,
	st: Styles,
	card: { label: string; args: string; status: CardStatus; argStyle?: "muted" | "cmd" },
): string[] {
	const dot = card.status === "error" ? st.error : card.status === "run" ? st.dim : st.success;
	const tokens: Token[] = [T(dot, `${BULLET} `), T(st.bold, card.label), T(st.dim, "(")];
	if (card.args) tokens.push(...markup(st, card.args, card.argStyle ?? "muted"));
	tokens.push(T(st.dim, ")"));
	if (card.status === "run") tokens.push(T(st.dim, " …"));
	return wrapTokens(tokens, Math.max(8, width), 2).map((line, i) => (i ? "  " : "") + emit(line));
}

export interface ResultBody {
	summary: string;
	/** Linhas de preview: texto (com marcação) ou tokens já classificados. */
	preview?: Array<string | Token[]>;
	diff?: DiffLine[];
}

export interface DiffLine {
	n?: number;
	kind: "+" | "-" | " ";
	text: string;
}

const PREVIEW_INDENT = "     ";

/** `  ⎿  resumo` + corpo indentado, com truncamento estilo Claude Code. */
export function resultLines(
	width: number,
	st: Styles,
	body: ResultBody,
	options: { expanded: boolean; isError: boolean },
): string[] {
	const lines: string[] = [];
	const inner = Math.max(12, width);
	const elbow = paint(`  ${ELBOW}  `, st.dim);
	const head: Token[] = options.isError
		? [T(st.error, "Erro: "), ...markup(st, body.summary, "muted")]
		: markup(st, body.summary, "muted");
	if (body.summary || options.isError) {
		wrapTokens(head, inner - 5, 0).forEach((line, i) => {
			lines.push((i ? PREVIEW_INDENT : elbow) + emit(line));
		});
	}

	if (!options.expanded) return lines;
	for (const item of body.preview ?? []) {
		const tokens = typeof item === "string" ? markup(st, item, options.isError ? "muted" : "dim") : item;
		wrapTokens(tokens, inner - 5, 2).forEach((line, i) => {
			lines.push(PREVIEW_INDENT + (i ? "  " : "") + emit(line));
		});
	}

	if (body.diff) lines.push(...diffLines(inner, st, body.diff));
	return lines;
}

/** Diff com número de linha apagado e fundo vermelho/verde suave. */
function diffLines(width: number, st: Styles, diff: DiffLine[]): string[] {
	const gutter = 7;
	const lines: string[] = [];
	for (const entry of diff) {
		const bg = entry.kind === "+" ? st.p.addBg : entry.kind === "-" ? st.p.delBg : undefined;
		const fg = entry.kind === "+" ? st.p.addFg : entry.kind === "-" ? st.p.delFg : st.p.muted;
		const num = String(entry.n ?? "").padStart(4);
		const sign = entry.kind === " " ? " " : entry.kind;
		const room = Math.max(4, width - 5 - gutter);
		const text = truncateToWidth(entry.text, room);
		const painted = paint(num, { fg: st.p.faint, bg }) + paint(` ${sign} ${text}`, { fg, bg });
		lines.push(PREVIEW_INDENT + padBg(painted, width - 5, bg));
	}
	return lines;
}

interface ResultLike {
	content?: Array<{ type: string; text?: string; mimeType?: string }>;
	details?: any;
}

export function resultText(result: ResultLike | undefined): string {
	return (result?.content ?? [])
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text as string)
		.join("\n");
}

function textLines(text: string): string[] {
	const trimmed = String(text ?? "").replace(/\s+$/, "");
	return trimmed ? trimmed.split("\n") : [];
}

/** Linha de código numerada, como o Read do Claude Code mostra. */
const codeLine = (st: Styles, n: number, text: string): Token[] => [
	T(st.line, String(n).padStart(4) + "  "),
	T(st.dim, text.replace(/\t/g, "  ")),
];

/** `src/router.ts:7:  trecho` → cada parte com a sua cor. */
function grepTokens(st: Styles, raw: string): Token[] {
	const m = raw.match(/^([^\s:][^:]*):(\d+):(.*)$/);
	if (!m) return markup(st, raw, "dim");
	return [T(st.file, m[1]), T(st.line, `:${m[2]}`), T(st.dim, `: ${m[3].trim()}`)];
}

/** Diff unificado (details.diff do edit/write) → linhas numeradas. */
export function parseUnifiedDiff(diff: string): DiffLine[] {
	const out: DiffLine[] = [];
	let n = 0;
	for (const raw of String(diff ?? "").split("\n")) {
		if (raw.startsWith("+++") || raw.startsWith("---") || raw.startsWith("diff ") || raw.startsWith("index ")) continue;
		const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
		if (hunk) {
			n = Number.parseInt(hunk[1], 10);
			continue;
		}
		if (!raw) continue;
		const kind = raw[0];
		const text = raw.slice(1);
		if (kind === "+") out.push({ n: n++, kind: "+", text });
		else if (kind === "-") out.push({ n, kind: "-", text });
		else if (kind === " ") out.push({ n: n++, kind: " ", text });
	}
	return out;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Monta o corpo do card a partir do resultado real da tool. */
export function describeResult(
	toolName: string,
	args: any,
	result: ResultLike | undefined,
	st: Styles,
	context: { isError: boolean; cwd?: string },
): ResultBody {
	// Pi returns file contents in the first block. Older sessions may have a meter block,
	// which is neither a source line nor part of the file preview.
	const text = toolName === "read" && !context.isError ? result?.content?.[0]?.text ?? "" : resultText(result);
	const lines = textLines(text);
	const details = result?.details;
	const hasImage = (result?.content ?? []).some((block) => block.type === "image");

	if (context.isError) {
		return { summary: firstLine(text) || "falhou", preview: lines.slice(1) };
	}

	const generic = (): ResultBody => ({ summary: firstLine(text) || (hasImage ? "imagem" : ""), preview: lines.slice(1) });

	switch (toolName) {
		case "read": {
			if (hasImage) return { summary: "Leu imagem", preview: lines };
			const count = Math.min(lines.length, details?.truncation?.outputLines ?? lines.length, args?.limit ?? lines.length);
			const offset = Number.parseInt(String(args?.offset ?? 1), 10) || 1;
			return {
				summary: `Leu ${plural(count, "linha", "linhas")}`,
				preview: lines.map((line, i) => codeLine(st, offset + i, line)),
			};
		}
		case "write": {
			const diff = typeof details?.diff === "string" ? parseUnifiedDiff(details.diff) : undefined;
			return { summary: firstLine(text) || `Wrote ${shortPath(str(args?.file_path), context.cwd)}`, diff };
		}
		case "edit": {
			const diff = typeof details?.diff === "string" ? parseUnifiedDiff(details.diff) : undefined;
			return { summary: firstLine(text) || "Updated", diff };
		}
		case "grep":
			return {
				summary: `Found ${plural(lines.length, "match", "matches")}`,
				preview: lines.map((line) => grepTokens(st, line)),
			};
		case "find":
			return { summary: `Found ${plural(lines.length, "file", "files")}`, preview: lines.map((line) => markup(st, `\`${line}\``)) };
		case "ls":
			return { summary: `Listed ${plural(lines.length, "path", "paths")}`, preview: lines.map((line) => markup(st, `\`${line}\``)) };
		default:
			return generic();
	}
}

// ---------------------------------------------------------------------------
// Registro
// ---------------------------------------------------------------------------

/** Recua linhas já pintadas; linha vazia continua vazia. */
function indent(lines: string[], pad: number): string[] {
	if (pad <= 0) return lines;
	const prefix = " ".repeat(pad);
	return lines.map((line) => (line ? prefix + line : line));
}

function statusOf(context: { isPartial: boolean; isError: boolean; executionStarted: boolean }): CardStatus {
	if (context.isError) return "error";
	if (context.isPartial) return "run";
	return "ok";
}

interface CardInfo {
	name: string;
	args: any;
	cwd?: string;
	status: CardStatus;
	isError: boolean;
	result?: ResultLike;
}

/** What each card last showed. The first card of a run of actions draws the whole run. */
const cards = new Map<string, CardInfo>();

/** Header line plus, on error, the `⎿ Erro:` line: one action in the collapsed list. */
function actionLines(width: number, st: Styles, card: CardInfo, cardPad: number): string[] {
	const lines = headerLines(width - cardPad, st, {
		label: toolLabel(card.name),
		args: callArgs(card.name, card.args, card.cwd),
		status: card.status,
		argStyle: COMMAND_TOOLS.has(card.name) ? "cmd" : "muted",
	});
	if (card.isError && card.result) {
		const body = describeResult(card.name, card.args, card.result, st, { isError: true, cwd: card.cwd });
		lines.push(...resultLines(width - cardPad, st, body, { expanded: false, isError: true }));
	}
	return indent(lines, cardPad);
}

/** `✻ first sentence of the thinking`, dim and italic: hidden thinking kept in the list. */
function thinkingLines(width: number, st: Styles, text: string, cardPad: number): string[] {
	const line = truncateToWidth(`✻ ${text}`, Math.max(8, width - cardPad));
	return indent([paint(line, { ...st.dim, italic: true })], cardPad);
}

/** Redrawn whenever the activity changes: the run grows and its cards change status after the first one is drawn. */
class Live implements Renderable {
	#key = "";
	#lines: string[] = [];
	constructor(private readonly id: string, private readonly build: (width: number) => string[]) {}
	render(width: number): string[] {
		const key = `${width}:${activityVersion(this.id)}`;
		if (key !== this.#key) {
			this.#lines = this.build(width);
			this.#key = key;
		}
		return this.#lines;
	}
	invalidate(): void {
		this.#key = "";
	}
}

/** Renderers no estilo Claude para QUALQUER tool. */
export function claudeRenderers(): {
	renderShell: "self";
	renderCall: (args: any, theme: any, context: any) => any;
	renderResult: (result: any, options: any, theme: any, context: any) => any;
} {
	return {
		renderShell: "self",
		renderCall(args: any, theme: ThemeLike, context: any) {
			const name = String(context?.toolName ?? context?.state?.claudeToolName ?? "");
			const id = String(context?.toolCallId ?? "");
			const expanded = Boolean(context?.expanded);
			const card: CardInfo = {
				...cards.get(id), name, args, cwd: context?.cwd, status: statusOf(context),
				isError: Boolean(context?.isError),
			};
			cards.set(id, card);
			touchActivity(id);
			if (!expanded) {
				// A card inside a run is drawn by the run's first card; it shows nothing itself
				// (an empty card also skips the blank line Pi puts above every card).
				return new Live(id, (width) => {
					if (followsTool(id)) return [];
					const st = stylesFor(theme);
					const { cardPad, gapTool } = layoutFor();
					const lines: string[] = Array.from({ length: gapTool }, () => "");
					for (const each of [id, ...followersOf(id)]) {
						const card = cards.get(each);
						if (!card) continue;
						for (const thought of thinkingBefore(each)) lines.push(...thinkingLines(width, st, thought, cardPad));
						lines.push(...actionLines(width, st, card, cardPad));
					}
					return lines;
				});
			}
			return new Lines((width) => {
				const st = stylesFor(theme);
				const { cardPad, gapTool } = layoutFor();
				const lines = headerLines(width - cardPad, st, {
					label: toolLabel(name),
					args: callArgs(name, args, context?.cwd),
					status: statusOf(context),
					argStyle: COMMAND_TOOLS.has(name) ? "cmd" : "muted",
				});
				// O respiro extra do card vive AQUI: o shell "self" do
				// ToolExecutionComponent põe uma linha em branco fixa, fora do
				// PI_TUI_BLOCK_GAP (ver claude-layout.ts).
				return [...Array.from({ length: gapTool }, () => ""), ...indent(lines, cardPad)];
			});
		},
		renderResult(result: any, options: any, theme: ThemeLike, context: any) {
			const name = String(context?.toolName ?? context?.state?.claudeToolName ?? "");
			const id = String(context?.toolCallId ?? "");
			const expanded = Boolean(options?.expanded ?? context?.expanded);
			const known = cards.get(id);
			if (known) cards.set(id, { ...known, result, isError: Boolean(context?.isError), status: statusOf(context) });
			touchActivity(id);
			// Collapsed, the header (and an error line) come from renderCall.
			if (!expanded) return new Lines(() => []);
			return new Lines((width) => {
				const st = stylesFor(theme);
				const { cardPad } = layoutFor();
				const body = describeResult(name, context?.args, result, st, {
					isError: Boolean(context?.isError),
					cwd: context?.cwd,
				});
				if (!body.summary && !body.preview?.length && !body.diff) return [];
				return indent(
					resultLines(width - cardPad, st, body, {
						expanded,
						isError: Boolean(context?.isError),
					}),
					cardPad,
				);
			});
		},
	};
}

export default function agentClaudeCards(pi: ExtensionAPI) {
	if (!claudeStyleEnabled()) return;
	if (typeof pi.registerToolRenderer !== "function") return;
	activity(pi, () => cards.clear());
	// Resolver oficial da TUI: Claude Code para todas as ferramentas,
	// inclusive para bash. Só muda apresentação; shell-runtime mantém a execução.
	pi.registerToolRenderer((toolName) => {
		const renderers = claudeRenderers();
		return {
			renderShell: "self",
			// O contexto do renderer não carrega o nome da tool: ele é fechado aqui,
			// no resolver, que já recebe o nome.
			renderCall: (args: any, theme: any, context: any) =>
				renderers.renderCall(args, theme, { ...context, toolName }),
			renderResult: (result: any, options: any, theme: any, context: any) =>
				renderers.renderResult(result, options, theme, { ...context, toolName }),
		};
	});
}
