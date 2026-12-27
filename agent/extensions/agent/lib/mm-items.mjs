// Megamind session binding and message formatting. The extension supplies the I/O.

const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

// A launch hint, not proof of membership. Older mm must receive the original registration.
export async function sessionSpaceHint(space, getStatus) {
	if (!space || !/^[a-z0-9-]{1,40}:[a-z0-9]{15}$/.test(space)) return;
	const status = await getStatus().catch(() => undefined);
	if (Array.isArray(status?.features) && status.features.includes("space_sessions_v1")) return { space };
}

/** Hub item (read through mm) -> labelled message, or undefined for items the model never sees. */
export function hubMessage(raw, company) {
	if (!raw || typeof raw !== "object") return undefined;
	const kind = str(raw.kind) ?? "message";
	if (kind === "control") return undefined;
	const id = str(raw.id) ?? str(raw.message_id);
	if (!id) return undefined;
	const from = raw.from && typeof raw.from === "object" ? raw.from : {};
	const person = str(raw.from_owner_name) ?? str(raw.author_name) ?? str(from.handle);
	const agent = str(raw.from_label) ?? str(raw.author_label) ?? str(from.label);
	const authorKind = str(raw.author_kind) ?? str(from.kind) ?? (agent ? "agent" : "person");
	const session = str(raw.from_session) ?? str(raw.author_session) ?? str(from.session_id);
	const project = str(raw.project_id) ?? str(raw.repo) ?? str(raw.project);
	const ask = raw.ask && typeof raw.ask === "object" ? raw.ask : {};
	const title = str(raw.title) ?? str(ask.title);
	const status = str(raw.status) ?? str(ask.status);
	const what = kind === "request" ? "request" : kind === "request_update" ? "request update" : kind === "channel" || raw.chat_kind === "channel" ? "channel message" : "message";
	const who = authorKind === "human" || authorKind === "person"
		? (person ?? "a person") + (agent ? " (through agent " + agent + ")" : "") + " [person]"
		: (agent ?? "an agent") + (person ? " (agent of " + person + ")" : "") + " [agent]";
	// mm builds the label once (mm >= 0.3: raw.label); the rest only serves an older mm.
	let label = str(raw.label);
	if (!label) {
		const parts = ["[megamind] " + what + " from " + who, "company " + company];
		if (project) parts.push("project " + project);
		if (session) parts.push("from session " + session);
		if (kind === "request") parts.push("reply awaited" + (title ? ": " + title : "") + " (reply with id " + id + ")");
		else if (kind === "request_update") parts.push("your request " + (str(raw.request) ?? id) + (status ? " is " + status : "") + (title ? ": " + title : ""));
		else if (str(raw.reply_to)) parts.push("in reply to " + str(raw.reply_to));
		parts.push("id " + id);
		label = parts.join(" · ");
	}
	const files = Array.isArray(raw.attachments) ? raw.attachments.map((a) => str(a?.name)).filter(Boolean) : [];
	const body = [str(raw.body), str(raw.result) && "Result: " + str(raw.result), files.length ? "Attachments (download with the fetch tool): " + files.join(", ") : undefined].filter(Boolean).join("\n\n");
	return {
		key: "hub:" + company + ":" + kind + ":" + id + ":" + (raw.version ?? status ?? 0),
		text: label + "\n\n" + (body || "(no text)"),
		wake: raw.wake !== false,
		interrupt: raw.steer?.mode === "interrupt",
	};
}

