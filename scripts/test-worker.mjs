#!/usr/bin/env node
// Delegated runs on Pi Durable: they survive a kill, repeat no command, respect limits and return to their session.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeAnthropic } from "./lib/fake-anthropic.mjs";
import { findTestPiRoot } from "./lib/test-pi-root.mjs";

process.env.AGENT_PI_ROOT = findTestPiRoot();
if (process.platform === "win32" || !existsSync(join(process.env.AGENT_PI_ROOT, "node_modules/@earendil-works/pi-durable"))) {
	console.log("worker: SKIPPED, this Pi release has no pi-durable");
	process.exit(0);
}
const temp = mkdtempSync(join(tmpdir(), "agent worker-"));
for (const k of ["AGENT_LTS_SANDBOX", "MM_RESOURCE_GOVERNOR", "AGENT_WORKER", "ANTHROPIC_API_KEY"]) delete process.env[k];
process.env.PI_CODING_AGENT_DIR = join(temp, "agent");
mkdirSync(process.env.PI_CODING_AGENT_DIR);
const { durable, orphans, runWorker, workersDir } = await import("../agent/extensions/agent/lib/run-worker.mjs");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (ok, what) => { for (let i = 0; i < 200; i++) { if (ok()) return; await sleep(50); } assert.fail(`timeout: ${what}`); };
const servers = [];
const model = async script => {
	const fake = await startFakeAnthropic(script);
	servers.push(fake);
	writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "models.json"), JSON.stringify({ providers: { fake: { baseUrl: fake.baseUrl, api: "anthropic-messages", apiKey: "x", models: [{ id: "m", contextWindow: 200000, maxTokens: 1000, cost: { input: 1e5, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } }));
	return fake;
};
const tools = ["read", "write", "edit", "bash", "codemode"];
const job = (cwd, more) => ({ turn: 1, model: "fake/m", reasoning: "off", tools, cwd, message: "go", parent: process.pid, ...more });
const place = name => { const cwd = join(temp, name); mkdirSync(cwd); return { cwd, dir: join(workersDir(), name) }; };
const workerPid = dir => execFileSync("ps", ["-Ao", "pid=,command="], { encoding: "utf8" }).split("\n").find(l => l.includes("worker.mjs") && l.includes(dir))?.trim().split(" ")[0];
const slow = { tool: { name: "bash", input: { command: "echo start >> log; sleep 3; echo end >> log" } } };
const lines = cwd => readFileSync(join(cwd, "log"), "utf8").trim().split("\n");

try {
	assert.equal(durable(), true);

	// Killed in the middle of a command: the leftover command dies, the model hears about it, the run finishes.
	{
		const { cwd, dir } = place("crash");
		const fake = await model([slow, { tool: { name: "bash", input: { command: "echo second >> log" } } }, { text: "finished" }]);
		const run = runWorker({ dir, job: job(cwd) });
		await until(() => existsSync(join(cwd, "log")), "command started");
		process.kill(Number(workerPid(dir)), "SIGKILL");
		const r = await run;
		assert.deepEqual([r.exit, r.text, r.error], ["done", "finished", undefined]);
		await sleep(3200);
		assert.deepEqual(lines(cwd), ["start", "second"], "the interrupted command must not finish behind the new one");
		assert.match(JSON.stringify(fake.requests[1].payload.messages), /interrupted and may have partially run/);
		assert.doesNotMatch(JSON.stringify(fake.requests[2].payload.messages), /\[harness\] turn/);
		assert.equal(fake.requests.length, 3);
		assert.equal((await runWorker({ dir, job: job(cwd) })).text, "finished", "a finished turn returns its stored answer");
		assert.equal(fake.requests.length, 3);
		// The next turn continues the same conversation.
		const next = await runWorker({ dir, job: job(cwd, { turn: 2, message: "and now?" }) });
		assert.equal(next.exit, "done");
		assert.match(JSON.stringify(fake.requests[3].payload.messages), /finished.*and now\?/);
		assert.equal(next.usage.input, 10, "usage counts this turn only");
	}

	// The system gave a leftover command's pid to another program: that one is not ours to stop.
	{
		const { cwd, dir } = place("recycled");
		await model([{ text: "fine" }]);
		const other = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
		const file = join(dir, "running", "1");
		mkdirSync(join(dir, "running"), { recursive: true });
		writeFileSync(file, String(other.pid));
		const before = new Date(Date.now() - 3_600_000);
		utimesSync(file, before, before);
		assert.equal((await runWorker({ dir, job: job(cwd) })).exit, "done");
		const alive = other.exitCode === null && other.signalCode === null;
		other.kill("SIGKILL");
		assert.ok(alive, "an unrelated process was killed");
	}

	// Cancelling stops the command; a budget lets the model answer once and then ends the run.
	{
		const { cwd, dir } = place("cancel");
		await model([slow]);
		const abort = new AbortController();
		const run = runWorker({ dir, job: job(cwd), signal: abort.signal });
		await until(() => existsSync(join(cwd, "log")), "command started");
		abort.abort();
		assert.equal((await run).exit, "aborted");
		await sleep(3200);
		assert.deepEqual(lines(cwd), ["start"]);

		const limited = place("budget");
		await model([slow, { text: "where I stopped" }]);
		const r = await runWorker({ dir: limited.dir, job: job(limited.cwd), env: { AGENT_BUDGET_USD: "0.5" } });
		assert.deepEqual([r.exit, r.text], ["budget", "where I stopped"]);
		assert.equal(existsSync(join(limited.cwd, "log")), false);
	}

	// Its parent dies. A run tied to it stops; one that belongs to a saved session goes on and is found again.
	for (const session of [undefined, "s1"]) {
		const { cwd, dir } = place(session ?? "tied");
		await model([slow, { text: "after the parent" }]);
		const code = `import { runWorker } from ${JSON.stringify(new URL("../agent/extensions/agent/lib/run-worker.mjs", import.meta.url).href)};
			await runWorker({ dir: ${JSON.stringify(dir)}, job: { ...${JSON.stringify(job(cwd))}, ${session ? 'parent: undefined, session: "s1"' : "parent: process.pid"} } });`;
		const parent = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "inherit" });
		await until(() => existsSync(join(cwd, "log")), "command started");
		parent.kill("SIGKILL");
		if (session) {
			assert.deepEqual(orphans("s1"), [dir]);
			assert.deepEqual(orphans("other"), []);
			assert.equal((await runWorker({ dir })).text, "after the parent");
			assert.deepEqual(lines(cwd), ["start", "end"], "the live worker was joined, not duplicated");
		} else {
			await until(() => existsSync(join(dir, "result.json")), "tied worker stopped");
			assert.equal(JSON.parse(readFileSync(join(dir, "result.json"), "utf8")).exit, "aborted");
		}
	}

	// codemode reaches the same tools.
	{
		const { cwd, dir } = place("codemode");
		const fake = await model([{ tool: { name: "codemode", input: { code: 'const r = await tools.bash({ command: "echo hi" }); return r.output;' } } }, { text: "ok" }]);
		assert.equal((await runWorker({ dir, job: job(cwd) })).exit, "done");
		assert.match(JSON.stringify(fake.requests[1].payload.messages.at(-1)), /hi/);
	}
	console.log("worker: ok");
} finally {
	for (const s of servers) await s.close?.();
	rmSync(temp, { recursive: true, force: true });
}
process.exit(0);
