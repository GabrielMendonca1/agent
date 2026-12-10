#!/usr/bin/env node
// Installs the LTS harness as its own Pi profile. Files are copied, not linked,
// so an agent working on this repo cannot change the harness it runs in.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const source = dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const target = resolve(arg("--dir", join(homedir(), ".agent-lts")));
const from = resolve(arg("--from", join(homedir(), ".agent")));
const readJson = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {});

mkdirSync(target, { recursive: true });
for (const dir of ["extensions", "lib"]) {
	rmSync(join(target, dir), { recursive: true, force: true });
	cpSync(join(source, dir), join(target, dir), { recursive: true });
}
cpSync(join(source, "SYSTEM.md"), join(target, "SYSTEM.md"));

// Skills that ship with the runtime; the user's own stay in ~/.agents/skills. /handoff is gone, so its skill is too.
rmSync(join(target, "skills"), { recursive: true, force: true });
for (const group of ["dev", "system", "design"]) {
	const dir = join(source, "..", "agent", "skills", group);
	for (const name of existsSync(dir) ? readdirSync(dir) : []) {
		if (name !== "handoff") cpSync(join(dir, name), join(target, "skills", name), { recursive: true });
	}
}

// The model choice starts as a copy of the source profile's; harness keys win; other user settings stay.
const settingsPath = join(target, "settings.json");
const inherited = Object.fromEntries(Object.entries(readJson(join(from, "settings.json"))).filter(([key]) => ["defaultProvider", "defaultModel", "defaultThinkingLevel"].includes(key)));
writeFileSync(settingsPath, JSON.stringify({ ...inherited, ...readJson(settingsPath), ...readJson(join(source, "settings.json")) }, null, "\t") + "\n");

// The provider login is shared with the source profile by link; its contents are never copied.
const auth = join(from, "auth.json");
if (!existsSync(join(target, "auth.json")) && existsSync(auth)) symlinkSync(auth, join(target, "auth.json"));
console.log("LTS profile installed at " + target);
