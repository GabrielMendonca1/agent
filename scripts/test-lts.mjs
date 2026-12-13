#!/usr/bin/env node
// Gate for the LTS harness: the prompt, the meter, the boundary rules and the skills line.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLOSED_LINES, OPEN_LINE, boundaryPrompt, fileDenial, parseGrants, scrubEnv, seatbeltProfile, userEnv, writableRoots } from "../agent/extensions/agent/lib/boundary.mjs";
import { addUsage, meterLine } from "../agent/extensions/agent/lib/meter-line.mjs";
import { harnessPrompt } from "../agent/extensions/agent/lib/harness-prompt.mjs";
import { hasDeliveries, hubMessage, localMessage, transcriptText, transcriptTurns } from "../agent/extensions/agent/lib/mm-items.mjs";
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
	assert.match(deny("edit", join(home, "escape.txt")), /outside the writable roots/);
	assert.match(deny("read", "~/.ssh/id_ed25519"), /holds credentials/);
	assert.equal(deny("read", "~/.ssh/id_ed25519", true), undefined);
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

	// Skills: names and place only.
	const prompt = "head\n<skills>\nintro\n<available_skills>\n  <skill>\n    <name>agenda</name>\n    <description>Long text.</description>\n    <location>/s/agenda/SKILL.md</location>\n  </skill>\n  <skill>\n    <name>pr</name>\n    <description>More.</description>\n    <location>/s/pr/SKILL.md</location>\n  </skill>\n</available_skills>\n</skills>\ntail";
	assert.equal(skillsLine(prompt), "head\nSkills in /s (each a directory with a SKILL.md): agenda, pr.\ntail");
	assert.equal(skillsLine("no skills here"), "no skills here");

	const system = readFileSync(join(repo, "agent", "extensions", "agent", "lib", "harness-prompt.md"), "utf8");
	assert.ok(system.length < 700 && system.trim().split("\n").length === 8, "the harness prompt is the eight approved lines");
	// The prompt says what is true: open by default, and the sandbox text only when the sandbox is on.
	assert.ok(system.includes(OPEN_LINE));
	assert.equal(boundaryPrompt(system, false), system);
	assert.ok(boundaryPrompt(system, true).includes(CLOSED_LINES) && !boundaryPrompt(system, true).includes(OPEN_LINE));
	// The harness text replaces Pi's default prompt; a SYSTEM.md the user wrote follows it untouched.
	const harness = system.trim();
	const piDefault = "You are a coding assistant running inside pi, a coding agent harness.\n\n<tools>\n- read\n</tools>\n\n<rules>\n- Be concise\n</rules>\n\n<docs>\nPi documentation\n</docs>\n\n<cwd>\n/w\n</cwd>";
	assert.equal(harnessPrompt(piDefault, harness, undefined), harness + "\n\n<cwd>\n/w\n</cwd>");
	assert.equal(harnessPrompt("My rules.\n\n<cwd>\n/w\n</cwd>", harness, "My rules."), harness + "\n\nMy rules.\n\n<cwd>\n/w\n</cwd>");
	assert.equal(harnessPrompt(harness + "\n\n<cwd>\n/w\n</cwd>", harness, harness), harness + "\n\n<cwd>\n/w\n</cwd>");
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
	const local = localMessage({ id: "L1", from_label: "pi · app", from_harness: "pi", from_session_id: "s2", body: "ping", ask: true });
	assert.match(local.text, /^\[megamind\] local message from session pi · app \(pi, s2\) \[agent, this computer\] · reply awaited/);
	assert.equal(localMessage({ id: "L2", control: { kind: "transcript" } }), undefined);
	assert.deepEqual(transcriptTurns([{ timestamp: "2026-12-10T00:00:00Z", message: { role: "user", content: "a".repeat(450) } }, { message: { role: "toolResult", content: "x" } }], (t) => t.replace("aaa", "b")).map((t) => [t.role, t.text.length, t.at]), [["user", 400, "2026-12-10T00:00:00.000Z"]]);
	assert.equal(transcriptTurns(Array.from({ length: 30 }, (_, i) => ({ message: { role: "assistant", content: [{ type: "text", text: "t" + i }] } }))).length, 20);
	assert.deepEqual(["0.2.2", "0.3.0", "v0.3.1", "1.0.0", undefined].map(hasDeliveries), [false, true, true, true, false]);
	assert.equal(transcriptText([{ role: "user", content: "a" }, { role: "toolResult", content: "x" }, { role: "assistant", content: [{ type: "text", text: "b" }] }], 100), "user: a\n\nassistant: b");
	// Commands get the user's environment, without the harness preload.
	const env = userEnv({ NODE_OPTIONS: "--max-old-space-size=4096 --import=file:///s/core/runtime.mjs", AGENT_RUNTIME_ENABLED: "1", AGENT_PI_ROOT: "/p", HOME: "/h" });
	assert.deepEqual(env, { NODE_OPTIONS: "--max-old-space-size=4096", HOME: "/h" });
	assert.equal(userEnv({ NODE_OPTIONS: "--import /s/core/runtime.mjs" }).NODE_OPTIONS, undefined);
	console.log("lts: ok");
} finally {
	rmSync(temp, { recursive: true, force: true });
	rmSync(outside, { force: true });
}
