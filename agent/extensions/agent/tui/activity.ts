/**
 * Runs of actions in the transcript.
 *
 * With tool output collapsed, each tool is one short line, and consecutive tool calls read as one
 * list with no blank lines between them: the first card of a run draws every action; the others
 * draw nothing (an empty card also skips the blank line Pi puts above each card). Text from the
 * model always ends a run. Thinking ends it while thinking blocks are visible; hidden (Ctrl+T),
 * each thinking becomes a dim `✻ …` line inside the list instead of a "Thinking..." block.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** What the transcript shows between the previous tool call and this one. */
interface Gap {
	text: boolean;
	thinking: string[];
}

const gaps = new Map<string, Gap>();
/** Tool call ids in transcript order, and each id's position. */
const order: string[] = [];
const position = new Map<string, number>();
// Members share a revision with the card that draws their run. Appending an
// action or changing its result never invalidates the rest of the transcript.
const runs = new Map<string, { version: number }>();
let revision = 0;
/** State after the last finished message; streaming updates never advance it. */
let carry: Gap = { text: true, thinking: [] };
let thinkingHiddenNow: () => boolean = () => false;

export function activityVersion(id: string) {
	thinkingHiddenNow(); // notice Ctrl+T before checking the cached lines
	return runs.get(id)?.version ?? 0;
}

export function touchActivity(id: string) {
	const run = runs.get(id);
	if (run) run.version = ++revision;
	else runs.set(id, { version: ++revision }); // renderCall can precede message_update
}

function appendAction(id: string, at: number) {
	const previous = followsTool(id) && runs.get(order[at - 1]);
	const run = previous || { version: 0 };
	run.version = ++revision;
	runs.set(id, run);
}

// Existing groups can split or join only on a visibility or gap change.
function regroup() {
	runs.clear();
	order.forEach(appendAction);
}

/** First sentence of a thinking block, for its one-line entry in the list. */
export function thinkingLine(text: string): string {
	const flat = text.replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim();
	const sentence = /^(.+?[.!?])(?:\s|$)/.exec(flat)?.[1] ?? flat;
	return sentence.length > 120 ? `${sentence.slice(0, 119)}…` : sentence;
}

/** Records the tool calls of one assistant message; returns the gap left open after it. */
export function noteAssistant(message: any, before: Gap): Gap {
	let gap: Gap = { text: before.text, thinking: [...before.thinking] };
	for (const block of Array.isArray(message?.content) ? message.content : []) {
		if (block?.type === "toolCall") {
			const id = String(block.id);
			if (!position.has(id)) { position.set(id, order.length); order.push(id); }
			const old = gaps.get(id);
			gaps.set(id, gap);
			if (!old) appendAction(id, order.length - 1);
			else if (old.text !== gap.text || old.thinking.length !== gap.thinking.length || old.thinking.some((line, i) => line !== gap.thinking[i])) regroup();
			gap = { text: false, thinking: [] };
		} else if (block?.type === "text" && block.text?.trim()) {
			gap = { text: true, thinking: [] };
		} else if (block?.type === "thinking" && block.thinking?.trim()) {
			gap = { ...gap, thinking: [...gap.thinking, thinkingLine(block.thinking)] };
		}
	}
	return gap;
}

/** True when this tool call continues the run of the call before it. */
export function followsTool(toolCallId: unknown): boolean {
	const id = String(toolCallId);
	const gap = gaps.get(id);
	if (!gap || gap.text || !((position.get(id) ?? 0) > 0)) return false;
	return gap.thinking.length === 0 || thinkingHiddenNow();
}

/** The calls after `head` in the same run. */
export function followersOf(head: string): string[] {
	const out: string[] = [];
	const at = position.get(head) ?? -1;
	for (let i = at + 1; at >= 0 && i < order.length && followsTool(order[i]); i++) out.push(order[i]);
	return out;
}

/** Thinking lines to show above this call inside the list (only while thinking is hidden). */
export function thinkingBefore(toolCallId: unknown): string[] {
	if (!thinkingHiddenNow()) return [];
	return gaps.get(String(toolCallId))?.thinking ?? [];
}

/** Forget everything; `hidden` says whether thinking blocks are hidden (tests pass their own). */
export function resetActivity(hidden?: () => boolean) {
	gaps.clear();
	order.length = 0;
	position.clear();
	carry = { text: true, thinking: [] };
	if (hidden) thinkingHiddenNow = hidden;
	runs.clear();
}

export default function activity(pi: ExtensionAPI, onReset: () => void) {
	// Pi has no event for Ctrl+T; settings are read at most every half second.
	let checked = 0, hidden = false;
	const hiddenNow = () => {
		const now = Date.now();
		if (now - checked > 500) {
			checked = now;
			const was = hidden;
			try { hidden = pi.getSettings().hideThinkingBlock === true; } catch { hidden = false; }
			if (hidden !== was) regroup();
		}
		return hidden;
	};
	pi.on("session_start", (_event, ctx) => {
		resetActivity(hiddenNow);
		onReset();
		// Hidden thinking lives in the list; Pi's own "Thinking..." label would split it.
		if (ctx.mode === "tui") ctx.ui.setHiddenThinkingLabel("");
		try {
			for (const entry of ctx.sessionManager.getBranch() as any[]) {
				if (entry.type === "message" && entry.message?.role === "assistant") carry = noteAssistant(entry.message, carry);
				else if ((entry.type === "message" && entry.message?.role !== "toolResult") || entry.type === "custom_message") carry = { text: true, thinking: [] };
			}
		} catch { /* a new session has no history */ }
	});
	pi.on("message_update", ({ message }) => {
		// Only a new card needs its gap now. Rebuilding it on every delta repeatedly
		// scans all prior thinking. message_end reconciles the final message below.
		if (message.role === "assistant" && message.content.some(block => block.type === "toolCall" && !position.has(block.id))) {
			noteAssistant(message, carry);
		}
	});
	pi.on("message_end", (event: any) => {
		if (event.message?.role === "assistant") carry = noteAssistant(event.message, carry);
		else if (event.message?.role !== "toolResult") carry = { text: true, thinking: [] };
	});
}
