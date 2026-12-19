import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { exitTracker } from "./exit-reason.mjs";

// RPC stream times use one monotonic clock. Count concurrent or nested tools once.
function timings(start, spawned) {
	let ready, first, toolStart, toolMs = 0, modelMs = 0, request;
	const tools = new Set();
	return {
		record(event) {
			const now = performance.now();
			if (event.type === "agent_start" || event.type === "response") ready ??= now;
			if (event.type === "message_start" && event.message.role === "assistant") request = now;
			if (event.type === "message_update" && event.assistantMessageEvent?.type?.endsWith("_delta")) first ??= now;
			if (event.type === "message_end" && event.message.role === "assistant") {
				modelMs += event.message.durationMs ?? (request === undefined ? 0 : now - request);
			}
			if (event.type === "tool_execution_start") {
				if (!tools.size) toolStart = now;
				tools.add(event.toolCallId);
			}
			if (event.type === "tool_execution_end" && tools.delete(event.toolCallId) && !tools.size) toolMs += now - toolStart;
		},
		finish(usage) {
			const input = usage.input + usage.cacheRead + usage.cacheWrite;
			const now = performance.now();
			return {
				totalMs: Math.round(now - start), startupMs: ready === undefined ? 0 : Math.round(ready - spawned),
				firstTokenMs: first === undefined ? 0 : Math.round(first - start),
				toolsMs: Math.round(toolMs + (tools.size ? now - toolStart : 0)),
				tokensPerSecond: modelMs ? Math.round(usage.output * 10_000 / modelMs) / 10 : 0,
				cacheHitPct: input ? Math.round(usage.cacheRead * 1000 / input) / 10 : 0,
				costUsd: Number(usage.cost.total.toPrecision(8)),
			};
		},
	};
}

// One prompt over Pi RPC. EOF disposes the child, including tools it started, even if
// the parent dies. Only final message events count: deltas repeat partial usage.
export async function runChild({ args, cwd, env, message, images, signal, start }) {
	signal.throwIfAborted();
	const times = timings(start, performance.now());
	const ended = exitTracker();
	const child = spawn(process.execPath, args, {
		cwd, stdio: "pipe", windowsHide: true,
		env: { ...process.env, ...env },
	});
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost };
	let started = false, settled = false, error, last, killTimer;
	const send = data => child.stdin.write(JSON.stringify(data) + "\n");
	const stop = () => {
		if (killTimer || child.exitCode !== null || child.signalCode !== null) return;
		child.stdin.end();
		killTimer = setTimeout(() => child.kill("SIGKILL"), 5000).unref();
	};
	const exit = new Promise(resolve => {
		child.once("error", err => { error = err.message; });
		child.once("close", (code, sig) => resolve(sig ?? code));
	});
	child.stdin.on("error", stop);
	child.stderr.resume();
	signal.addEventListener("abort", stop, { once: true });
	const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
	try {
		send({ type: "prompt", id: "task", message, images });
		for await (const line of lines) {
			let event;
			try { event = JSON.parse(line); } catch { continue; }
			times.record(event);
			ended.record(event);
			if (event.type === "response" && event.id === "task") {
				if (!event.success || event.data?.disposition === "handled") {
					error = event.error || "Expected an Agent task, not an extension command.";
					stop();
				} else started = true;
			} else if (event.type === "extension_ui_request" && !child.stdin.writableEnded) {
				// No terminal: never approve a permission dialog on behalf of the user.
				send({ type: "extension_ui_response", id: event.id, cancelled: true });
			} else if (event.type === "message_end") {
				const msg = event.message;
				if (msg.role === "assistant") last = msg;
				if (msg.usage && (msg.role === "assistant" || msg.role === "toolResult")) {
					for (const k of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) usage[k] += msg.usage[k] ?? 0;
					for (const k of Object.keys(cost)) cost[k] += msg.usage.cost?.[k] ?? 0;
				}
			} else if (event.type === "agent_settled" && started) {
				settled = true;
				if (event.aborted) error = "Task aborted.";
				stop();
			}
		}
		const status = await exit;
		if (signal.aborted) error = "Cancelled.";
		if (status !== 0 || !settled) error ??= `Process exited before completion (${status}).`;
		const reason = ended.reason();
		if (!["stop", "length"].includes(last?.stopReason)) error ??= last?.errorMessage || (["budget", "time-limit"].includes(reason) ? `Stopped at its ${reason === "budget" ? "budget" : "time limit"} before a final answer.` : "No final Agent response.");
		const text = last?.content.filter(b => b.type === "text").map(b => b.text).join("\n") ?? "";
		return { text, truncated: last?.stopReason === "length", exit: reason, usage, error, metrics: times.finish(usage) };
	} finally {
		signal.removeEventListener("abort", stop);
		stop();
		await exit;
		clearTimeout(killTimer);
	}
}
