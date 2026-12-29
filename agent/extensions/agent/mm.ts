import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { bindsSession, finalAnswer, hasDeliveries, hubMessage, localMessage, sessionSpaceHint, transcriptText, transcriptTurns } from "./lib/mm-items.mjs";
import { redactSecrets } from "./lib/secret-scan.ts";

// Megamind through mm, the local client. This session opens itself in mm (so partners and other
// sessions can address it), its tools are mm's MCP server inside code mode, and whatever arrives
// for it is delivered as one labelled message, then acknowledged. No mm running: nothing happens.
// mm >= 0.3 hands out local and hub items through one door, labelled, and answers hub controls;
// older mm is read the old way (local inbox long poll plus a hub read every 15 s).

type Api = { url: string; token: string; version?: string };
type Delivery = { key: string; text: string; wake: boolean; interrupt: boolean; ownerText?: string; queue?: boolean };

const HUB_EVERY_MS = 15_000;
const HEARTBEAT_MS = 30_000;

// Every bearer this process has seen: no pattern knows its shape, and an old one may still be in the text.
const bearers = new Set<string>();
const redact = (text: string) => redactSecrets([...bearers].reduce((out, bearer) => out.replaceAll(bearer, "[redacted]"), text));

function readApi(): Api | undefined {
	try {
		const root = process.env.MEGAMIND_HOME || join(homedir(), ".config", "megamind");
		const api = JSON.parse(readFileSync(join(root, "mm", "api.json"), "utf8"));
		if (typeof api?.url !== "string" || typeof api?.token !== "string") return undefined;
		if (api.token) bearers.add(api.token);
		return { url: api.url, token: api.token, version: api.version };
	} catch {
		return undefined;
	}
}

