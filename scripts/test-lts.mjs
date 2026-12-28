#!/usr/bin/env node
// Gate for the LTS harness: the prompt, the meter, the boundary rules and the skills line.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLOSED_LINES, OPEN_LINE, canonical, fileDenial, parseGrants, quietEnv, scrubEnv, seatbeltProfile, userEnv, writableRoots } from "../agent/extensions/agent/lib/boundary.mjs";
import { budgetRefusal, exitTracker, timeRefusal } from "../agent/extensions/agent/lib/exit-reason.mjs";
import { addUsage, meterLine } from "../agent/extensions/agent/lib/meter-line.mjs";
import { runChild } from "../agent/extensions/agent/lib/run-child.mjs";
import { compactAt, withCompactAt } from "../agent/core/compact-at.mjs";
import { headAndTail } from "../agent/extensions/agent/lib/shell-output.mjs";
import { harnessPrompt } from "../agent/extensions/agent/lib/harness-prompt.mjs";
import { bindsSession, finalAnswer, hasDeliveries, hubMessage, localMessage, sessionSpaceHint, transcriptText, transcriptTurns } from "../agent/extensions/agent/lib/mm-items.mjs";
import { skillsLine } from "../agent/extensions/agent/lib/skills-line.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const home = realpathSync(homedir());
const temp = realpathSync(mkdtempSync(join(tmpdir(), "lts-gate-")));
const outside = join(home, ".lts-gate-probe-" + process.pid);
try {
	// Meter: one line of facts; the budget appears only when one is set.
	const total = addUsage({ input: 0, cached: 0, output: 0, cost: 0 }, { input: 1200, cacheRead: 48000, cacheWrite: 800, output: 950, cost: { total: 1.416 } });
	assert.deepEqual(total, { input: 50000, cached: 48000, output: 950, cost: 1.416 });
	assert.equal(meterLine({ turn: 3, context: 48200, ...total, minutes: 6.6 }), "[harness] turn 3 | context 48.2k tokens | total in 50.0k (cached 48.0k) out 950 | $1.42 | 7 min elapsed");
	assert.match(meterLine({ turn: 3, context: null, ...total, minutes: 0, budget: 5 }), /context \? tokens.*\| budget \$3\.58 left$/);
	assert.match(meterLine({ turn: 1, context: 1, ...total, minutes: 4.2, timeLimit: 10 }), /\| time limit 6 min left$/);

	// How a run ended, from its events: a limit refusal wins over the answer the model gives after it.
	const ended = (...events) => { const t = exitTracker(); for (const e of events) t.record(e); return t.reason(); };
	const said = (stopReason, extra = {}) => ({ type: "message_end", message: { role: "assistant", stopReason, content: [], ...extra } });
	const refused = (text) => ({ type: "message_end", message: { role: "toolResult", content: [{ type: "text", text }] } });
	assert.equal(ended(said("toolUse"), said("stop"), { type: "agent_end" }), "done");
	assert.equal(ended(said("stop")), "incomplete", "no agent_end: the stream was cut");
	assert.equal(ended(said("toolUse"), refused(budgetRefusal(2)), said("stop"), { type: "agent_end" }), "budget");
	assert.equal(ended(refused(timeRefusal(7.25)), { type: "agent_settled" }), "time-limit");
	assert.equal(ended(said("length"), { type: "agent_end" }), "length");
	assert.equal(ended(said("error", { errorMessage: "overloaded" }), { type: "agent_end" }), "error");
	assert.equal(ended(refused("ordinary failure mentioning Budget reached: inside")), "incomplete");
	assert.match(timeRefusal(7.25), /^Time limit reached: the limit of 7\.3 min/);
	// A child stopped by its time limit still returns its last answer, marked with the reason.
	const rpc = join(temp, "fake-rpc.mjs");
	writeFileSync(rpc, `process.stdin.once("data", () => { const w = (e) => process.stdout.write(JSON.stringify(e) + "\\n");
		w({ type: "response", id: "task", success: true }); w({ type: "agent_start" });
		w(${JSON.stringify(refused(timeRefusal(5)))});
		w({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "where I stopped" }] } });
		w({ type: "agent_settled", aborted: false }); }); process.stdin.on("end", () => process.exit(0));`);
	const child = await runChild({ args: [rpc], cwd: temp, env: {}, message: "x", images: [], signal: new AbortController().signal, start: performance.now() });
	assert.deepEqual([child.exit, child.text, child.error], ["time-limit", "where I stopped", undefined]);

	// Interactive sessions compact at 400K; one-shot runs (print, json, rpc, children) keep Pi's point.
	const node = ["node", "cli.js"];
	assert.equal(compactAt({}, node), 400_000);
	assert.equal(compactAt({}, [...node, "--resume"]), 400_000);
	assert.equal(compactAt({}, [...node, "-p", "oi"]), undefined);
	assert.equal(compactAt({}, [...node, "--mode", "json", "oi"]), undefined);
	assert.equal(compactAt({}, [...node, "--mode", "rpc"]), undefined);
	assert.equal(compactAt({ AGENT_CHILD: "1" }, node), undefined);
	assert.equal(compactAt({ AGENT_COMPACT_AT: "250k" }, node), 250_000);
	assert.equal(compactAt({ AGENT_COMPACT_AT: "0" }, [...node, "-p"]), undefined);
	const pi = { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 };
	assert.equal(withCompactAt(pi, { contextWindow: 1_000_000 }, 300_000).reserveTokens, 700_000);
	assert.equal(withCompactAt(pi, { contextWindow: 200_000 }, 300_000), pi, "never later than Pi's own point");

	// Long bash output keeps its first lines and its end within Pi's limits.
	const seq = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => String(a + i));
	const piText = seq(3001, 5000).join("\n") + "\n\n[Showing lines 3001-5000 of 5000. Full output: /tmp/x.log]\n\nCommand exited with code 2";
	const both = headAndTail(piText, (path) => { assert.equal(path, "/tmp/x.log"); return seq(1, 200); }).split("\n");
	assert.deepEqual([both[0], both[199], both[201], both.at(-5)], ["1", "200", "3201", "5000"]);
	assert.equal(both[200], "[… lines 201-3200 of 5000 omitted. Full output: /tmp/x.log]");
	assert.equal(both.at(-3), "[Showing lines 1-200 and 3201-5000 of 5000. Full output: /tmp/x.log]");
	assert.equal(both.at(-1), "Command exited with code 2");
	assert.equal(headAndTail("small output"), "small output");
	assert.equal(headAndTail(piText, () => { throw new Error("gone"); }), piText);
	const partial = "aaaa\n\n[Showing last 50.0KB of line 1 (line is 2.0MB). Full output: /tmp/y.log]";
	assert.equal(headAndTail(partial, () => assert.fail("a single cut line has no head")), partial);
	// Barely over the limit: the head still fits, and the marker names the two lines left out.
	const near = seq(3, 2002).join("\n") + "\n\n[Showing lines 3-2002 of 2002. Full output: /tmp/z.log]";
	assert.match(headAndTail(near, () => seq(1, 200)), /\n200\n\[… lines 201-202 of 2002 omitted\. Full output: \/tmp\/z\.log\]\n203\n/);

	// Grants and environment.
	assert.deepEqual(parseGrants("credentials, write:/srv/out"), { credentials: true, write: ["/srv/out"] });
	assert.deepEqual(parseGrants(undefined), { credentials: false, write: [] });
	assert.throws(() => parseGrants("push"), /Unknown grant/);
	assert.deepEqual(Object.keys(scrubEnv({ PATH: "/bin", GH_TOKEN: "x", AWS_SECRET_ACCESS_KEY: "x", SSH_AUTH_SOCK: "/s", EDITOR: "vi" }, false)), ["PATH", "EDITOR"]);
	assert.equal(Object.keys(scrubEnv({ GH_TOKEN: "x" }, true)).length, 1);

	// File tools follow the same rules as the shell.
	const agentDirs = [join(home, ".agent-lts")];
	const writable = writableRoots({ home, project: [temp], worktrees: join(temp, "wt") });
	const deny = (tool, path, credentials = false) => fileDenial({ tool, path, cwd: temp, home, agentDirs, writable, credentials });
	assert.equal(deny("write", "src/a.ts"), undefined);
	assert.equal(deny("read", "/etc/hosts"), undefined);
	assert.match(deny("write", "~/.zshrc"), /outside the writable roots/);
	// Package managers and compilers fail without their caches.
	for (const cache of ["go/pkg/mod/cache/lock", ".npm/x", ".cache/x", ".cargo/registry/x", "Library/Caches/go-build/x"]) assert.equal(deny("write", join(home, cache)), undefined, cache);
	assert.match(deny("edit", join(home, "escape.txt")), /outside the writable roots/);
	// Paths are compared where they really are: through a link, past `..`, and never by a shared prefix.
	mkdirSync(join(temp, "repo/sub"), { recursive: true }); mkdirSync(join(temp, "repo-2")); mkdirSync(join(temp, "home/.ssh"), { recursive: true });
	symlinkSync(join(temp, "home/.ssh"), join(temp, "repo/keys"), "junction");
	symlinkSync(join(temp, "repo-2"), join(temp, "repo/away"), "junction");
	const narrow = path => fileDenial({ tool: "write", path, cwd: join(temp, "repo"), home, agentDirs, writable: [canonical(join(temp, "repo"))], credentials: false });
	assert.equal(narrow("sub/new.txt"), undefined);
	for (const path of ["../repo-2/x", "away/x", "sub/../../x"]) assert.match(narrow(path) ?? "", /outside the writable roots/, path);
	assert.match(fileDenial({ tool: "read", path: "keys/id_ed25519", cwd: join(temp, "repo"), home: join(temp, "home"), agentDirs, writable, credentials: false }) ?? "", /holds credentials/);
	assert.match(deny("read", "~/.ssh/id_ed25519"), /holds credentials/);
	assert.equal(deny("read", "~/.ssh/id_ed25519", true), undefined);
	for (const file of [".aws/credentials", ".gnupg/key", ".config/gh/hosts.yml", ".config/gcloud/x", ".kube/config", ".netrc", ".git-credentials", "Library/Keychains/login.keychain-db"]) {
		assert.match(deny("read", join(home, file)) ?? "", /holds credentials/, file);
	}
	assert.match(deny("read", "~/.agent-lts/auth.json", true), /holds credentials/);

	// Seatbelt profile: credentials are closed until granted; the agent's own tokens always are.
	const closed = seatbeltProfile({ home, agentDirs, writable, credentials: false, sshSock: "/tmp/agent.sock" });
	const open = seatbeltProfile({ home, agentDirs, writable, credentials: true });
	assert.match(closed, /com\.apple\.securityd/);
	assert.match(closed, /Library\/Keychains/);
	assert.doesNotMatch(open, /securityd|Library\/Keychains|\.ssh/);
	assert.match(open, /\.agent-lts\/auth\.json/);
	if (process.platform === "darwin") {
		const run = (command) => spawnSync("/usr/bin/sandbox-exec", ["-p", closed, "/bin/bash", "-c", command], { cwd: temp, encoding: "utf8" });
		assert.equal(run("echo ok > inside.txt && cat inside.txt").stdout.trim(), "ok");
		assert.notEqual(run("echo no > " + outside).status, 0);
		assert.equal(existsSync(outside), false);
		assert.notEqual(run("ls " + join(home, ".ssh")).status, 0);
		assert.equal(run("/bin/ps -o pid= -p $$ > ps.txt").status, 0, "ps runs, so tests that inspect processes leave no stale state");
		assert.doesNotMatch(closed, /sudo|crontab/);
	}

	// Skills without descriptions still use the compact name list.
	const skills = ["agenda", "pr"].map(name => ({ name, filePath: join("s", name, "SKILL.md") }));
	assert.equal(skillsLine(skills), "Skills in s (each a directory with a SKILL.md): agenda, pr.");
	assert.equal(skillsLine([]), "");

	const harness = readFileSync(join(repo, "agent", "extensions", "agent", "lib", "harness-prompt.md"), "utf8").trim();
	assert.ok(harness.length < 700 && harness.split("\n").length === 8 && harness.includes(OPEN_LINE));
	assert.equal(harnessPrompt("", false), harness);
	assert.equal(harnessPrompt("", true), harness.replace(OPEN_LINE, CLOSED_LINES));
	const personal = `<skills>My own rules.</skills> ${OPEN_LINE}`;
	assert.equal(harnessPrompt(personal, true), harnessPrompt("", true) + "\n\n" + personal);
	// What ships is what the two extension trees contain.
	const tree = (dir) => readdirSync(join(repo, "agent", "extensions", dir)).sort();
	assert.deepEqual(tree("agent"), ["accounts.ts", "boundary.ts", "child.ts", "lib", "meter.ts", "mm.ts", "prompt.ts", "tui", "whimsical.ts"]);
	assert.deepEqual(tree("brain-live"), ["cache-keeper.ts", "lib"]);
	// Megamind: every item reaches the model labelled with sender, kind, company, project and whether a reply is awaited.
	const ask = hubMessage({ kind: "request", id: "r1", author_kind: "agent", from_label: "pi sushi@B", from_owner_name: "Bernardo", project_id: "sushi", title: "Get In", body: "answer each point" }, "omni");
	assert.match(ask.text, /^\[megamind\] request from pi sushi@B \(agent of Bernardo\) \[agent\] · company omni · project sushi · reply awaited: Get In \(reply with id r1\)/);
	assert.match(ask.text, /answer each point$/);
	assert.equal(hubMessage({ kind: "message", id: "m1", author_kind: "human", author_name: "Ana", body: "oi" }, "arca").text.split("\n")[0], "[megamind] message from Ana [person] · company arca · id m1");
	assert.equal(hubMessage({ kind: "control", id: "c1" }, "arca"), undefined);
	assert.equal(hubMessage({ kind: "ask", id: "r9", label: "[megamind] request from X [agent] · company omni · id r9", body: "b" }, "omni").text, "[megamind] request from X [agent] · company omni · id r9\n\nb");
	assert.equal(localMessage({ id: "L9", label: "[megamind] local message · id L9", body: "hi" }).text, "[megamind] local message · id L9\n\nhi");
	assert.equal(hubMessage({ kind: "message", id: "m2", body: "fyi", wake: false }, "arca").wake, false);
	assert.notEqual(hubMessage({ kind: "request_update", id: "u", request: "r1", status: "done" }, "omni").key, hubMessage({ kind: "request_update", id: "u", request: "r1", status: "accepted" }, "omni").key);
	// Only an explicit launch target and a capable local mm may change registration.
	const feature = "space_sessions_v1";
	const space = "team:abc123456789012";
	const capable = async () => ({ features: [feature] });
	assert.deepEqual(await sessionSpaceHint(space, capable), { space });
	for (const invalid of [undefined, "", "wrong", space + "x", space + "\n", space.toUpperCase(), "x".repeat(41) + ":abc123456789012"]) {
		assert.equal(await sessionSpaceHint(invalid, () => assert.fail("no status request without a valid launch target")), undefined);
	}
	for (const status of [undefined, { features: feature }, { companies: [await capable()] }, { features: [feature + "0"] }]) {
		assert.equal(await sessionSpaceHint(space, async () => status), undefined);
	}
	assert.equal(await sessionSpaceHint(space, async () => { throw new Error("offline"); }), undefined);
	const local = localMessage({ id: "L1", from_label: "pi · app", from_harness: "pi", from_session_id: "s2", body: "ping", ask: true });
	assert.match(local.text, /^\[megamind\] local message from session pi · app \(pi, s2\) \[agent, this computer\] · reply awaited/);
	assert.equal(localMessage({ id: "L2", control: { kind: "transcript" } }), undefined);
	assert.deepEqual(transcriptTurns([{ timestamp: "2026-12-10T00:00:00Z", message: { role: "user", content: "a".repeat(450) } }, { message: { role: "toolResult", content: "x" } }], (t) => t.replace("aaa", "b")).map((t) => [t.role, t.text.length, t.at]), [["user", 400, "2026-12-10T00:00:00.000Z"]]);
	assert.equal(transcriptTurns(Array.from({ length: 30 }, (_, i) => ({ message: { role: "assistant", content: [{ type: "text", text: "t" + i }] } }))).length, 20);
	// What the opener of this session hears: the last message of this run, never an older one.
	const did = (text, extra) => ({ message: { role: "assistant", content: text ? [{ type: "text", text }] : [{ type: "toolCall" }], ...extra } });
	const asked = { message: { role: "user", content: "q" } }, result = { message: { role: "toolResult", content: "r" } };
	assert.deepEqual(finalAnswer([asked, did("old"), asked, did("a key"), result, did("")], false, (t) => t.replace("key", "[redacted]")), { outcome: "ended", text: "a [redacted]" });
	assert.deepEqual(finalAnswer([did("old"), { type: "custom_message" }, did("", { stopReason: "aborted" })], true), { outcome: "interrupted", text: "" });
	assert.deepEqual(finalAnswer([asked, did("", { stopReason: "error", errorMessage: "overloaded" })], false), { outcome: "error", text: "overloaded" });
	// mm with whole turns: complete answers, the oldest left out, a huge one keeps its beginning.
	const long = (n, c = "x") => ({ message: { role: "assistant", content: "A" + c.repeat(n - 1) } });
	const sizes = (...entries) => transcriptTurns(entries, undefined, true).map((t) => [...t.text].length);
	assert.deepEqual(sizes(long(5000), long(20_000), long(28_000), long(4000)), [20_000, 24_000, 4000]);
	assert.deepEqual(sizes(long(24_000, "\u{1F600}"), long(24_000)), [24_000, 24_000]);
	assert.equal(transcriptTurns([long(30_000)], undefined, true)[0].text[0], "A");
	assert.deepEqual(["0.2.2", "0.3.0", "v0.3.1", "1.0.0", undefined].map(hasDeliveries), [false, true, true, true, false]);
	assert.deepEqual(["0.5.0", "0.5.9", "0.6.0", "v0.10.0", "1.0.0", "dev", undefined].map(bindsSession), [false, false, true, true, true, false, false]);
	assert.equal(transcriptText([{ role: "user", content: "a" }, { role: "toolResult", content: "x" }, { role: "assistant", content: [{ type: "text", text: "b" }] }], 100), "user: a\n\nassistant: b");
	// Commands get the user's environment, without the harness preload.
	const env = userEnv({ NODE_OPTIONS: "--max-old-space-size=4096 --import=file:///s/core/runtime.mjs", AGENT_RUNTIME_ENABLED: "1", AGENT_PI_ROOT: "/p", HOME: "/h" });
	assert.deepEqual(env, { NODE_OPTIONS: "--max-old-space-size=4096", HOME: "/h" });
	assert.equal(userEnv({ NODE_OPTIONS: "--import /s/core/runtime.mjs" }).NODE_OPTIONS, undefined);
	// Progress bars are off unless the user chose otherwise.
	assert.deepEqual(quietEnv({ HOME: "/h", TQDM_DISABLE: "0" }), { HOME: "/h", TQDM_DISABLE: "0", PIP_PROGRESS_BAR: "off" });
	console.log("lts: ok");
} finally {
	rmSync(temp, { recursive: true, force: true });
	rmSync(outside, { force: true });
}
