#!/usr/bin/env node
// Migração do Megamind antigo: o registro e a cópia gerenciada saem; o resto do settings não muda.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { legacyMegamindPath, removeLegacyMegamind } from "./lib/extensions.mjs";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = mkdtempSync(join(tmpdir(), "agent-extensions-test-"));
const quiet = { log: () => {}, warn: () => {} };
const write = (dir, value) => {
	mkdirSync(dir, { recursive: true });
	const text = typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`;
	writeFileSync(join(dir, "settings.json"), text);
	return text;
};
const read = (dir) => readFileSync(join(dir, "settings.json"), "utf8");
const oldCopy = (store) => {
	mkdirSync(join(legacyMegamindPath(store), "sub"), { recursive: true });
	writeFileSync(join(legacyMegamindPath(store), "index.ts"), "export default {}\n");
};
let checks = 0;
function test(name, fn) { fn(); checks++; console.log(`ok ${name}`); }
try {
	test("the repo no longer ships the old Megamind extension", () => {
		assert.ok(!existsSync(join(repo, "extensions", "megamind")));
	});

	test("old install: the managed entry (positive and negated) and the copy go; everything else stays", () => {
		const store = join(root, "old", "store");
		const agentDir = join(root, "old", "agent");
		const target = legacyMegamindPath(store);
		oldCopy(store);
		write(agentDir, {
			theme: "dark",
			extensions: ["/Users/x/ARCA/arca/extensions/arca-megamind", target, "-megamind", `-${target}`, `!${target}/`, `-${target}/index.ts`, "-builtin:codemode", "/tmp/other-store/extensions/megamind", "/x/accounts.ts"],
			skills: ["/x/skills"],
		});
		const result = removeLegacyMegamind({ store, agentDir, ...quiet });
		assert.deepEqual(result.removed, [target, `-${target}`, `!${target}/`, `-${target}/index.ts`, "-builtin:codemode"]);
		assert.equal(result.settingsUpdated, true);
		assert.equal(result.deletedCopy, true);
		assert.ok(!existsSync(target));
		assert.ok(!existsSync(join(store, "extensions")), "empty <store>/extensions goes too");
		assert.ok(existsSync(store));
		assert.deepEqual(JSON.parse(read(agentDir)), {
			theme: "dark",
			extensions: ["/Users/x/ARCA/arca/extensions/arca-megamind", "-megamind", "/tmp/other-store/extensions/megamind", "/x/accounts.ts"],
			skills: ["/x/skills"],
		});
		const after = read(agentDir);
		assert.deepEqual(removeLegacyMegamind({ store, agentDir, ...quiet }), { settingsUpdated: false, removed: [], deletedCopy: false });
		assert.equal(read(agentDir), after, "second run is a no-op");
	});

	test("an install without the old entry keeps settings byte for byte", () => {
		const store = join(root, "clean", "store");
		const agentDir = join(root, "clean", "agent");
		mkdirSync(join(store, "extensions", "personal"), { recursive: true });
		const text = write(agentDir, '{"extensions":["/x/a.ts"],  "theme":"dark"}\n');
		assert.equal(removeLegacyMegamind({ store, agentDir, ...quiet }).settingsUpdated, false);
		assert.equal(read(agentDir), text);
		assert.ok(existsSync(join(store, "extensions", "personal")), "other store content stays");
		const none = join(root, "none", "agent");
		assert.equal(removeLegacyMegamind({ store, agentDir: none, ...quiet }).settingsUpdated, false);
		assert.ok(!existsSync(join(none, "settings.json")), "a missing settings.json is not created");
	});

	test("invalid settings.json is left untouched and so is the copy it may point to", () => {
		const store = join(root, "bad", "store");
		const agentDir = join(root, "bad", "agent");
		oldCopy(store);
		write(agentDir, "{ nope");
		assert.deepEqual(removeLegacyMegamind({ store, agentDir, ...quiet }), { settingsUpdated: false, removed: [], deletedCopy: false });
		assert.equal(read(agentDir), "{ nope");
		assert.ok(existsSync(join(legacyMegamindPath(store), "index.ts")));
	});
	console.log(`${checks} checks passed`);
} finally {
	rmSync(root, { recursive: true, force: true });
}
