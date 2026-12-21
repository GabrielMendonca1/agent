// Upstream watch: says when the official CLI (packages/coding-agent) starts to depend on a package
// whose arrival changes what the overlay has to carry. Today the only entry is Pi Durable: the
// upstream CLI runs on pi-agent-core, and a move to pi-durable would make some overlay patches
// obsolete and others need a rewrite (docs/research/2026-12-21-pi-durable-cli.md).
//
// It only warns. The overlay still builds against such a release (pi-durable would be one more
// internal workspace, pinned like the others); the warning tells whoever ports it to look first.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const UPSTREAM_WATCH = [
	{
		package: "@earendil-works/pi-durable",
		why: "the CLI may be moving to Pi Durable (durable sessions, resumable code mode, structured tool results)",
		review: ["tool-load-append", "codemode-background", "codemode-typed-results", "mcp-structured-content", "stream-markdown", "garime-frame", "pi-account-env"],
		doc: "docs/research/2026-12-21-pi-durable-cli.md",
	},
	{
		package: "@earendil-works/djs",
		why: "pi-codemode runs scripts on djs instead of QuickJS (upstream branch djs-durable): the worker and runtime/execution.ts that codemode-background patches go away, and with them the outputSoFar marker of the pi-codemode release overlay",
		review: ["codemode-background", "release overlay pi-codemode", "codemode-typed-results"],
		doc: "docs/research/2026-12-21-pi-durable-cli.md",
	},
];

// Upstream branches whose head is recorded in scripts/upstream-watch.json: a branch that appears,
// moves, disappears or lands in main is reported. Landing is also caught by content, through the
// dependency watch above, because upstream usually lands work rebased or squashed.
export const UPSTREAM_BRANCH_WATCH = [
	{
		branch: "djs-durable",
		why: "replaces pi-codemode's QuickJS VM and worker with djs; breaks codemode-background and the pi-codemode release overlay",
		package: "@earendil-works/djs",
	},
];

const RUNTIME_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"];
const SOURCE_ROOT = "packages/coding-agent/src";
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/;

/** Workspace packages of a checkout: package name -> package.json. */
export function workspacePackagesFromDir(sourceDir) {
	const packages = new Map();
	const root = join(sourceDir, "packages");
	if (!existsSync(root)) return packages;
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const file = join(root, entry.name, "package.json");
		if (!entry.isDirectory() || !existsSync(file)) continue;
		const pkg = JSON.parse(readFileSync(file, "utf8"));
		if (typeof pkg.name === "string") packages.set(pkg.name, pkg);
	}
	return packages;
}

function gitOut(clone, args) {
	const result = spawnSync("git", ["-C", clone, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	return result.status === 0 ? result.stdout : null;
}

/** The same map read from a ref of a clone, without a checkout. */
export function workspacePackagesFromGit(clone, ref) {
	const packages = new Map();
	const listing = gitOut(clone, ["ls-tree", "--name-only", `${ref}:packages`]);
	if (listing === null) throw new Error(`cannot list packages/ at ${ref} in ${clone}`);
	for (const name of listing.split("\n").filter(Boolean)) {
		const text = gitOut(clone, ["show", `${ref}:packages/${name}/package.json`]);
		if (text === null) continue;
		const pkg = JSON.parse(text);
		if (typeof pkg.name === "string") packages.set(pkg.name, pkg);
	}
	return packages;
}

function importPattern(name) {
	const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
	// `from "x"`, `from "x/sub"`, `import("x")`, `require("x")`; comments and prose do not count.
	return new RegExp(`(?:from\\s*|import\\s*\\(\\s*|require\\s*\\(\\s*|import\\s+)["']${escaped}(?:/[^"']*)?["']`);
}

function walk(dir, files = []) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
		const path = join(dir, entry.name);
		if (entry.isDirectory()) walk(path, files);
		else if (SOURCE_FILE.test(entry.name)) files.push(path);
	}
	return files;
}

/** Files of the CLI's own source that import a watched package (a bundle can inline what package.json never declares). */
export function sourceImportsFromDir(sourceDir, names = UPSTREAM_WATCH.map((entry) => entry.package)) {
	const root = join(sourceDir, SOURCE_ROOT);
	const hits = new Map(names.map((name) => [name, []]));
	if (!existsSync(root)) return hits;
	for (const file of walk(root)) {
		const text = readFileSync(file, "utf8");
		for (const name of names) {
			if (text.includes(name) && importPattern(name).test(text)) hits.get(name).push(file.slice(sourceDir.length + 1).replaceAll("\\", "/"));
		}
	}
	return hits;
}

export function sourceImportsFromGit(clone, ref, names = UPSTREAM_WATCH.map((entry) => entry.package)) {
	const hits = new Map(names.map((name) => [name, []]));
	for (const name of names) {
		const listing = gitOut(clone, ["grep", "-l", "-F", name, ref, "--", SOURCE_ROOT]) ?? "";
		for (const line of listing.split("\n").filter(Boolean)) {
			const path = line.slice(line.indexOf(":") + 1);
			if (!SOURCE_FILE.test(path)) continue;
			const text = gitOut(clone, ["show", `${ref}:${path}`]) ?? "";
			if (importPattern(name).test(text)) hits.get(name).push(path);
		}
	}
	return hits;
}

