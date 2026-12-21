#!/usr/bin/env node
// Upstream watch without a checkout or a build. Two kinds of alert:
//  - a watched package reached by the official CLI (packages/coding-agent) at the newest v* tag
//    and origin/main: @earendil-works/pi-durable (the CLI moving to Pi Durable) and
//    @earendil-works/djs (code mode leaving QuickJS);
//  - a watched upstream branch (djs-durable) that appeared, moved, disappeared or was merged,
//    against the heads recorded in scripts/upstream-watch.json (`--accept` records the current ones).
// Exit 0: nothing new; 3: an alert (the weekly workflow fails on it); 2: could not check.
import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
	branchWatchReport, describeBranch, describeHit, findWatchHits, sourceImportsFromGit, UPSTREAM_BRANCH_WATCH, workspacePackagesFromGit,
} from "./lib/upstream-watch.mjs";

const USAGE = `usage: node scripts/upstream-watch.mjs [--ref <ref>]... [--src <clone>] [--baseline <file>] [--no-fetch] [--accept] [--json]

--ref       refs to inspect for watched dependencies (default: the newest v* tag and origin/main)
--src       clone to read (default: the port cache, ~/.cache/arca-pi/pi; cloned when missing)
--baseline  recorded branch heads (default: scripts/upstream-watch.json)
--accept    record the current heads of the watched branches in the baseline, then report
exit        0 nothing new, 3 alert, 2 could not check`;

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(readFileSync(join(repoRoot, "overlay", "manifest.json"), "utf8"));
const fail = (message) => { console.error(message); if (process.env.GITHUB_ACTIONS) console.log(`::warning title=upstream watch could not check::${message.split("\n")[0]}`); process.exit(2); };

const options = { refs: [], fetch: true, json: false, accept: false, baseline: join(repoRoot, "scripts", "upstream-watch.json") };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
	const arg = argv[i];
	if (arg === "-h" || arg === "--help") { console.log(USAGE); process.exit(0); }
	else if (arg === "--ref") options.refs.push(argv[++i] ?? fail("--ref needs a value"));
	else if (arg === "--src") options.src = argv[++i] ?? fail("--src needs a value");
	else if (arg === "--baseline") options.baseline = argv[++i] ?? fail("--baseline needs a value");
	else if (arg === "--no-fetch") options.fetch = false;
	else if (arg === "--accept") options.accept = true;
	else if (arg === "--json") options.json = true;
	else fail(`unknown argument: ${arg}\n${USAGE}`);
}

function git(args, { allowFailure = false } = {}) {
	const result = spawnSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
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

// The upstream default branch: origin/HEAD when the clone knows it, else origin/main.
const mainRef = git(["-C", clone, "rev-parse", "--verify", "--quiet", "--abbrev-ref", "origin/HEAD"], { allowFailure: true }) || "origin/main";

// Watched dependencies at each ref.
const refs = options.refs.length ? options.refs : [
	git(["-C", clone, "tag", "--list", "v*", "--sort=-v:refname"]).split("\n").find(Boolean),
	mainRef,
].filter(Boolean);
const report = { refs: [], branches: [] };
for (const ref of refs) {
	const commit = git(["-C", clone, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { allowFailure: true });
	if (!commit) fail(`unknown ref ${ref} in ${clone}`);
	try {
		const hits = findWatchHits(workspacePackagesFromGit(clone, commit), manifest.officialPackage, { sourceImports: sourceImportsFromGit(clone, commit) });
		report.refs.push({ ref, commit, hits });
	} catch (error) {
		fail(`${ref}: ${error.message}`);
	}
}

// Watched branches against the recorded heads.
let baseline = {};
if (existsSync(options.baseline)) {
	try { baseline = JSON.parse(readFileSync(options.baseline, "utf8")).branches ?? {}; } catch (error) { fail(`${options.baseline}: ${error.message}`); }
}
const heads = new Map();
const listing = git(["-C", clone, "ls-remote", "--heads", "origin", ...UPSTREAM_BRANCH_WATCH.map((entry) => `refs/heads/${entry.branch}`)]);
for (const line of listing.split("\n").filter(Boolean)) {
	const [sha, name] = line.split(/\s+/);
	heads.set(name.replace(/^refs\/heads\//, ""), sha);
}
for (const [branch, sha] of heads) {
	// The head's history, so ancestry and the count of new commits can be answered.
	if (options.fetch) git(["-C", clone, "fetch", "--quiet", "--force", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { allowFailure: true });
}
const isAncestor = (sha, ref) => spawnSync("git", ["-C", clone, "merge-base", "--is-ancestor", sha, ref], { stdio: "ignore" }).status === 0;
report.branches = branchWatchReport({ heads, baseline: options.accept ? Object.fromEntries(heads) : baseline, isAncestor, mainRef });
for (const entry of report.branches) {
	if (entry.state === "moved") {
		const count = git(["-C", clone, "rev-list", "--count", `${entry.recorded}..${entry.head}`], { allowFailure: true });
		if (count !== null) entry.newCommits = Number(count);
	}
}
if (options.accept) {
	writeFileSync(options.baseline, `${JSON.stringify({ branches: Object.fromEntries(UPSTREAM_BRANCH_WATCH.map((entry) => [entry.branch, heads.get(entry.branch) ?? null])) }, null, "\t")}\n`);
	console.log(`recorded the heads of ${UPSTREAM_BRANCH_WATCH.map((entry) => entry.branch).join(", ")} in ${options.baseline}`);
}

const alerts = [
	...report.refs.flatMap(({ ref, hits }) => hits.map((hit) => `${ref}: ${describeHit(hit)}`)),
	...report.branches.filter((entry) => entry.alert).map(describeBranch),
];
if (options.json) console.log(JSON.stringify({ ...report, alerts: alerts.length }, null, 2));
else {
	for (const { ref, commit, hits } of report.refs) {
		console.log(`${ref} (${commit.slice(0, 10)}): ${hits.length ? "" : "no watched dependency"}`);
		for (const hit of hits) console.log(describeHit(hit));
	}
	for (const entry of report.branches) console.log(describeBranch(entry));
	if (alerts.length && !options.accept && report.branches.some((entry) => entry.alert)) {
		console.log("After reviewing a branch change: node scripts/upstream-watch.mjs --accept, and commit scripts/upstream-watch.json.");
	}
}
if (process.env.GITHUB_ACTIONS) {
	for (const alert of alerts) console.log(`::error title=upstream watch::${alert.replaceAll("\n", "%0A")}`);
	if (process.env.GITHUB_STEP_SUMMARY) {
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Upstream watch\n\n${alerts.length ? alerts.map((alert) => `- ${alert.replaceAll("\n", "<br>")}`).join("\n") : "Nothing new."}\n`);
	}
}
process.exitCode = alerts.length ? 3 : 0;
