// What arrives from Megamind, turned into one labelled message for the model.
// Pure functions: the extension does the I/O, the gate tests these.

const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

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
	const label = ["[megamind] " + what + " from " + who];
	label.push("company " + company);
	if (project) label.push("project " + project);
	if (session) label.push("from session " + session);
	if (kind === "request") label.push("reply awaited" + (title ? ": " + title : "") + " (reply with id " + id + ")");
	else if (kind === "request_update") label.push("your request " + (str(raw.request) ?? id) + (status ? " is " + status : "") + (title ? ": " + title : ""));
	else if (str(raw.reply_to)) label.push("in reply to " + str(raw.reply_to));
	label.push("id " + id);
	const files = Array.isArray(raw.attachments) ? raw.attachments.map((a) => str(a?.name)).filter(Boolean) : [];
	const body = [str(raw.body), str(raw.result) && "Result: " + str(raw.result), files.length ? "Attachments (download with the fetch tool): " + files.join(", ") : undefined].filter(Boolean).join("\n\n");
	return {
		key: "hub:" + company + ":" + kind + ":" + id + ":" + (raw.version ?? status ?? 0),
		text: label.join(" · ") + "\n\n" + (body || "(no text)"),
		wake: raw.wake !== false,
		interrupt: raw.steer?.mode === "interrupt",
	};
}

/** Local item (another session on this computer) -> labelled message; controls are handled by the caller. */
export function localMessage(raw) {
	if (!raw || typeof raw !== "object" || raw.control) return undefined;
	const id = str(raw.id);
	if (!id) return undefined;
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

/** The latest conversation text, newest last, within max characters. */
export function transcriptText(messages, max) {
	const parts = [];
	for (const m of messages) {
		if (m?.role !== "user" && m?.role !== "assistant") continue;
		const text = typeof m.content === "string" ? m.content
			: Array.isArray(m.content) ? m.content.filter((c) => c?.type === "text").map((c) => c.text).join("\n") : "";
		if (text.trim()) parts.push(m.role + ": " + text.trim());
	}
	const all = parts.join("\n\n");
	return all.length > max ? all.slice(all.length - max) : all;
}
