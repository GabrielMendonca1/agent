#!/usr/bin/env node
// Lint rules (scripts/static/rules.mjs) and types over the shipped code. The tools are pinned in
// scripts/static/package-lock.json and installed on first use; nothing here reaches the release.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findTestPiRoot } from "./lib/test-pi-root.mjs";
import { lint, rules } from "./static/rules.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const tools = join(repo, "scripts/static");
if (!existsSync(join(tools, "node_modules/typescript"))) {
	const npm = spawnSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: tools, encoding: "utf8", shell: process.platform === "win32", env: process.env });
	assert.equal(npm.status, 0, `npm ci in scripts/static failed:\n${npm.stderr}`);
}
const ts = createRequire(join(tools, "package.json"))("typescript");

// Every rule proves itself first: it catches its bad samples and accepts its good ones.
for (const rule of rules) {
	const run = source => lint({ ts, file: rule.file ?? "scripts/sample.mjs", source, only: rule });
	for (const source of rule.bad) assert.ok(run(source).length, `${rule.name} no longer catches: ${source}`);
	for (const source of rule.good) assert.deepEqual(run(source), [], `${rule.name} rejects correct code: ${source}`);
}

assert.equal(lint({ ts, file: "scripts/sample.mjs", source: "import a from 'node:fs';\n#!/usr/bin/env node\n" })[0]?.rule, "syntax");

const git = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "agent", "scripts"], { cwd: repo, encoding: "utf8", maxBuffer: 1 << 26 });
assert.equal(git.status, 0, git.stderr);
const files = git.stdout.split("\0").filter(file => /\.(ts|mjs)$/.test(file) && existsSync(join(repo, file)));
assert.ok(files.length > 50, "the file list looks empty");
const problems = files.flatMap(file => lint({ ts, file, source: readFileSync(join(repo, file), "utf8") }))
	.map(({ file, line, rule, why }) => `${file}:${line} ${rule}: ${why}`);

// Types: everything the Agent loads at run time, against the patched Pi it ships with.
const piRoot = findTestPiRoot();
const scope = resolve(piRoot, "..");
const typed = files.filter(file => file.startsWith("agent/") && !file.startsWith("agent/skills/"));
const options = {
	target: ts.ScriptTarget.ES2024, lib: ["lib.es2025.d.ts"], module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
	strict: true, noImplicitAny: false, useUnknownInCatchVariables: false, skipLibCheck: true, noEmit: true,
	allowJs: true, checkJs: true, maxNodeModuleJsDepth: 0, resolveJsonModule: true, allowImportingTsExtensions: true,
	types: ["node"], typeRoots: [join(tools, "node_modules/@types")],
	paths: {
		"@earendil-works/pi-coding-agent": [piRoot],
		"@earendil-works/*": [join(piRoot, "node_modules/@earendil-works/*"), join(scope, "*")],
		typebox: [join(piRoot, "node_modules/typebox")], "typebox/*": [join(piRoot, "node_modules/typebox/*")],
	},
};
// Scripts are loose JavaScript: there, only names and exports that do not exist are errors.
const MISSING_NAME = new Set([2304, 2305, 2307, 2552, 2614, 2724]);
const scripts = files.filter(file => file.startsWith("scripts/"));
const check = (names, extra) => ts.getPreEmitDiagnostics(ts.createProgram(names.map(file => join(repo, file)), { ...options, ...extra }));
for (const { file, start, code, messageText } of [...check(typed, {}), ...check(scripts, { strict: false }).filter(d => MISSING_NAME.has(d.code) && d.file?.fileName.includes("/scripts/"))]) {
	const where = file ? `${relative(repo, file.fileName)}:${file.getLineAndCharacterOfPosition(start).line + 1}` : "config";
	problems.push(`${where} TS${code}: ${ts.flattenDiagnosticMessageText(messageText, "\n").split("\n").slice(0, 3).join(" ").slice(0, 400)}`);
}

if (problems.length) {
	console.error(problems.join("\n"));
	console.error(`FAIL ${problems.length} problem(s). An intended exception needs \`// static-ok: <rule> <reason>\` beside it.`);
	process.exit(1);
}
console.log(`ok ${files.length} files linted, ${typed.length} typed, ${scripts.length} checked for missing names`);
