#!/usr/bin/env node
// /accounts rename and remove: what they change, and what they must leave alone. No network, no real profile.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
	console.log("accounts: ok");
} finally { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); }
