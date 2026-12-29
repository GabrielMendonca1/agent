#!/usr/bin/env node
// The `agent` and `computer` tools and /swarm over a stand-in Pi that speaks RPC: what the child is given, what
// the caller hears when a child fails, crashes, answers nothing or gets a huge task, and how a swarm puts its
// agents' work together. No model, no real Pi.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire, registerHooks } from "node:module";
import { pathToFileURL } from "node:url";
import { findTestPiRoot } from "./lib/test-pi-root.mjs";

// Extensions import typebox from the Pi that loads them.
const piRoot = findTestPiRoot(), host = pathToFileURL(join(piRoot, "package.json")).href;
registerHooks({ resolve: (name, context, next) => name === "typebox" ? next(name, { ...context, parentURL: host }) : next(name, context) });

const temp = realpathSync.native(mkdtempSync(join(tmpdir(), "agent delegation-")));
const root = join(temp, "pi"), work = join(temp, "work"), log = join(temp, "log");
for (const dir of [join(root, "dist"), work, log, join(temp, "agent")]) mkdirSync(dir, { recursive: true });
writeFileSync(join(root, "dist/cli.js"), `
const { createInterface } = require("node:readline"); const { writeFileSync } = require("node:fs");
const say = event => process.stdout.write(JSON.stringify(event) + "\\n");
createInterface({ input: process.stdin }).once("line", line => {
	const { message } = JSON.parse(line), reply = message.startsWith("The user replied:");
	const kind = reply || message.includes("\\nSkill dir: ") ? "computer" : message.split(" ")[0];
	writeFileSync(${JSON.stringify(log)} + "/" + kind + ".json", JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), size: message.length, message: message.slice(0, 20000), child: process.env.AGENT_CHILD, delegate: process.env.AGENT_NO_DELEGATE }));
	if (kind === "crash") process.exit(3);
	say({ type: "response", id: "task", success: true }); say({ type: "agent_start" });
	const text = kind === "empty" ? "" : kind !== "computer" ? "answer to " + kind
		: reply ? 'Sent.\\n{"status":"done","result":"sent"}' : 'I stopped.\\n{"status":"needs_user","result":"which account?"}';
	const failed = kind === "fail" || kind === "empty";
	setTimeout(() => {
		say({ type: "message_end", message: { role: "assistant", stopReason: failed ? "error" : "stop", content: text ? [{ type: "text", text }] : [], ...(kind === "fail" ? { errorMessage: "overloaded" } : {}) } });
		say({ type: "agent_end" }); say({ type: "agent_settled" });
	}, kind === "slow" ? 300 : 0);
	process.stdin.on("end", () => process.exit(0));
});`);
Object.assign(process.env, { AGENT_WORKER: "pi", AGENT_PI_ROOT: root, PI_CODING_AGENT_DIR: join(temp, "agent") });
delete process.env.AGENT_CHILD; delete process.env.AGENT_NO_DELEGATE;

