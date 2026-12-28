// One delegated run on Pi Durable, in its own process: `node worker.mjs <dir>`.
// <dir>/job.json is the task, session.sqlite the conversation, result.json the outcome. Run it again
// after a crash and it continues: same directory, same turn, no message sent twice.
// Models and credentials are the Agent's own ModelRuntime, so there is one login and one refresh lock.
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { DEFAULT_TIMEOUT_S, quietEnv, userEnv } from "./boundary.mjs";
import { budgetRefusal, timeRefusal } from "./exit-reason.mjs";
import { harnessPrompt } from "./harness-prompt.mjs";
import { meterLine } from "./meter-line.mjs";

const dir = process.argv[2];
const job = JSON.parse(readFileSync(join(dir, "job.json"), "utf8"));
const write = (name, data) => { writeFileSync(join(dir, `${name}.tmp`), JSON.stringify(data), { mode: 0o600 }); renameSync(join(dir, `${name}.tmp`), join(dir, name)); };

// Pi Durable has no lock between processes. The kernel drops this one when its owner dies.
const owner = new DatabaseSync(join(dir, "owner.sqlite"));
try { owner.exec("BEGIN EXCLUSIVE"); } catch { process.exit(75); }

// A killed worker leaves its command running. Stop it before the model hears "interrupted" and repeats it.
const running = join(dir, "running");
mkdirSync(running, { recursive: true });
for (const file of readdirSync(running).map(name => join(running, name))) {
	const pid = Number(readFileSync(file, "utf8"));
	let birth = "";
	try { birth = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim(); } catch {} // leader gone: only its group is left
	if (pid > 1 && (!birth || Math.abs(Date.parse(birth) - statSync(file).mtimeMs) < 3000)) try { process.kill(-pid, "SIGKILL"); } catch {}
	rmSync(file, { force: true });
}

const load = path => import(pathToFileURL(join(process.env.AGENT_PI_ROOT ?? "", path)).href);
const pi = path => load(`node_modules/@earendil-works/${path}`);
const [{ ModelRuntime }, D, { createBashTool, createEditTool, createReadTool, createWriteTool }, { NodeExecutionEnv }, { openNodeSqliteStorage }, { createCodemodeExtension }, { CodemodeSandbox }, { BACKGROUND_CONTEXT: C }] = await Promise.all([
	load("dist/core/model-runtime.js"), pi("pi-durable/dist/index.js"), pi("pi-durable/dist/tools/index.js"), pi("pi-durable/dist/env/node.js"),
	pi("pi-durable/dist/storage/sqlite/node.js"), pi("pi-durable/dist/codemode/index.js"), pi("pi-codemode/dist/index.js"), pi("chord/dist/context/index.js"),
]);

// static-ok: home-at-load a worker is its own process: its environment is final before it loads
const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".agent");
const read = name => { try { return readFileSync(join(agentDir, name), "utf8").replace(/^\uFEFF/, ""); } catch { return ""; } };
const settings = JSON.parse(read("settings.json") || "{}");
const quote = text => `'${text.replaceAll("'", "'\\''")}'`;
const shell = createBashTool({
	commandPrefix: settings.shellCommandPrefix,
	prepare: (execution, api) => { execution.command = `echo $$ > ${quote(join(running, String(api.taskId)))}\n${execution.command}`; },
});
const bash = { ...shell, execute: async (args, api, context) => {
	try { return await shell.execute({ ...args, timeout: args.timeout ?? DEFAULT_TIMEOUT_S }, api, context); }
	finally { rmSync(join(running, String(api.taskId)), { force: true }); }
} };

