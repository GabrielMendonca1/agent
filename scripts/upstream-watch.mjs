#!/usr/bin/env node
// Says whether the official CLI (packages/coding-agent) depends on a watched package at upstream
// refs, without a checkout or a build: the newest release tag and origin/main by default.
// Exit 0: nothing found; 3: a watched dependency appeared (for cron/CI); 2: could not check.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { describeHit, findWatchHits, sourceImportsFromGit, workspacePackagesFromGit } from "./lib/upstream-watch.mjs";

const USAGE = `usage: node scripts/upstream-watch.mjs [--ref <ref>]... [--src <clone>] [--no-fetch] [--json]

Checks packages/coding-agent of the official Pi repository at each ref (default: the newest
v* tag and origin/main) for a dependency on @earendil-works/pi-durable: runtime dependencies
through internal workspaces, devDependencies inlined by the bundle, and source imports.
--src   clone to read (default: the port cache, ~/.cache/arca-pi/pi, cloned when missing)
exit    0 none, 3 found, 2 could not check`;

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(readFileSync(join(repoRoot, "overlay", "manifest.json"), "utf8"));
const fail = (message) => { console.error(message); process.exit(2); };

const options = { refs: [], fetch: true, json: false };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
	const arg = argv[i];
	if (arg === "-h" || arg === "--help") { console.log(USAGE); process.exit(0); }
	else if (arg === "--ref") options.refs.push(argv[++i] ?? fail("--ref needs a value"));
	else if (arg === "--src") options.src = argv[++i] ?? fail("--src needs a value");
	else if (arg === "--no-fetch") options.fetch = false;
	else if (arg === "--json") options.json = true;
	else fail(`unknown argument: ${arg}\n${USAGE}`);
}

function git(args, { allowFailure = false } = {}) {
	const result = spawnSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	if (result.status !== 0 && !allowFailure) fail(`git ${args.join(" ")} failed: ${(result.stderr || "").trim()}`);
	return result.status === 0 ? result.stdout.trim() : null;
}

const clone = options.src ?? join(process.env.ARCA_PI_CACHE ?? join(homedir(), ".cache", "arca-pi"), "pi");
if (!existsSync(clone)) {
	if (options.src) fail(`--src does not exist: ${clone}`);
	mkdirSync(dirname(clone), { recursive: true });
	git(["clone", "--no-checkout", "--filter=blob:none", manifest.officialRepository, clone]);
}
if (options.fetch) git(["-C", clone, "fetch", "--quiet", "--force", "--tags", "origin"]);

const refs = options.refs.length ? options.refs : [
	git(["-C", clone, "tag", "--list", "v*", "--sort=-v:refname"]).split("\n").find(Boolean),
	"origin/main",
].filter(Boolean);

const report = [];
for (const ref of refs) {
	const commit = git(["-C", clone, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFailure: true });
	if (!commit) fail(`unknown ref ${ref} in ${clone}`);
	let hits;
	try {
		hits = findWatchHits(workspacePackagesFromGit(clone, commit), manifest.officialPackage, { sourceImports: sourceImportsFromGit(clone, commit) });
	} catch (error) {
		fail(`${ref}: ${error.message}`);
	}
	report.push({ ref, commit, hits });
}

if (options.json) console.log(JSON.stringify(report, null, 2));
else for (const { ref, commit, hits } of report) {
	console.log(`${ref} (${commit.slice(0, 10)}): ${hits.length ? "" : "no watched dependency"}`);
	for (const hit of hits) console.log(describeHit(hit));
}
process.exitCode = report.some((entry) => entry.hits.length) ? 3 : 0;