try {
	const { default: extension, childArgs, resolveModel } = await import("../agent/extensions/agent/subagents.ts");
	const load = () => {
		const tools = new Map();
		extension({ on() {}, events: { on() {}, emit() {} }, registerTool: t => tools.set(t.name, t), getActiveTools: () => ["read", "bash", "codemode", "agent"], appendEntry() {}, sendMessage() {} });
		return tools;
	};
	// Code mode is the only way the model reaches these tools: hidden, they do not exist for it.
	assert.deepEqual([...load().values()].map(t => [t.name, t.exposure]), [["agent", "codemode"], ["computer", "codemode"]]);
	const model = (provider, id) => ({ provider, id, input: ["text"], reasoning: true });
	const available = [model("anthropic", "claude-opus-5-5"), model("anthropic", "claude-opus-5-6"), model("openai", "gpt-5.5"), model("other", "claude-opus-5-6")];
	const ctx = { cwd: work, hasUI: false, model: available[0], modelRegistry: { getAvailable: () => available }, sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined } };
	const run = (prompt, more = {}, at = ctx) => load().get("agent").execute("call", { prompt, ...more }, undefined, undefined, at);
	const seen = kind => JSON.parse(readFileSync(join(log, kind + ".json"), "utf8"));

	// The child runs Pi's own CLI in the caller's directory, marked so that it cannot delegate again.
	const link = join(temp, "link");
	symlinkSync(work, link, process.platform === "win32" ? "junction" : "dir");
	assert.equal((await run("plain task", {}, { ...ctx, cwd: link })).structuredContent.text, "answer to plain");
	assert.equal(realpathSync.native(seen("plain").cwd), work);
	assert.deepEqual([seen("plain").child, seen("plain").delegate], ["1", "1"]);
	assert.ok(!seen("plain").args.includes("agent") && seen("plain").args.at(-1) === "read,bash,codemode");
	for (const key of ["AGENT_CHILD", "AGENT_NO_DELEGATE"]) {
		process.env[key] = "1";
		assert.equal(load().size, 0, `${key} still offers delegation`);
		delete process.env[key];
	}

	// The cached prefix cannot depend on where or when the child runs.
	const args = childArgs(root, "p/m", "low", ["read", "bash"]);
	assert.equal(args[0], join(root, "dist/cli.js"));
	assert.deepEqual(args, childArgs(root, "p/m", "low", ["read", "bash"]));
	assert.ok(!args.some(arg => arg.includes(process.cwd()) && !arg.endsWith(".ts")) && args.includes("--no-context-files"));

	// A task larger than the system's argument limit arrives whole.
	const big = "big " + "x".repeat(2_500_000);
	assert.equal((await run(big)).structuredContent.text, "answer to big");
	assert.equal(seen("big").size, big.length);

	// Failures are errors, never an empty success, and never take a sibling down.
	const [failed, slow, crashed, empty] = await Promise.all([run("fail now"), run("slow task"), run("crash now"), run("empty now")]);
	assert.equal(slow.structuredContent.text, "answer to slow");
	for (const [result, reason] of [[failed, /overloaded/], [crashed, /exited before completion \(3\)/], [empty, /No final Agent response/]]) {
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, reason);
	}

	// An unknown model is refused; a family name means its newest version from the user's own provider.
	await assert.rejects(run("plain task", { model: "claude-opus-9" }), /No configured chat model/);
	assert.throws(() => resolveModel([], "sonnet"), /No configured chat model/);
	const picked = resolveModel(available, "opus");
	assert.deepEqual([picked.provider, picked.id], ["anthropic", "claude-opus-5-6"]);
	assert.throws(() => resolveModel([model("a", "gpt-5.5"), model("b", "gpt-5.5")], "gpt-5.5"), /Choose a provider/);

	// The computer's executor gets the manual that ships beside the extension; no profile has a copy of it.
	const computer = (params, current = available[1]) => load().get("computer").execute("call", params, undefined, undefined, { ...ctx, model: current });
	const option = name => { const { args } = seen("computer"); return args[args.indexOf(name) + 1]; };
	const asked = (await computer({ task: "send it", model: "other/claude-opus-5-6" })).structuredContent;
	assert.deepEqual([asked.status, asked.result, asked.model], ["needs_user", "which account?", "other/claude-opus-5-6"]);
	const skill = /^Skill dir: (.+)$/m.exec(seen("computer").message)[1], manual = readFileSync(join(skill, "executor.md"), "utf8");
	assert.ok(seen("computer").message.startsWith(manual.replaceAll("<skill dir>", skill).slice(0, 500)), "the executor started without its manual");
	assert.ok(!seen("computer").args.includes("--continue"));
	// The user's reply goes to the same executor: its model and its conversation, whatever this session uses now.
	const conversation = option("--session-dir");
	const done = (await computer({ task: "the second one", resume: asked.resumeId }, available[0])).structuredContent;
	assert.deepEqual([done.status, done.result, done.model, done.resumeId], ["done", "sent", "other/claude-opus-5-6", undefined]);
	assert.deepEqual([option("--session-dir"), option("--model"), seen("computer").args.includes("--continue")], [conversation, "other/claude-opus-5-6", true]);
	assert.match(seen("computer").message, /the second one/);
	await assert.rejects(computer({ task: "x", resume: "0".repeat(16) }), /Unknown or expired resumeId/);

	// ---- /swarm: real Git, stand-in agents. Each run's `act` is what its agents and its verifier do.
	if (process.platform !== "win32") {
		const { createJiti } = createRequire(host)("jiti"), dep = name => join(piRoot, "node_modules", name);
		const jiti = createJiti(import.meta.url, { fsCache: false, moduleCache: true, alias: { "@earendil-works/pi-coding-agent": join(piRoot, "dist/index.js"),
			"@earendil-works/pi-ai": dep("@earendil-works/pi-ai"), "@earendil-works/pi-tui": dep("@earendil-works/pi-tui"), typebox: dep("typebox/build/index.mjs") } });
		const { runSwarm } = await jiti.import(join(import.meta.dirname, "../agent/extensions/agent/tui/swarm.ts"));
		const swarmPi = join(temp, "swarm-pi");
		mkdirSync(join(swarmPi, "dist"), { recursive: true });
		writeFileSync(join(swarmPi, "dist/cli.js"), `
const fs = require("node:fs"), { execFileSync } = require("node:child_process");
const say = event => process.stdout.write(JSON.stringify(event) + "\\n");
const git = (...args) => { try { execFileSync("git", args, { stdio: "ignore" }); } catch {} };
require("node:readline").createInterface({ input: process.stdin }).once("line", async line => {
	const { message } = JSON.parse(line), lane = /-(A\\d+)$/.exec(process.cwd())?.[1];
	const criteria = [...message.matchAll(/^(?:Criteria:\\n)?(\\d+)\\. /gm)].map(m => m[1]), task = /Your tasks?(?: now)?: (\\d+)/.exec(message)?.[1];
	say({ type: "response", id: "task", success: true }); say({ type: "agent_start" });
	const verdict = (missing = []) => JSON.stringify({
		head: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
		checks: criteria.map(Number).map(task => ({ task, status: missing.includes(task) ? "ISSUES" : "PASS", evidence: "fixture check " + task }))
	});
	const text = await require(process.env.SWARM_ACT)({ message, lane, task, criteria, fs, git, verdict });
	say({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] } });
	say({ type: "agent_end" }); say({ type: "agent_settled" });
	process.stdin.on("end", () => process.exit(0));
});`);
		// Its copies go to the temporary folder: here one with a space in its name, behind a link, as macOS has.
		const copies = join(temp, "the copies");
		mkdirSync(copies); symlinkSync(copies, join(temp, "tmp"), "dir");
		Object.assign(process.env, { TMPDIR: join(temp, "tmp"), AGENT_PI_ROOT: swarmPi, GIT_CONFIG_GLOBAL: join(temp, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" });
		for (const role of ["AUTHOR", "COMMITTER"]) Object.assign(process.env, { [`GIT_${role}_NAME`]: "t", [`GIT_${role}_EMAIL`]: "t@t" });
		const swarm = async (name, tasks, kMax, act, { left, hook = "exit 0" } = { left: 0 }) => {
			const cwd = join(temp, name), id = `${process.pid}-${name}`, sent = [];
			mkdirSync(join(cwd, "node_modules/dep"), { recursive: true });
			const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
			git("init", "-q", "-b", "main");
			writeFileSync(join(cwd, "shared"), "base\n"); writeFileSync(join(cwd, "mine"), "saved\n"); writeFileSync(join(cwd, "tasks"), tasks.join("\n"));
			git("add", "shared", "mine", "tasks"); git("commit", "-qm", "base");
			// The user's own unfinished work, and a merge hook that is slow enough for two merges to meet.
			writeFileSync(join(cwd, "mine"), "not saved yet\n"); writeFileSync(join(cwd, "node_modules/dep/index.js"), "");
			writeFileSync(join(cwd, ".git/hook.log"), "");
			writeFileSync(join(cwd, ".git/hooks/pre-merge-commit"), `#!/bin/sh\necho x >> '${join(cwd, ".git/hook.log")}'\nsleep 0.3\n`, { mode: 0o755 });
			writeFileSync(join(cwd, ".git/hooks/pre-commit"), `#!/bin/sh\n${hook}\n`, { mode: 0o755 });
			const user = () => [git("symbolic-ref", "HEAD"), git("rev-parse", "HEAD"), git("status", "--porcelain", "-uno"), readFileSync(join(cwd, "mine"), "utf8")];
			const before = user();
			const host = { events: { emit() {} }, getActiveTools: () => ["bash"], sendMessage: m => sent.push(m.content[0].text) };
			// Called again with the same id, as /swarm resume does.
			const run = async (act, left) => {
				process.env.SWARM_ACT = join(temp, `${name}-${sent.length}.js`);
				writeFileSync(process.env.SWARM_ACT, `module.exports = ${act}`);
				await runSwarm(host, { ...ctx, cwd, ui: { setStatus() {}, notify() {} } }, { objective: "o", command: "", direction: "min", kMax, models: [], tasksFile: "tasks" }, id, AbortSignal.timeout(60_000));
				assert.deepEqual(user(), before, "a swarm changed the user's own checkout");
				const copies = git("worktree", "list").split("\n").length - 1;
				if (left !== undefined) assert.equal(copies, left, "copies of the agents left behind");
				const entries = readFileSync(join(cwd, ".pi/swarm", id, "log.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
				return { git, dir: join(cwd, ".pi/swarm", id), branch: `swarm/${id}`, copies, report: sent.at(-1), turns: entries.filter(e => e.lane), checked: entries.filter(e => e.evaluated), hooks: () => readFileSync(join(cwd, ".git/hook.log"), "utf8"), resume: act => run(act, 0) };
			};
			return run(act, left);
		};

		// Four agents finish together; two of them changed the same line. Only that pair conflicts, and nothing is lost.
		const team = await swarm("team", ["one", "two", "three", "four", "five (depends on 1, 2, 3, 4)"], 4, async ({ message, lane, task, criteria, fs, git, verdict }) => {
			if (!lane) return verdict(criteria.filter(n => !fs.existsSync("t" + n)).map(Number));
			const conflict = /conflicts with (\S+)\./.exec(message)?.[1];
			if (conflict) { git("merge", conflict); fs.writeFileSync("shared", "from A1\nfrom A2\n"); git("add", "shared"); }
			else if (task === "1" || task === "2") fs.writeFileSync("shared", "from " + lane + "\n");
			fs.writeFileSync("t" + task, String(criteria.length ? "" : fs.readdirSync(".").filter(f => /^t\d$/.test(f)).length));
			return "NOTE: did it\nDONE: " + task;
		}, {});
		assert.equal(team.turns.filter(t => t.merged === "conflict").length, 1, "two integrations ran at once");
		assert.equal(team.copies, 0);
		assert.match(team.report, /\*\*Complete\*\*/);
		assert.deepEqual(team.git("ls-tree", "--name-only", team.branch).split("\n"), ["mine", "shared", "t1", "t2", "t3", "t4", "t5", "tasks"]);
		assert.equal(team.git("show", `${team.branch}:shared`), "from A1\nfrom A2", "one agent's work was lost in a conflict");
		assert.ok(team.hooks().length > 0, "the project's merge hook did not run");
		assert.equal(new Set(team.turns.filter(t => t.tasks.includes(5)).map(t => t.lane)).size, 1, "two agents got the same task");

		// One agent satisfies every criterion while the other still works. What lands after that check is checked too.
		const late = await swarm("late", ["one", "two"], 2, async ({ lane, criteria, fs, verdict }) => {
			if (!lane) return verdict(fs.existsSync("broken") ? [1] : criteria.filter(n => !fs.existsSync("t" + n)).map(Number));
			if (lane === "A1") { for (const n of [1, 2]) fs.writeFileSync("t" + n, ""); return "NOTE: both\nDONE: 1, 2"; }
			const log = require("node:path").join(process.argv[process.argv.indexOf("--session-dir") + 1], "../log.jsonl");
			while (!(fs.existsSync(log) && fs.readFileSync(log, "utf8").includes('"evaluated"'))) await new Promise(r => setTimeout(r, 20));
			fs.writeFileSync("broken", "");
			return "NOTE: more\nDONE: none";
		});
		assert.match(late.report, /\*\*ISSUES\*\* · 1\. one/, "the report is about an older commit than the one delivered");
		assert.equal(late.checked.at(-1).evaluated, late.git("rev-parse", late.branch));

		// A2 changes the same line as A1, later. `next` is what it does with the conflict, one turn after the other.
		const clash = next => `async ({ message, lane, task, criteria, fs, git, verdict }) => {
			if (!lane) return verdict(criteria.filter(n => !fs.existsSync("t" + n)).map(Number));
			if (lane === "A2" && !fs.existsSync("t2")) while (!fs.existsSync("../" + require("node:path").basename(process.cwd()).slice(0, -3) + "/t1")) await new Promise(r => setTimeout(r, 20));
			if (!fs.existsSync("t" + task)) { fs.writeFileSync("shared", "from " + lane + "\\n"); fs.writeFileSync("t" + task, ""); return "NOTE: did it\\nDONE: " + task; }
			const branch = /conflicts with (\\S+)\\./.exec(message)?.[1], open = message.includes("still has conflicts in shared"), marked = () => fs.readFileSync("shared", "utf8").includes("<<<<<<<");
			${next}
			return "NOTE: nothing\\nDONE: none";
		}`;
		const resolve = `if (branch) git("merge", branch); if (branch || open) { fs.writeFileSync("shared", "from A1\\nfrom A2\\n"); git("add", "shared"); return "NOTE: solved\\nDONE: 2"; }`;
		const clean = run => assert.equal(run.git("log", run.branch, "-m", "-S<<<<<<<", "--format=%h", "--", "shared"), "", "conflict lines were committed to the shared branch");

		// Stopped in the middle of the merge, then marked as resolved without being: neither reaches the shared branch.
		const cut = await swarm("cut", ["one", "two"], 2, clash(`if (branch) { git("merge", branch); return ""; } if (open && marked() && !fs.existsSync(".git-added")) { fs.writeFileSync(".git-added", ""); git("add", "-A"); return ""; } ${resolve}`));
		clean(cut);
		assert.deepEqual(cut.turns.filter(t => t.lane === "A2").map(t => t.merged), ["conflict", "unresolved", "unresolved", "merged"]);
		assert.match(cut.report, /\*\*Complete\*\*/);
		assert.equal(cut.git("show", `${cut.branch}:shared`), "from A1\nfrom A2");

		// Ended with the conflict pending: said in the message, kept in a branch, and /swarm resume goes on from there.
		const pending = await swarm("pending", ["one", "two"], 2, clash(""));
		const [, saved] = /- A2: .*no branch (\S+)/.exec(pending.report) ?? assert.fail(`nothing about A2's work: ${pending.report}`);
		assert.match(pending.report, /\*\*ISSUES\*\* · 2\. two/);
		assert.equal(pending.git("show", `${saved}:shared`), "from A2");
		const resumed = await pending.resume(clash(resolve));
		const retry = resumed.turns.slice(pending.turns.length).filter(t => t.tasks.includes(2));
		assert.deepEqual([...new Set(retry.map(t => t.lane))], ["A2"], "resume reassigned A2's unfinished task");
		assert.match(resumed.report, /\*\*Complete\*\*/);
		assert.doesNotMatch(resumed.report, /- A2: /);
		assert.equal(resumed.git("show", `${resumed.branch}:shared`), "from A1\nfrom A2");
		clean(resumed);

		// Ended inside the merge: the agent's copy stays as well, merge open.
		const inside = await swarm("inside", ["one", "two"], 2, clash(`if (branch) git("merge", branch);`), { left: 1 });
		clean(inside);
		const copy = /- A2: .*na cópia (.+)$/m.exec(inside.report)?.[1];
		assert.match(readFileSync(join(copy, "shared"), "utf8"), /<<<<<<<[^]*from A2[^]*from A1/);

		// The project's hook refuses A2's commit: A1 goes on, A2 is told and tries again. Never past the hook.
		const strict = { hook: `if grep -q bad t2 2>/dev/null; then echo 't2 is bad' >&2; exit 1; fi` };
		const refusing = fix => `async ({ message, lane, task, criteria, fs, verdict }) => {
			if (!lane) return verdict(criteria.filter(n => !fs.existsSync("t" + n)).map(Number));
			if (task !== "2") { fs.writeFileSync("t" + task, ""); return "NOTE: did it\\nDONE: " + task; }
			fs.writeFileSync("t2", ${fix} && message.includes("refused the commit") ? "good" : "bad");
			return "NOTE: did it\\nDONE: 2";
		}`;
		const fixed = await swarm("fixed", ["one", "two", "three (depends on 1)", "four (depends on 3)"], 2, refusing(true), { ...strict, left: 0 });
		assert.match(fixed.report, /\*\*Complete\*\*/);
		assert.deepEqual(fixed.turns.filter(t => t.lane === "A2").slice(0, 2).map(t => t.merged), ["refused", "merged"]);
		assert.equal(fixed.git("show", `${fixed.branch}:t2`), "good");
		assert.ok(!["log.jsonl", "state.json"].some(file => readFileSync(join(fixed.dir, file), "utf8").includes("t2 is bad")), "a hook's output was written to the swarm's files");
		const refused = await swarm("refused", ["one", "two", "three (depends on 1)"], 2, refusing(false), { ...strict, left: 1 });
		assert.match(refused.report, /\*\*ISSUES\*\* · 2\. two —/, "a refused commit counted as done, or ended the others");
		assert.deepEqual(refused.git("ls-tree", "--name-only", refused.branch).split("\n"), ["mine", "shared", "t1", "t3", "tasks"]);
		assert.equal(readFileSync(join(/- A2: .*na cópia (.+)$/m.exec(refused.report)[1], "t2"), "utf8"), "bad");

		// The verifier gave no verdict, or left files in the shared copy: neither is a confirmation, and the files stay.
		const silent = act => `async ({ lane, criteria, fs, verdict }) => { if (!lane) { ${act} } fs.writeFileSync("t1", ""); return "NOTE: did it\\nDONE: 1"; }`;
		const unsure = await swarm("unsure", ["one"], 1, silent(`return "I could not tell.";`));
		assert.doesNotMatch(unsure.report, /\*\*Complete\*\*|\*\*PASS\*\*/);
		assert.match(unsure.report, /\*\*GAP\*\*[^]*\/swarm resume/);
		const litter = await swarm("litter", ["one"], 1, silent(`fs.writeFileSync("report.txt", "x"); return verdict();`), { left: 1 });
		assert.doesNotMatch(litter.report, /\*\*Complete\*\*/);
		assert.ok(readFileSync(join(/- cópia comum: .* em (.+)$/m.exec(litter.report)[1], "report.txt"), "utf8"));

		// What a resumed swarm reads from disk is checked: a commit that is not one, or a folder that is not its copy, stops it untouched.
		const state = join(unsure.dir, "state.json"), good = readFileSync(state, "utf8"), wrong = { ...JSON.parse(good) };
		wrong.lanes = [{ ...wrong.lanes[0], saved: "main" }];
		writeFileSync(state, JSON.stringify(wrong));
		await assert.rejects(unsure.resume(silent("")), /Estado inválido/);
		unsure.git("worktree", "remove", join(tmpdir(), `swarm-${unsure.branch.slice(6)}`));
		const taken = join(tmpdir(), `swarm-${unsure.branch.slice(6)}-A1`);
		mkdirSync(taken); writeFileSync(join(taken, "theirs"), "x");
		writeFileSync(state, good);
		await assert.rejects(unsure.resume(silent("")), /não é a cópia deste swarm/);
		assert.deepEqual(readdirSync(taken), ["theirs"]);
		rmSync(taken, { recursive: true });
		unsure.git("worktree", "remove", join(tmpdir(), `swarm-${unsure.branch.slice(6)}`));
		// Names and paths in the file are ignored: a normal resume only asks the verifier again.
		writeFileSync(state, JSON.stringify({ ...JSON.parse(good), lanes: [{ ...JSON.parse(good).lanes[0], name: "x", wt: join(temp, "elsewhere") }] }));
		assert.match((await unsure.resume(silent(`return verdict();`))).report, /\*\*Complete\*\*/);

		// An agent's note is stored as it was written.
		const note = `don't "quote" me: 50% of $PRICE, a\\b and  two spaces (more) #1 — é!`;
		const literal = await swarm("literal", ["one"], 1, `async ({ lane, criteria, fs, verdict }) => {
			if (!lane) return verdict(criteria.filter(n => !fs.existsSync("t" + n)).map(Number));
			fs.writeFileSync("t1", ""); return "NOTE: " + ${JSON.stringify(note)} + "\\nDONE: 1";
		}`);
		assert.equal(literal.git("log", "-1", "--format=%s", literal.branch), `A1: ${note}`);
	}
	console.log("delegation: ok");
} finally { rmSync(temp, { recursive: true, force: true }); }