// The meter and the host's limits, as in meter.ts: one line of facts per turn, one refusal, then the run ends.
const minutes = () => (Date.now() - job.startedAt) / 60_000;
const { budget, timeLimit } = job; // stored, so a restarted run keeps them
const usage = async () => {
	const { models, tools } = await harness.usage(C), sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	for (const u of [...Object.values(models), ...Object.values(tools)]) {
		for (const k of Object.keys(sum)) if (k !== "cost") sum[k] += u[k] ?? 0;
		for (const k of Object.keys(sum.cost)) sum.cost[k] += u.cost?.[k] ?? 0;
	}
	for (const k of Object.keys(sum)) if (k !== "cost") sum[k] -= job.base?.[k] ?? 0;
	for (const k of Object.keys(sum.cost)) sum.cost[k] -= job.base?.cost[k] ?? 0;
	return sum;
};
let last, limit, turn = 0, metered = 0;
const meter = D.defineExtension({
	name: "agent",
	tools: [createReadTool(), createWriteTool(), createEditTool(), bash].filter(tool => job.tools.includes(tool.name)),
	hooks: [
		D.hook(D.GenerationTask, { afterResponse: message => { last = message; turn++; } }),
		D.hook(D.ToolTask, {
			beforeTool: async () => {
				const spent = budget && (await usage()).cost.total >= budget, late = timeLimit && minutes() >= timeLimit;
				if (!spent && !late) return;
				if (limit) void root.abort(C);
				limit = spent ? "budget" : "time-limit";
				return { block: spent ? budgetRefusal(budget) : timeRefusal(timeLimit) };
			},
			afterTool: async (call, result) => {
				if (call.parent || metered === turn) return;
				metered = turn;
				const u = await usage(), l = last?.usage;
				const text = meterLine({ turn, context: l && l.input + l.cacheRead + l.cacheWrite + l.output, input: u.input + u.cacheRead + u.cacheWrite, cached: u.cacheRead, output: u.output, cost: u.cost.total, minutes: minutes(), budget, timeLimit });
				return { ...result, output: [...(result.output ?? []), { type: "text", text }] };
			},
		}),
	],
});

const registry = D.createRegistry();
registry.install(meter);
if (job.tools.includes("codemode")) registry.install(createCodemodeExtension({ sandbox: new CodemodeSandbox() }));
const harness = await D.Harness.open(await openNodeSqliteStorage(join(dir, "session.sqlite")), {
	models: await ModelRuntime.create(),
	registry,
	env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? job.cwd, shellPath: settings.shellPath?.replace(/^~(?=\/)/, homedir()), shellEnv: { ...quietEnv(userEnv(process.env)), AGENT_WORKTREES: join(agentDir, "worktrees") } }),
}, C);
const [provider, ...id] = job.model.split("/");
const agent = { model: { provider, modelId: id.join("/") }, thinkingLevel: job.reasoning, cwd: job.cwd, instructions: harnessPrompt(read("SYSTEM.md")) };
const root = await harness.root(C, { agent });
if (!job.base) { await root.configure(agent, C); job.base = await usage(); write("job.json", job); }

const stop = () => void root.abort(C);
process.on("SIGTERM", stop);
// A run nobody will come back for ends with its parent.
if (job.parent) setInterval(() => { try { process.kill(job.parent, 0); } catch { stop(); } }, 2000).unref();

const submission = await root.submit({ type: "input", requestId: `turn-${job.turn}`, content: job.images?.length ? [{ type: "text", text: job.message }, ...job.images] : job.message }, C);
harness.resume();
const settled = await submission.wait(C);
const answer = settled.status === "done" ? await root.commit(tx => tx.entry(D.AssistantEntry, settled.answer), C) : undefined;
const message = answer?.model?.[0] ?? last;
const reason = limit ?? (message?.stopReason === "length" ? "length" : settled.status === "done" ? "done" : settled.reason === "aborted" ? "aborted" : "error");
write("result.json", {
	turn: job.turn, exit: reason, usage: await usage(), truncated: message?.stopReason === "length",
	text: message?.content.filter(b => b.type === "text").map(b => b.text).join("\n") ?? "",
	...(["error", "aborted"].includes(reason) ? { error: settled.detail ?? message?.errorMessage ?? `Run ended: ${settled.reason}` } : {}),
});
await harness.close(C);
process.exit(0);