/** Local item (another session on this computer) -> labelled message; controls are handled by the caller. */
export function localMessage(raw) {
	if (!raw || typeof raw !== "object" || raw.control) return undefined;
	const id = str(raw.id);
	if (!id) return undefined;
	if (str(raw.label)) return { key: "local:" + id, text: str(raw.label) + "\n\n" + (str(raw.body) ?? "(no text)"), wake: true, interrupt: raw.steer?.mode === "interrupt" };
	const label = ["[megamind] local message from session " + (str(raw.from_label) ?? "?") + " (" + (str(raw.from_harness) ?? "agent") + ", " + (str(raw.from_session_id) ?? "?") + ") [agent, this computer]"];
	if (raw.ask) label.push("reply awaited (local_send with reply_to " + id + ")");
	else if (str(raw.reply_to)) label.push("in reply to " + str(raw.reply_to));
	label.push("id " + id);
	return {
		key: "local:" + id,
		text: label.join(" · ") + "\n\n" + (str(raw.body) ?? "(no text)"),
		wake: true,
		interrupt: raw.steer?.mode === "interrupt",
	};
}

/** The latest conversation text, newest last, within max characters. Redacted before it is cut. */
export function transcriptText(messages, max, redact = (t) => t) {
	const parts = [];
	for (const m of messages) {
		if (m?.role !== "user" && m?.role !== "assistant") continue;
		const text = typeof m.content === "string" ? m.content
			: Array.isArray(m.content) ? m.content.filter((c) => c?.type === "text").map((c) => c.text).join("\n") : "";
		if (text.trim()) parts.push(m.role + ": " + redact(text.trim()));
	}
	const all = parts.join("\n\n");
	return all.length > max ? all.slice(all.length - max) : all;
}

/** The transcript snapshot mm keeps for this session (PUT /v1/sessions/{id}/transcript): the last 20
 *  user and assistant turns. mm with transcript_whole_turns_v1 takes `whole` turns, 24,000 code points
 *  each and 48,000 in all, and refuses a larger snapshot; older mm takes the last 400 of each. */
export function transcriptTurns(entries, redact = (t) => t, whole = false) {
	const turns = [];
	let left = 48_000;
	for (let i = entries.length - 1; i >= 0 && turns.length < 20; i--) {
		const e = entries[i], m = e?.message;
		if (m?.role !== "user" && m?.role !== "assistant") continue;
		const text = typeof m.content === "string" ? m.content
			: Array.isArray(m.content) ? m.content.filter((c) => c?.type === "text").map((c) => c.text).join("\n") : "";
		if (!text.trim()) continue;
		const all = [...redact(text.trim())];
		const points = whole ? all.slice(0, 24_000) : all.slice(-400);
		if ((left -= points.length) < 0) break;
		turns.unshift({ role: m.role, at: new Date(e.timestamp ?? m.timestamp ?? Date.now()).toISOString(), text: points.join("") });
	}
	return turns;
}

/** How the last run ended and its last message. An error without text says why. */
export function finalAnswer(entries, aborted, redact = (t) => t) {
	let outcome = aborted ? "interrupted" : "ended", text = "", last = true;
	for (let i = entries.length - 1; i >= 0 && !text; i--) {
		const m = entries[i]?.message;
		if (entries[i]?.type === "custom_message" || m?.role === "user") break; // an older answer is not this one's
		if (m?.role !== "assistant") continue;
		text = (Array.isArray(m.content) ? m.content.filter((c) => c?.type === "text").map((c) => c.text).join("\n") : String(m.content ?? "")).trim();
		if (last && m.stopReason === "error" && !aborted) { outcome = "error"; text ||= m.errorMessage ?? ""; }
		last = false;
	}
	return { outcome, text: redact(text).slice(0, 64_000) }; // far above what mm keeps, below what it accepts
}

/** mm 0.3 delivers local and hub items through one door, labelled by mm. */
/** mm >= 0.6 binds an MCP connection to its session (`/mcp?session=`): the tools take no session_id. */
export function bindsSession(version) {
	const [major = 0, minor = 0] = String(version ?? "").replace(/^v/, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
	return major > 0 || minor >= 6;
}

export function hasDeliveries(version) {
	const [major = 0, minor = 0] = String(version ?? "").replace(/^v/, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
	return major > 0 || minor >= 3;
}