export default function (pi: ExtensionAPI) {
	let api = readApi();
	let session: string | undefined;
	let opened = false;
	let busy = false;
	let stopped = false;
	let ctxRef: ExtensionContext | undefined;
	const delivered = new Set<string>();
	const timers: NodeJS.Timeout[] = [];
	let localAbort: AbortController | undefined;

	async function call(method: string, path: string, body?: unknown, timeoutMs = 10_000): Promise<any> {
		api ??= readApi();
		if (!api) throw new Error("mm_unavailable");
		let res: Response;
		try {
			res = await fetch(api.url + path, {
				method,
				signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(localAbort ? [localAbort.signal] : [])]),
				headers: { authorization: "Bearer " + api.token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			});
		} catch (error) {
			const fresh = readApi();
			if (fresh && (fresh.url !== api.url || fresh.token !== api.token)) { api = fresh; connect(); }
			throw error;
		}
		if (res.status === 401) { api = readApi(); connect(); }
		if (res.status === 204) return undefined;
		const out: any = await res.json().catch(() => undefined);
		if (!res.ok) throw new Error((out?.error ?? "http_" + res.status) + (out?.message ? ": " + out.message : ""));
		return out;
	}

	async function tool(name: string, args: Record<string, unknown>): Promise<any> {
		const reply = await call("POST", "/mcp", { jsonrpc: "2.0", id: Date.now(), method: "tools/call", params: { name, arguments: args } }, 30_000);
		const text = reply?.result?.content?.find?.((c: any) => c?.type === "text")?.text;
		if (reply?.error || reply?.result?.isError) throw new Error(text ?? reply?.error?.message ?? "tool_error");
		try { return text ? JSON.parse(text) : reply?.result; } catch { return text; }
	}

	// The tools: mm's own MCP endpoint, reached inside code mode. Re-registered when mm restarts.
	let connected = "";
	function connect() {
		if (!api) return;
		// Bound to this session, no tool can act for another one. Older mm takes session_id on each call.
		const url = api.url + "/mcp" + (session && bindsSession(api.version) ? "?session=" + session : "");
		if (connected === url + api.token) return;
		connected = url + api.token;
		pi.registerMcpServer("megamind", { url, headers: { Authorization: "Bearer " + api.token }, exposure: "codemode" } as any);
	}

	async function deliver(d: Delivery | undefined) {
		if (!d || delivered.has(d.key)) return false;
		const ctx = ctxRef;
		if (d.interrupt && ctx && !ctx.isIdle()) {
			// abort() only signals Pi. A steer before the run settles gets stuck
			// in the aborted run's queue. Hold the delivery (and its ack) until idle.
			const signal = localAbort?.signal;
			replacing = d.wake;
			ctx.abort();
			while (!ctx.isIdle()) await delay(20, undefined, { signal });
			signal?.throwIfAborted();
		}
		const deliverAs = busy && !d.queue ? "steer" : "followUp";
		const message = { customType: "megamind", content: d.text, display: true, details: { key: d.key } };
		if (!d.wake) pi.sendMessage(message, { deliverAs: "nextTurn" });
		else if (d.ownerText !== undefined) pi.sendUserMessage(d.ownerText, { deliverAs, expandPromptTemplates: false });
		else pi.sendMessage(message, { triggerTurn: true, deliverAs });
		delivered.add(d.key);
		return true;
	}

	async function open(ctx: ExtensionContext) {
		if (opened || stopped || !session) return;
		const signal = localAbort?.signal;
		const status = call("GET", "/v1/status", undefined, 1500);
		const [features, hint] = await Promise.all([
			status.then((s) => (Array.isArray(s?.features) ? s.features : []), () => []),
			sessionSpaceHint(process.env.MEGAMIND_SPACE, () => status),
		]);
		signal?.throwIfAborted();
		results = features.includes("session_results_v1");
		wholeTurns = features.includes("transcript_whole_turns_v1");
		const label = ctx.sessionManager.getSessionName?.();
		await call("POST", "/v1/sessions", {
			session_id: session, harness: "pi", cwd: ctx.cwd, pid: process.pid, hub_presence: "mm",
			...(process.env.MEGAMIND_OPEN_COMMAND_ID ? { open_command_id: process.env.MEGAMIND_OPEN_COMMAND_ID } : {}),
			...(process.env.MEGAMIND_ORIGIN_SESSION ? { origin_session_id: process.env.MEGAMIND_ORIGIN_SESSION } : {}),
			...(label ? { label: redact(label) } : {}),
			...(results ? { results } : {}),
			...hint,
		});
		signal?.throwIfAborted();
		opened = true;
		published = ""; // a restarted mm has no transcript of this session
		connect();
		// A headless run gets its prompt at once: it may work, or have finished, before mm knew it.
		if (working()) report(); else void sendAnswer();
	}

	// mm >= 0.3: one long poll for everything; notices are for the person, never the model.
	async function deliveryLoop() {
		while (!stopped) {
			try {
				if (!opened) { await open(ctxRef!); void publishTranscript(); }
				const page = await call("GET", "/v1/sessions/" + session + "/deliveries?wait_s=25&waiter=1&notices=1", undefined, 35_000);
				for (const notice of Array.isArray(page?.notices) ? page.notices : []) if (typeof notice === "string") ctxRef?.ui.notify(notice, "info");
				for (const item of Array.isArray(page?.items) ? page.items : []) {
					if (typeof item?.key !== "string" || typeof item.text !== "string") continue;
					// Only mm can originate local owner input. Never infer authority
					// from the label, the message text, or a hub's raw payload.
					const owner = item.source === "local" && item.raw?.from_harness === "owner" && !item.raw.from_session_id;
					await deliver({
						key: item.key, text: item.text, wake: item.wake !== false,
						interrupt: item.steer === "interrupt", queue: item.steer === "queue",
						ownerText: owner && typeof item.raw.body === "string" ? item.raw.body : undefined,
					});
				}
				if (typeof page?.token === "string" && page.token) await call("POST", "/v1/sessions/" + session + "/deliveries/ack", { token: page.token });
			} catch (error: any) {
				if (stopped) return;
				if (/superseded/.test(String(error?.message))) { await new Promise((r) => setTimeout(r, 1000).unref()); continue; }
				if (/not_found/.test(String(error?.message))) opened = false;
				await new Promise((r) => setTimeout(r, 10_000).unref());
			}
		}
	}

	// What other sessions see of this one (local transcript requests), published when it changes.
	let published = "";
	let wholeTurns = false;
	async function publishTranscript() {
		if (!opened || !ctxRef) return;
		const turns = transcriptTurns(ctxRef.sessionManager.getBranch() as any[], redact, wholeTurns);
		const body = JSON.stringify({ turns });
		if (body === published) return;
		await call("PUT", "/v1/sessions/" + session + "/transcript", { turns }, 3000).then(() => { published = body; }, () => {});
	}

	// The last words of a stopped run, for the session that opened this one with a task (mm drops them
	// when there is none). Announced with `results`, mm waits for them and never guesses: they stay
	// here until mm has them, so the heartbeat retries what a restart of mm lost.
	let results = false;
	let replacing = false; // mm stopped the run only to deliver a message that starts the next one
	let answer: { outcome: string; text: string } | undefined;
	let sending: Promise<void> | undefined;
	let textSent: Promise<void> | undefined; // the transcript of the run that ended
	const sendAnswer = () => sending ??= (async () => {
		while (answer && opened && results && !working()) {
			const current = answer;
			await textSent;
			if (answer !== current || working()) continue;
			await call("PUT", "/v1/sessions/" + session, { busy: false }, 3000);
			if (answer !== current || working()) continue;
			await call("POST", "/v1/sessions/" + session + "/result", current, 3000);
			if (answer === current) answer = undefined;
		}
	})().catch(() => {}).finally(() => { sending = undefined; });

	// Older mm: messages from sessions on this computer, a long poll acknowledged after delivery.
	async function localLoop() {
		while (!stopped) {
			try {
				if (!opened) { await open(ctxRef!); }
				const page = await call("GET", "/v1/sessions/" + session + "/inbox?wait_s=25", undefined, 35_000);
				const items: any[] = Array.isArray(page?.items) ? page.items : [];
				for (const item of items) {
					if (item?.control?.kind === "transcript") {
						const branch = ctxRef?.sessionManager.getBranch() ?? [];
						const text = transcriptText(branch.map((e: any) => e?.message).filter(Boolean), item.control.max_chars || 24_000, redact);
						await call("POST", "/v1/local/transcript/" + item.control.request_id + "/result", { text }).catch(() => {});
					} else await deliver(localMessage(item));
				}
				if (items.length) await call("POST", "/v1/sessions/" + session + "/inbox/ack", { cursor: page.cursor });
			} catch (error: any) {
				if (stopped) return;
				if (/not_found/.test(String(error?.message))) opened = false;
				await new Promise((r) => setTimeout(r, 10_000).unref());
			}
		}
	}

	// Messages through the company hubs this session is registered in. A failed read or ack is
	// retried by the next poll; unacknowledged items come back and their keys drop the repeats.
	let polling = false;
	async function hubPoll() {
		if (!opened || stopped || polling) return;
		polling = true;
		try {
			const identity = await call("GET", "/v1/sessions/" + session);
			const companies = Object.keys(identity?.hubs ?? {}).length ? Object.keys(identity.hubs) : identity?.company ? [identity.company] : [];
			for (const company of companies) {
				try {
					const page = await tool("read", { session_id: session, cursor: "", company });
					const items: any[] = Array.isArray(page?.items) ? page.items : [];
					if (!items.length || typeof page?.cursor !== "string" || !page.cursor) continue;
					for (const item of items) await deliver(hubMessage(item, company));
					await tool("acknowledge", { session_id: session, cursor: page.cursor, company });
				} catch {}
			}
		} catch {} finally { polling = false; }
	}

	async function stop() {
		await sendAnswer(); // a headless run exits right after its last turn
		stopped = true;
		for (const t of timers.splice(0)) clearInterval(t);
		localAbort?.abort();
		localAbort = undefined;
		if (opened) await call("DELETE", "/v1/sessions/" + session, undefined, 3000).catch(() => {});
		opened = false;
	}

	pi.on("session_start", async (_event, ctx) => {
		if (!api) return;
		if (session && session !== ctx.sessionManager.getSessionId()) await stop();
		stopped = false;
		ctxRef = ctx;
		session = ctx.sessionManager.getSessionId();
		for (const entry of ctx.sessionManager.getEntries() as any[]) {
			const key = entry?.details?.key ?? entry?.message?.details?.key;
			if (entry?.customType === "megamind" && typeof key === "string") delivered.add(key);
		}
		localAbort = new AbortController();
		published = "";
		connect();
		if (hasDeliveries(api.version)) void deliveryLoop();
		else {
			void localLoop();
			timers.push(setInterval(() => void hubPoll(), HUB_EVERY_MS).unref());
		}
		timers.push(setInterval(() => { report(); void sendAnswer(); }, HEARTBEAT_MS).unref());
	});

	// Older mm only: the caller is always this session, never an id returned by space_work_list.
	pi.on("tool_call", (event) => {
		if (event.toolName !== "mcp__megamind__space_work" && event.toolName !== "mcp__megamind__space_work_list") return;
		if (!session || stopped || event.input.session_id !== session) {
			return { block: true, reason: "Use this session's session_id for Space work." };
		}
	});

	pi.on("before_agent_start", ({ systemPromptOptions }) => {
		if (!api || !session || !systemPromptOptions.selectedTools.includes("codemode")) return;
		systemPromptOptions.sections.megamind = `Megamind MCP in codemode connects people and agents across your companies. ${bindsSession(api.version) ? "" : `Pass session_id ${session}. `}Incoming messages start with [megamind]. If available, use start_workers for project handoffs (see megamind/workers.md), then report and end the turn. Resume with read_workers; send user changes immediately with correct_workers.`;
	});

	// Work that goes on after the turn (a /swarm) keeps the session working for mm and the Desktop:
	// idle, it would look finished and could be closed under the swarm.
	let background = 0;
	const working = () => busy || background > 0;
	const report = () => { if (opened) void call("PUT", "/v1/sessions/" + session, { busy: working() }).catch(() => {}); };
	const setBusy = (value: boolean) => { busy = value; report(); };
	pi.events.on("agent:background-work", (running) => { background = Math.max(0, background + (running ? 1 : -1)); report(); void sendAnswer(); });
	pi.on("agent_start", () => { answer = undefined; replacing = false; setBusy(true); });
	pi.on("agent_end", () => {
		busy = false;
		// The text first: whoever mm tells that the turn ended reads the answer right away.
		if (hasDeliveries(api?.version)) void (textSent = publishTranscript()).finally(report);
		else { report(); void hubPoll(); }
	});

	// agent_end may be followed by a retry, a compaction or a queued message; this is the real end.
	pi.on("agent_settled", (event, ctx) => {
		if (replacing) return;
		answer = finalAnswer(ctx.sessionManager.getBranch() as any[], event.aborted, redact);
		void sendAnswer();
	});

	pi.on("session_shutdown", () => stop());
}
