// The parent side of worker.mjs: start a delegated run, restart it if it dies, return its outcome.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("./worker.mjs", import.meta.url));
const json = path => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; } };
export const workersDir = () => join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".agent"), "workers");

// Pi Durable runs with the open shell on POSIX. The sandbox, mm's local slot and Windows keep the Pi child.
export const durable = () => process.env.AGENT_WORKER !== "pi" && process.platform !== "win32" && process.env.AGENT_LTS_SANDBOX !== "on"
	&& process.env.MM_RESOURCE_GOVERNOR !== "1" && existsSync(join(process.env.AGENT_PI_ROOT ?? "", "node_modules/@earendil-works/pi-durable"));

/** `job` starts a turn; without it, the turn already in `dir` continues (or its stored result returns). */
/** @param {{dir: string, job?: any, env?: Record<string, string | undefined>, signal?: AbortSignal, start?: number}} options */
export async function runWorker({ dir, job, env = {}, signal, start = performance.now() }) {
	const file = join(dir, "job.json"), saved = json(file);
	if (job && saved?.turn !== job.turn) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		writeFileSync(file, JSON.stringify({ startedAt: Date.now(), budget: Number(env.AGENT_BUDGET_USD) || undefined, timeLimit: Number(env.AGENT_TIME_LIMIT_MIN) || undefined, ...job }), { mode: 0o600 });
	} else if (job && saved.parent !== job.parent) writeFileSync(file, JSON.stringify({ ...saved, parent: job.parent }), { mode: 0o600 });
	const { turn } = json(file);
	const result = () => { const r = json(join(dir, "result.json")); return r?.turn === turn ? r : undefined; };
	// Durable loads ModelRuntime and enforces limits itself. It never opens Pi's UI or extension loader.
	/** @type {NodeJS.ProcessEnv} */
	const childEnv = { ...process.env, ...env, AGENT_RUNTIME_ENABLED: "0", AGENT_CHILD: "1", AGENT_NO_DELEGATE: "1" };
	// Keep each worker's young generation small without capping its heap or overriding NODE_OPTIONS.
	const args = [worker, dir];
	if (!/--max[-_]semi[-_]space[-_]size/.test(childEnv.NODE_OPTIONS ?? "")) args.unshift("--max-semi-space-size=4");
	for (let crashes = 0; !result() && !signal?.aborted && crashes < 3;) {
		const log = openSync(join(dir, "worker.log"), "a", 0o600);
		const child = spawn(process.execPath, args, { cwd: dir, detached: true, stdio: ["ignore", log, log], env: childEnv });
		closeSync(log);
		let timer;
		const stop = () => { child.kill("SIGTERM"); timer = setTimeout(() => child.kill("SIGKILL"), 5000); };
		signal?.addEventListener("abort", stop, { once: true });
		const code = await new Promise(resolve => child.once("error", () => resolve(-1)).once("close", resolve));
		signal?.removeEventListener("abort", stop);
		clearTimeout(timer);
		// 75: another process already runs this turn. Wait for it.
		if (code === 75) await new Promise(resolve => setTimeout(resolve, 1000));
		else if (!result()) crashes++;
	}
	const r = result() ?? { exit: signal?.aborted ? "aborted" : "incomplete", text: "", truncated: false, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, error: signal?.aborted ? "Cancelled." : `Worker died three times; see ${join(dir, "worker.log")}` };
	const input = r.usage.input + r.usage.cacheRead + r.usage.cacheWrite;
	return { ...r, metrics: { totalMs: Math.round(performance.now() - start), cacheHitPct: input ? Math.round(r.usage.cacheRead * 1000 / input) / 10 : 0, costUsd: r.usage.cost.total } };
}

/** Runs this session started and never heard back from: the session closed or crashed. Older than a week, they go. */
export function orphans(session) {
	let names = [];
	try { names = readdirSync(workersDir()); } catch {}
	return names.map(name => join(workersDir(), name)).filter(dir => {
		if (statSync(dir).mtimeMs < Date.now() - 7 * 86_400_000) { rmSync(dir, { recursive: true, force: true }); return false; }
		return json(join(dir, "job.json"))?.session === session;
	});
}