/**
 * Where `root` reaches each watched package: runtime dependencies followed through internal
 * workspaces (pi-coding-agent -> pi-agent-core -> pi-durable counts), plus root's own devDependencies
 * (the bundle build inlines them), plus source imports.
 */
export function findWatchHits(packages, root, { watch = UPSTREAM_WATCH, sourceImports = new Map() } = {}) {
	const top = packages.get(root);
	if (!top) throw new Error(`workspace ${root} not found`);
	const paths = new Map();
	const queue = [[root, [root]]];
	const seen = new Set([root]);
	while (queue.length) {
		const [name, path] = queue.shift();
		const pkg = packages.get(name);
		for (const field of RUNTIME_FIELDS) {
			for (const dependency of Object.keys(pkg?.[field] ?? {})) {
				if (!paths.has(dependency)) paths.set(dependency, { via: [...path, dependency], field });
				if (packages.has(dependency) && !seen.has(dependency)) {
					seen.add(dependency);
					queue.push([dependency, [...path, dependency]]);
				}
			}
		}
	}
	const hits = [];
	for (const entry of watch) {
		const runtime = paths.get(entry.package);
		const dev = Object.hasOwn(top.devDependencies ?? {}, entry.package);
		const files = sourceImports.get(entry.package) ?? [];
		if (!runtime && !dev && files.length === 0) continue;
		hits.push({
			...entry,
			version: packages.get(entry.package)?.version ?? null,
			via: runtime?.via ?? null,
			field: runtime?.field ?? null,
			dev,
			files,
		});
	}
	return hits;
}

export function describeHit(hit) {
	const where = [];
	if (hit.via) where.push(`${hit.via.join(" -> ")} (${hit.field})`);
	if (hit.dev) where.push("devDependencies of the CLI (inlined by the bundle build)");
	if (hit.files.length) where.push(`imported by ${hit.files.slice(0, 5).join(", ")}${hit.files.length > 5 ? ` and ${hit.files.length - 5} more` : ""}`);
	return [
		`UPSTREAM WATCH: the official CLI now depends on ${hit.package}${hit.version ? `@${hit.version}` : ""}: ${hit.why}.`,
		...where.map((line) => `  via ${line}`),
		`  Review before porting: ${hit.review.join(", ")} (${hit.doc}).`,
	].join("\n");
}

/** Checks a checkout and prints one warning per hit on stderr. Never throws for a hit. */
export function warnUpstreamWatch(sourceDir, root, { log = console.warn, label = "" } = {}) {
	let hits;
	try {
		const packages = workspacePackagesFromDir(sourceDir);
		// Not a monorepo checkout (a test fixture): nothing to watch.
		if (packages.size === 0) return [];
		hits = findWatchHits(packages, root, { sourceImports: sourceImportsFromDir(sourceDir) });
	} catch (error) {
		log(`upstream watch skipped${label ? ` for ${label}` : ""}: ${error.message}`);
		return [];
	}
	for (const hit of hits) log(describeHit(hit));
	return hits;
}

/**
 * Each watched branch against its recorded head. `heads` maps branch -> sha from `git ls-remote`
 * (absent: no such branch); `isAncestor(sha, ref)` answers ancestry in the clone. States: `absent`
 * (no branch, none recorded), `same`, `appeared` (none recorded), `moved`, `gone` (recorded,
 * no longer on the remote), `merged` (its head is in `mainRef`). Every state but absent/same alerts.
 */
export function branchWatchReport({ watch = UPSTREAM_BRANCH_WATCH, heads, baseline = {}, isAncestor = () => false, mainRef = "origin/main" }) {
	return watch.map((entry) => {
		const head = heads.get(entry.branch) ?? null;
		const recorded = baseline[entry.branch] ?? null;
		let state;
		if (head && isAncestor(head, mainRef)) state = "merged";
		else if (!head) state = recorded ? "gone" : "absent";
		else if (!recorded) state = "appeared";
		else state = head === recorded ? "same" : "moved";
		return { ...entry, head, recorded, state, alert: !["absent", "same"].includes(state) };
	});
}

export function describeBranch(report) {
	const short = (sha) => (sha ? sha.slice(0, 10) : "none");
	const what = {
		absent: "does not exist",
		same: `unchanged at ${short(report.head)}`,
		appeared: `appeared at ${short(report.head)}`,
		moved: `moved ${short(report.recorded)} -> ${short(report.head)}${report.newCommits ? ` (${report.newCommits} new commit(s))` : ""}`,
		gone: `is gone (was ${short(report.recorded)}): merged under another history or deleted; check main for ${report.package}`,
		merged: `is merged into main (head ${short(report.head)}): port what it breaks, then drop it from UPSTREAM_BRANCH_WATCH`,
	}[report.state];
	return `${report.alert ? "UPSTREAM WATCH: " : ""}branch ${report.branch} ${what}${report.alert ? `\n  ${report.why}` : ""}`;
}
