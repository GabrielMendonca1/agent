#!/usr/bin/env node
// /accounts rename and remove: what they change, and what they must leave alone. No network, no real profile.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { createAccountsCore } = await import("../agent/extensions/agent/lib/accounts-core.ts");
const dirs = [];
function profile(auth, bucket, mirror) {
	const dir = mkdtempSync(join(tmpdir(), "agent accounts-"));
	dirs.push(dir);
	const put = (name, data) => data && writeFileSync(join(dir, name), JSON.stringify(data));
	put("auth.json", auth);
	put("accounts.json", bucket && { version: 1, ...bucket });
	put("accounts-mirror.json", mirror && { version: 1, codexIdTokens: mirror });
	const get = name => JSON.parse(readFileSync(join(dir, name), "utf8"));
	const core = createAccountsCore({ agentDir: dir, mirrorEnabled: false });
	const run = async args => { const out = []; await core.execute(args, (message, level) => out.push([level, message])); return out; };
	const refused = async args => {
		const before = [readFileSync(join(dir, "auth.json"), "utf8"), existsSync(join(dir, "accounts.json")) && readFileSync(join(dir, "accounts.json"), "utf8")];
		assert.deepEqual((await run(args)).map(([level]) => level), ["error"], args);
		assert.deepEqual([readFileSync(join(dir, "auth.json"), "utf8"), existsSync(join(dir, "accounts.json")) && readFileSync(join(dir, "accounts.json"), "utf8")], before, `${args} changed the profile`);
	};
	return { get, run, refused };
}
const A = { type: "oauth", access: "a", refresh: "ra" }, B = { type: "oauth", access: "b", refresh: "rb" }, G = { type: "api_key", key: "g" };

