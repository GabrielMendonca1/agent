#!/usr/bin/env node
// Upstream watch: the official CLI reaching @earendil-works/pi-durable is reported, directly, through an
// internal workspace, through devDependencies or a source import; v1.10.0's shape is not. Fixtures only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	findWatchHits, sourceImportsFromDir, sourceImportsFromGit, warnUpstreamWatch, workspacePackagesFromDir, workspacePackagesFromGit,
} from "./lib/upstream-watch.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const CLI = "@earendil-works/pi-coding-agent";
const CORE = "@earendil-works/pi-agent-core";
const DURABLE = "@earendil-works/pi-durable";
const root = mkdtempSync(join(tmpdir(), "upstream-watch-"));

function tree(name, { cli = {}, core = {}, files = {} } = {}) {
	const dir = join(root, name);
	const write = (path, text) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
	write("packages/coding-agent/package.json", JSON.stringify({ name: CLI, version: "1.0.0", dependencies: { [CORE]: "1.0.0", chalk: "6.0.0" }, ...cli }));
	write("packages/agent/package.json", JSON.stringify({ name: CORE, version: "1.0.0", dependencies: { "@earendil-works/pi-ai": "1.0.0" }, ...core }));
	write("packages/ai/package.json", JSON.stringify({ name: "@earendil-works/pi-ai", version: "1.0.0" }));
	write("packages/durable/package.json", JSON.stringify({ name: DURABLE, version: "1.2.3", dependencies: { "@earendil-works/pi-ai": "1.0.0" } }));
	write("packages/coding-agent/src/main.ts", 'import { Agent } from "@earendil-works/pi-agent-core";\n// Pi Durable (@earendil-works/pi-durable) is mentioned in prose only.\n');
	write("packages/coding-agent/examples/tsconfig.json", `{"paths":{"${DURABLE}":["../../durable/src"]}}`);
	for (const [path, text] of Object.entries(files)) write(path, text);
	return dir;
}
const hitsOf = (dir) => findWatchHits(workspacePackagesFromDir(dir), CLI, { sourceImports: sourceImportsFromDir(dir) });

try {
	// v1.10.0: durable is a sibling workspace, only examples and prose mention it.
	assert.deepEqual(hitsOf(tree("today")), []);

	const direct = hitsOf(tree("direct", { cli: { dependencies: { [CORE]: "1.0.0", [DURABLE]: "1.2.3" } } }));
	assert.equal(direct.length, 1);
	assert.deepEqual(direct[0].via, [CLI, DURABLE]);
	assert.equal(direct[0].version, "1.2.3");
	assert.ok(direct[0].review.includes("tool-load-append"));

	const transitive = hitsOf(tree("transitive", { core: { dependencies: { [DURABLE]: "1.2.3" } } }));
	assert.deepEqual(transitive[0]?.via, [CLI, CORE, DURABLE]);

	const dev = hitsOf(tree("dev", { cli: { devDependencies: { [DURABLE]: "1.2.3" } } }));
	assert.equal(dev[0]?.dev, true);
	assert.equal(dev[0].via, null);

	const imported = hitsOf(tree("imported", { files: { "packages/coding-agent/src/core/session.ts": `import { Harness } from "${DURABLE}/harness";\n` } }));
	assert.deepEqual(imported[0]?.files, ["packages/coding-agent/src/core/session.ts"]);

	// A dev dependency of an internal workspace is not the CLI's.
	assert.deepEqual(hitsOf(tree("core-dev", { core: { devDependencies: { [DURABLE]: "1.2.3" } } })), []);

	// The updater/port hook: one warning per hit, nothing for a non-monorepo fixture.
	const lines = [];
	assert.equal(warnUpstreamWatch(join(root, "transitive"), CLI, { log: (line) => lines.push(line) }).length, 1);
	assert.match(lines.join("\n"), /UPSTREAM WATCH: .*pi-durable@1\.2\.3[\s\S]*pi-coding-agent -> @earendil-works\/pi-agent-core -> @earendil-works\/pi-durable/);
	assert.deepEqual(warnUpstreamWatch(mkdtempSync(join(root, "empty-")), CLI, { log: (line) => lines.push(line) }), []);

	// Git reads: the same answers from refs, without a checkout.
	const repo = tree("repo");
	const git = (...args) => { const r = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
	git("init", "-q"); git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "x", "--allow-empty");
	git("add", "-A"); git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "today");
	const before = git("rev-parse", "HEAD");
	writeFileSync(join(repo, "packages/coding-agent/src/main.ts"), `export * from "${DURABLE}";\n`);
	writeFileSync(join(repo, "packages/agent/package.json"), JSON.stringify({ name: CORE, version: "1.0.0", dependencies: { [DURABLE]: "1.2.3" } }));
	git("add", "-A"); git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "durable");
	const fromGit = (ref) => findWatchHits(workspacePackagesFromGit(repo, ref), CLI, { sourceImports: sourceImportsFromGit(repo, ref) });
	assert.deepEqual(fromGit(before), []);
	const after = fromGit("HEAD");
	assert.deepEqual(after[0]?.via, [CLI, CORE, DURABLE]);
	assert.deepEqual(after[0].files, ["packages/coding-agent/src/main.ts"]);

	// The command: exit 3 on a hit, 0 without, against the fixture clone.
	const run = (ref) => spawnSync(process.execPath, [join(here, "upstream-watch.mjs"), "--src", repo, "--no-fetch", "--ref", ref], { encoding: "utf8" });
	assert.equal(run(before).status, 0);
	const hit = run("HEAD");
	assert.equal(hit.status, 3, hit.stderr);
	assert.match(hit.stdout, /UPSTREAM WATCH/);
	console.log("upstream-watch: ok");
} finally {
	rmSync(root, { recursive: true, force: true });
}
