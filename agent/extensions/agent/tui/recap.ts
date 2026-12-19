import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Marked, type Token, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { looksSecret } from "../lib/secret-scan";

const markdown = new Marked();
const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });
const label = /^(?:resumo|resultado|conclusão|summary|result|outcome|bottom line|tl;?dr)(?:\s*:\s*|$)/iu;
const caveat = /^(?:mas|porém|não|faltam?|but|however|not|except|remaining)\b|\b(?:ainda|still|blocked|pending)\b/iu;

// Visible prose only. Never expand URLs, HTML, struck text, code blocks or quoted instructions.
function plain(tokens: Token[] = []): string {
	return tokens.map(t => {
		switch (t.type) {
			case "strong": case "em": case "link": return plain(t.tokens);
			case "text": case "escape": case "codespan": return t.text;
			case "br": return " ";
			default: return "\0"; // Reject the whole passage rather than silently changing its meaning.
		}
	}).join("").replace(/[ \t\r\n]+/g, " ").trim();
}

function quotable(text: string): boolean {
	return /\p{L}/u.test(text) && !looksSecret(text)
		&& !/[\p{Cc}\p{Cf}@<>]|:\/\/|(?:^|[\s('"])(?:~?\/|[a-z]:\\)|\d(?:[ .()+-]*\d){7}|[\w-]{28}/iu.test(text)
		&& !/(?:\b|_)(?:bearer|password|senha|secret|api[_ -]?key|token|chave|cpf|cnpj)\b["']?\s*(?:[:=]|is |é |\S{8})/iu.test(text);
}

/** Prefer an explicit conclusion, then the lead. Keep qualifications ahead of supporting numbers. */
function takeaway(answer: string): string | undefined {
	const passages: string[] = [];
	for (const block of markdown.lexer(answer.slice(0, 16_384))) {
		if (block.type === "paragraph" || block.type === "heading") {
			const text = plain(block.tokens);
			if (block.type === "paragraph" || label.test(text)) passages.push(text);
		} else if (block.type === "list") {
			for (const item of block.items) {
				const first = item.tokens[0];
				if (first?.type === "text" && first.tokens) passages.push(plain(first.tokens));
			}
		}
	}
	const start = Math.max(0, passages.findIndex(p => label.test(p)));
	const lines: string[] = [];
	for (const p of passages.slice(start)) {
		const text = p.replace(label, "");
		if (!quotable(text) || /^[⧗∴]/u.test(text)) continue;
		for (const { segment } of sentences.segment(text)) {
			const line = segment.trim();
			if (!line.endsWith(":") && /\p{L}/u.test(line)) lines.push(line);
		}
		if (lines.length >= 12) break;
	}
	const [lead, next] = lines;
	if (!lead) return;
	const qualification = lines.slice(1, 3).find(s => caveat.test(s));
	const evidence = lines.slice(1).find(s => /(?<![\d/])\b\d+\/\d+\b(?!\/)/.test(s));
	const extra = qualification ?? evidence ?? (lead.length < 24 ? next : undefined);
	if (extra && lead.length + extra.length < 180) return `${lead} ${extra}`;
	const best = qualification ?? lead;
	if (best.length <= 200) return best;
}

function completion(answer: AssistantMessage | undefined, aborted: boolean, tools: number) {
	if (aborted || answer?.stopReason === "aborted") {
		return { status: "interrompido", summary: "Execução interrompida antes da conclusão." };
	}
	if (answer?.stopReason === "error") return { status: "falhou", summary: "A resposta falhou. Veja o erro acima." };
	if (answer?.stopReason === "length") return { status: "limite atingido", summary: "A resposta foi cortada pelo limite de saída." };
	if (answer?.stopReason !== "stop" || answer.content.some(b => b.type === "toolCall")) return;
	const text = answer.content.filter(b => b.type === "text").map(b => b.text).join("\n");
	const fallback = tools ? `${tools} ${tools === 1 ? "chamada de ferramenta" : "chamadas de ferramentas"}.` : "Veja a resposta acima.";
	return { status: "concluído", summary: takeaway(text) ?? fallback };
}

/** "alterou 4 arquivos, rodou 4 comandos e fez 3 outras ações" for the tool calls of one run. */
export function actionCounts(calls: Array<{ name: string; arguments?: any }>): string {
	const files = new Set<string>();
	let commands = 0, other = 0;
	for (const call of calls) {
		const path = call.arguments?.path ?? call.arguments?.file_path;
		if ((call.name === "edit" || call.name === "write") && typeof path === "string") files.add(path);
		else if (call.name === "bash" || call.name === "powershell") commands++;
		else other++;
	}
	const parts: string[] = [];
	if (files.size) parts.push(`alterou ${files.size} ${files.size === 1 ? "arquivo" : "arquivos"}`);
	if (commands) parts.push(`rodou ${commands} ${commands === 1 ? "comando" : "comandos"}`);
	if (other) parts.push(parts.length ? `fez ${other} ${other === 1 ? "outra ação" : "outras ações"}` : `fez ${other} ${other === 1 ? "ação" : "ações"}`);
	return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} e ${parts.at(-1)}` : parts[0] ?? "";
}

function render(theme: Theme, width: number, start: number, end: number, { status, summary }: { status: string; summary: string }, actions = "") {
	if (width < 1) return [];
	const margin = " ".repeat(Math.min(2, Math.max(0, width - 3)));
	const inner = width - margin.length;
	function hanging(prefix: string, body: string) {
		if (inner <= 2) return wrapTextWithAnsi(prefix + body, inner).map(line => truncateToWidth(line, inner, ""));
		const available = inner - visibleWidth(prefix);
		return wrapTextWithAnsi(body, available).map((line, i) =>
			margin + (i === 0 ? prefix : "  ") + truncateToWidth(line, available, ""),
		);
	}
	const seconds = Math.floor(Math.max(0, end - start) / 1000);
	const duration = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
	const time = new Date(end).toTimeString().slice(0, 5);
	const label = theme.style("resumo:", { fg: "muted", bold: true });
	return [
		"", // afterTranscript supplies the first two of the original three blank lines.
		...hanging(theme.fg("dim", "⧗ "), theme.fg("dim", `Trabalhou por ${duration}${actions ? ` · ${actions}` : ""} · ${status} ${time}`)),
		"", "",
		...hanging(`${theme.fg("dim", "∴")} `, `${label} ${theme.style(summary, { fg: "muted", italic: true })}`),
		"",
	];
}

// Only walk the current exchange. Pi stamps the entry when the message is saved;
// the assistant message's own timestamp is when streaming *started*.
function lastRun(ctx: ExtensionContext, started?: number, aborted = false) {
	const session = ctx.sessionManager;
	let answer: AssistantMessage | undefined;
	let ended: number | undefined;
	let tools = 0;
	const calls: Array<{ name: string; arguments?: any }> = [];
	for (let e = session.getLeafEntry(); e; e = e.parentId ? session.getEntry(e.parentId) : undefined) {
		if (e.type !== "message") continue;
		if (e.message.role === "user") {
			const card = completion(answer, aborted, tools);
			if (!card) return;
			const start = started ?? Date.parse(e.timestamp);
			const end = started === undefined && ended !== undefined ? ended : Date.now();
			if (Number.isFinite(start) && Number.isFinite(end)) return { start, end, card, actions: actionCounts(calls) };
			return;
		}
		if (e.message.role === "assistant") for (const b of e.message.content) if (b.type === "toolCall") calls.push(b);
		if (e.message.role === "toolResult") tools++;
		if (ended === undefined && (e.message.role === "assistant" || e.message.role === "toolResult")) {
			ended = Date.parse(e.timestamp);
			if (e.message.role === "assistant") answer = e.message;
		}
	}
}

export default function recap(pi: ExtensionAPI) {
	const key = "agent-recap";
	let started: number | undefined;
	function show(ctx: ExtensionContext, aborted = false) {
		if (ctx.mode !== "tui") return;
		const run = lastRun(ctx, started, aborted);
		started = undefined;
		if (!run) return ctx.ui.setWidget(key, undefined);
		ctx.ui.setWidget(key, (_tui, theme) => ({
			invalidate() {},
			render: width => render(theme, width, run.start, run.end, run.card, run.actions),
		}), { placement: "afterTranscript" });
	}
	pi.on("session_start", (_, ctx) => { started = undefined; show(ctx); });
	pi.on("session_tree", (_, ctx) => show(ctx));
	pi.on("agent_start", (_, ctx) => {
		if (ctx.mode !== "tui") return;
		started ??= Date.now(); // A retry can restart the agent loop before the run settles.
		ctx.ui.setWidget(key, undefined);
	});
	pi.on("agent_settled", ({ aborted }, ctx) => show(ctx, aborted));
}
