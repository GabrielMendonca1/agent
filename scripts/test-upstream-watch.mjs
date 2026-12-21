#!/usr/bin/env node
// Upstream watch: the official CLI reaching @earendil-works/pi-durable or @earendil-works/djs is reported,
// directly, through an internal workspace, through devDependencies or a source import; v1.10.0's shape
// is not. A watched branch (djs-durable) is reported when it appears, moves, goes or is merged. Fixtures only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	branchWatchReport, describeBranch, findWatchHits, sourceImportsFromDir, sourceImportsFromGit, warnUpstreamWatch, workspacePackagesFromDir, workspacePackagesFromGit,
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

	// djs: pi-codemode on djs reaches the CLI through the workspace, as on upstream's djs-durable.
	const djs = hitsOf(tree("djs", { files: {
		"packages/codemode/package.json": JSON.stringify({ name: "@earendil-works/pi-codemode", version: "1.0.0", dependencies: { "@earendil-works/djs": "0.3.0" } }),
	}, cli: { dependencies: { [CORE]: "1.0.0", "@earendil-works/pi-codemode": "1.0.0" } } }));
	assert.equal(djs.length, 1);
	assert.equal(djs[0].package, "@earendil-works/djs");
	assert.deepEqual(djs[0].via, [CLI, "@earendil-works/pi-codemode", "@earendil-works/djs"]);
	assert.ok(djs[0].review.includes("codemode-background"));

	// Branch states, pure.
	const states = (heads, baseline, merged = false) => branchWatchReport({ heads: new Map(Object.entries(heads)), baseline, isAncestor: () => merged })[0];
	assert.equal(states({}, {}).state, "absent");
	assert.equal(states({}, {}).alert, false);
	assert.equal(states({ "djs-durable": "a" }, {}).state, "appeared");
	assert.equal(states({ "djs-durable": "a" }, { "djs-durable": "a" }).state, "same");
	assert.equal(states({ "djs-durable": "a" }, { "djs-durable": "a" }).alert, false);
	assert.equal(states({ "djs-durable": "b" }, { "djs-durable": "a" }).state, "moved");
	assert.equal(states({}, { "djs-durable": "a" }).state, "gone");
	assert.equal(states({ "djs-durable": "a" }, { "djs-durable": "a" }, true).state, "merged");
	assert.match(describeBranch(states({}, { "djs-durable": "a" })), /UPSTREAM WATCH: branch djs-durable is gone[\s\S]*@earendil-works\/djs/);

	// The command against a fixture upstream (`repo`) through a clone whose origin it is.
	const clone = join(root, "clone");
	const cloned = spawnSync("git", ["clone", "-q", "--no-checkout", repo, clone], { encoding: "utf8" });
	assert.equal(cloned.status, 0, cloned.stderr);
	const baseline = join(root, "baseline.json");
	const run = (...args) => spawnSync(process.execPath, [join(here, "upstream-watch.mjs"), "--src", clone, "--baseline", baseline, ...args], { encoding: "utf8" });
	const mainBranch = git("rev-parse", "--abbrev-ref", "HEAD");
	// Dependency alerts: exit 3 on a hit, 0 without; no branch yet, none recorded.
	assert.equal(run("--ref", before).status, 0, run("--ref", before).stdout);
	const hit = run("--ref", "origin/HEAD");
	assert.equal(hit.status, 3, hit.stderr);
	assert.match(hit.stdout, /UPSTREAM WATCH: the official CLI now depends on @earendil-works\/pi-durable/);
	// The branch appears: alert until accepted.
	git("checkout", "-q", "-b", "djs-durable", before);
	writeFileSync(join(repo, "djs.txt"), "djs 1\n");
	git("add", "-A"); git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "djs 1");
	const first = git("rev-parse", "HEAD");
	let out = run("--ref", before);
	assert.equal(out.status, 3, out.stdout + out.stderr);
	assert.match(out.stdout, /branch djs-durable appeared/);
	out = run("--ref", before, "--accept");
	assert.equal(out.status, 0, out.stdout + out.stderr);
	assert.equal(JSON.parse(readFileSync(baseline, "utf8")).branches["djs-durable"], first);
	assert.match(run("--ref", before).stdout, /branch djs-durable unchanged/);
	// It moves, with its count of new commits.
	writeFileSync(join(repo, "djs.txt"), "djs 2\n");
	git("add", "-A"); git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "djs 2");
	out = run("--ref", before);
	assert.equal(out.status, 3);
	assert.match(out.stdout, /branch djs-durable moved .* \(1 new commit\(s\)\)/);
	run("--ref", before, "--accept");
	// It lands in main by a merge: merged.
	git("checkout", "-q", mainBranch);
	git("-c", "user.email=t@t", "-c", "user.name=t", "merge", "-q", "--no-edit", "djs-durable");
	out = run("--ref", before);
	assert.equal(out.status, 3);
	assert.match(out.stdout, /branch djs-durable is merged into main/);
	// It is deleted after a squash: gone.
	git("branch", "-D", "djs-durable");
	out = run("--ref", before);
	assert.equal(out.status, 3);
	assert.match(out.stdout, /branch djs-durable is gone/);
	// GitHub Actions: annotations and the job summary.
	const summary = join(root, "summary.md");
	const ci = spawnSync(process.execPath, [join(here, "upstream-watch.mjs"), "--src", clone, "--baseline", baseline, "--ref", before], {
		encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: summary },
	});
	assert.equal(ci.status, 3);
	assert.match(ci.stdout, /^::error title=upstream watch::UPSTREAM WATCH: branch djs-durable is gone/m);
	assert.match(readFileSync(summary, "utf8"), /## Upstream watch\n\n- UPSTREAM WATCH: branch djs-durable is gone/);
	// Could not check: exit 2 with a warning annotation, not an error.
	const broken = spawnSync(process.execPath, [join(here, "upstream-watch.mjs"), "--src", join(root, "missing"), "--no-fetch"], {
		encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "true" },
	});
	assert.equal(broken.status, 2);
	assert.match(broken.stdout, /^::warning title=upstream watch could not check::/m);
	console.log("upstream-watch: ok");
} finally {
	rmSync(root, { recursive: true, force: true });
}