try {
	{ // Two accounts: the active one is protected, the other goes, nothing else moves.
		const p = profile({ anthropic: A, google: G }, { active: { anthropic: "one" }, accounts: { anthropic: { one: A, two: B }, openrouter: { daniel: G } } });
		await p.refused("remove anthropic one");
		await p.refused("remove anthropic missing");
		await p.refused("remove anthropic");
		await p.refused("rename anthropic one two");
		assert.equal((await p.run("remove anthropic two"))[0][0], "info");
		assert.deepEqual(p.get("accounts.json").accounts, { anthropic: { one: A }, openrouter: { daniel: G } });
		assert.deepEqual(p.get("auth.json"), { anthropic: A, google: G });
		// The last one: removing it signs Agent out of that provider only.
		assert.match((await p.run("remove anthropic one"))[0][1], /login anthropic/);
		assert.deepEqual(p.get("accounts.json").active, {});
		assert.deepEqual(p.get("accounts.json").accounts, { anthropic: {}, openrouter: { daniel: G } });
		assert.deepEqual(p.get("auth.json"), { google: G });
	}
	{ // Rename keeps the account active and its Codex id token; a removed name leaves none behind.
		const p = profile({ "openai-codex": A }, { active: { "openai-codex": "x" }, accounts: { "openai-codex": { x: A, y: B } } }, { "openai-codex/x": "idx", "openai-codex/y": "idy" });
		await p.run("rename openai-codex x work");
		assert.deepEqual(p.get("accounts.json").active, { "openai-codex": "work" });
		assert.deepEqual(p.get("accounts.json").accounts["openai-codex"], { y: B, work: A });
		await p.run("remove openai-codex y");
		assert.deepEqual(p.get("accounts-mirror.json").codexIdTokens, { "openai-codex/work": "idx" });
		assert.deepEqual(p.get("auth.json"), { "openai-codex": A });
	}
	{ // A login without a name can be removed; another identity in the slot is never thrown away.
		const p = profile({ google: G }, undefined);
		await p.refused("remove google key");
		await p.run("remove google");
		assert.deepEqual(p.get("auth.json"), {});
		const q = profile({ "openai-codex": { ...B, accountId: "new" } }, { active: { "openai-codex": "x" }, accounts: { "openai-codex": { x: { ...A, accountId: "old" } } } });
		await q.refused("remove openai-codex x");
	}
	{ // Mirror to Claude Code: a failed read, an older credential or a failed turn never replaces its login.
		const { createAccountMirror } = await import("../agent/extensions/agent/lib/account-mirror.ts");
		const hour = 3_600_000, now = Date.now();
		const login = { type: "oauth", access: "ours", refresh: "ours-r", expires: now + 2 * hour };
		const push = (read, cred = login, switching = false) => {
			const writes = [];
			const security = args => { if (args[0] === "find-generic-password") return read; writes.push(JSON.parse(args.at(-1)).claudeAiOauth.accessToken); return { code: 0, stdout: "" }; };
			let error;
			try { createAccountMirror({ home: "/nonexistent", platform: "darwin", security }).pushClaude(cred, switching); } catch (e) { error = e; }
			return { writes, error };
		};
		const stored = expiresAt => ({ code: 0, stdout: JSON.stringify({ claudeAiOauth: { accessToken: "theirs", refreshToken: "theirs-r", expiresAt } }) });
		for (const failed of [{ code: 36, stdout: "" }, { code: 128, stdout: "" }, { code: 0, stdout: "" }, { code: 0, stdout: "[]" }, { code: 0, stdout: "{" }]) {
			const r = push(failed);
			assert.deepEqual(r.writes, [], `wrote after an unreadable Keychain item: ${JSON.stringify(failed)}`);
			assert.ok(r.error);
		}
		assert.deepEqual(push(stored(now + 3 * hour)).writes, [], "an older credential replaced a newer one");
		assert.deepEqual(push(stored(now + 9 * hour), { ...login, expires: now - 1 }, true).writes, [], "an expired credential was mirrored");
		// Controls: an absent item, an older one and an explicit account switch are written.
		for (const r of [push({ code: 44, stdout: "" }), push(stored(now + hour)), push(stored(now + 3 * hour), login, true)]) { assert.equal(r.error, undefined); assert.ok(r.writes.length > 0); }

		const home = mkdtempSync(join(tmpdir(), "agent accounts-"));
		dirs.push(home);
		const agentDir = join(home, ".agent"), claude = join(home, "claude");
		mkdirSync(agentDir); mkdirSync(claude);
		const probe = join(home, "probe.mjs");
		writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: login }));
		writeFileSync(join(agentDir, "accounts.json"), JSON.stringify({ version: 1, active: { anthropic: "one" }, accounts: { anthropic: { one: login } } }));
		writeFileSync(probe, `
Object.defineProperty(process, "platform", { value: "linux" });
const { default: accounts } = await import(${JSON.stringify(new URL("../agent/extensions/agent/accounts.ts", import.meta.url).href)});
let end; accounts({ on: (name, run) => { if (name === "agent_end") end = run; }, registerCommand() {} });
await end({ messages: [{ role: "assistant", provider: "anthropic", stopReason: process.argv[2] }] }, { model: { provider: "anthropic" }, ui: { notify() {} } });
`);
		for (const [stopReason, published] of [["error", false], ["aborted", false], ["stop", true]]) {
			rmSync(join(claude, ".credentials.json"), { force: true });
			const run = spawnSync(process.execPath, [probe, stopReason], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agentDir, CLAUDE_CONFIG_DIR: claude } });
			assert.equal(run.status, 0, run.stderr);
			assert.equal(existsSync(join(claude, ".credentials.json")), published, `a turn that ended in ${stopReason} ${published ? "did not publish" : "published"} the login`);
		}
	}
	{ // Several processes edit the same file: no edit is lost, no reader sees half a file, a dead owner blocks nobody.
		const dir = mkdtempSync(join(tmpdir(), "agent accounts-"));
		dirs.push(dir);
		const file = join(dir, "accounts.json"), lib = name => JSON.stringify(new URL(`../agent/extensions/agent/lib/${name}`, import.meta.url).href);
		const lock = `${file}.lock`, filler = "x".repeat(200_000);
		writeFileSync(file, JSON.stringify({ count: 0, filler }));
		mkdirSync(lock);
		const old = new Date(Date.now() - 60_000);
		utimesSync(lock, old, old); // left by a process that died
		const code = `
const { withAccountLocks } = await import(${lib("auth-lock.ts")}); const { readJson, writeJson } = await import(${lib("json-file.ts")});
const { appendFileSync } = await import("node:fs"); const file = ${JSON.stringify(file)};
for (let i = 0; i < 15; i++) await withAccountLocks(${JSON.stringify(dir)}, async () => {
	appendFileSync(${JSON.stringify(join(dir, "holders"))}, "+");
	const data = readJson(file, {}); await new Promise(r => setTimeout(r, 2)); writeJson(file, { ...data, count: data.count + 1 });
	appendFileSync(${JSON.stringify(join(dir, "holders"))}, "-");
});`;
		const writers = Array.from({ length: 4 }, () => new Promise(done => spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "ignore", "inherit"] }).on("close", done)));
		let running = true;
		const finished = Promise.all(writers).then(codes => { running = false; return codes; });
		while (running) { assert.equal(JSON.parse(readFileSync(file, "utf8")).filler.length, filler.length); await new Promise(r => setTimeout(r, 1)); }
		assert.deepEqual(await finished, [0, 0, 0, 0]);
		assert.equal(JSON.parse(readFileSync(file, "utf8")).count, 60, "an edit was lost");
		assert.match(readFileSync(join(dir, "holders"), "utf8"), /^(\+-){60}$/, "two processes held the lock at once");
	}
	console.log("accounts: ok");
} finally { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); }
