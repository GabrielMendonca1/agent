import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { looksSecret } from "./secret-scan.ts";

// A snapshot, not a log. One current lesson per path. The blob is shared by linked
// worktrees; only the worktree whose file matches the evidence can use a lesson.
const REF = "refs/agent/memory";
const BYTES = 16 * 1024;
export type Lesson = { path: string; hash: string; fact: string };

function git(cwd: string, args: string[], input?: string): Promise<string> {
	return new Promise((ok, fail) => {
		const child = execFile("git", ["--no-replace-objects", ...args], {
			cwd, timeout: args[0] === "fetch" || args[0] === "push" ? 10_000 : 1500, maxBuffer: BYTES, encoding: "utf8", windowsHide: true,
			env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
		}, (error, stdout) => error ? fail(error) : ok(stdout.trim()));
		child.stdin?.on("error", fail).end(input);
	});
}

function safePath(path: string) {
	return /^[\w@+.-][\w@+./-]{0,119}$/.test(path) && !path.split("/").some(p => !p || p.startsWith(".")) && !looksSecret(path);
}

export function safeFact(text: string) {
	return typeof text === "string" && !!text.trim() && Buffer.byteLength(text) <= 120
		&& !/[\p{C}<>]|https?:|@|\/Users\/|\/home\/|\[megamind\]/iu.test(text) && !looksSecret(text);
}

async function evidence(root: string, path: string) {
	const file = join(root, path);
	if (await realpath(file) !== file) return;
	const stat = await lstat(file);
	if (!stat.isFile() || stat.size > 1024 * 1024) return;
	return createHash("sha256").update(await readFile(file)).digest("hex");
}

async function snapshot(root: string, ref: string) {
	const oid = await git(root, ["rev-parse", "--verify", "--quiet", ref]).catch(error => {
		if (error.code === 1) return "";
		throw error;
	});
	const rows: Lesson[] = oid ? JSON.parse(await git(root, ["cat-file", "blob", oid])) : [];
	if (!Array.isArray(rows) || rows.length > 64 || !rows.every(row => row && typeof row.path === "string"
		&& safePath(row.path) && safeFact(row.fact) && typeof row.hash === "string" && /^[a-f0-9]{64}$/.test(row.hash))) throw Error("Invalid project memory");
	return { oid, rows: rows.map(({ path, hash, fact }) => ({ path, hash, fact })) };
}

const ignore = new Set("the and or for how can that this with why what where when should could would from please change check project agent file files work using use fix update make read not does about need before after src lib tests test mjs json index main docs core".split(" "));
function words(text: string) {
	return new Set((text.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().match(/[\p{L}\d]{3,}/gu) ?? []).filter(w => !ignore.has(w)));
}

export async function openMemory(cwd: string, remote?: string) {
	const root = await realpath(await git(cwd, ["rev-parse", "--show-toplevel"]));
	// Sharing is a clone-local decision. A tracked file cannot opt users into publishing.
	remote ??= await git(root, ["config", "--local", "--get", "agent.memoryRemote"]).catch(() => undefined);
	if (remote === "0" || remote === "") remote = undefined;
	if (remote) {
		if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(remote)) throw Error("Expected Git remote name");
		await git(root, ["remote", "get-url", remote]);
	}
	const memory = new ProjectMemory(root, remote);
	memory.rows = (await snapshot(root, memory.ref)).rows;
	return memory;
}

export class ProjectMemory {
	root: string;
	remote?: string;
	ref: string;
	rows: Lesson[] = [];
	constructor(root: string, remote?: string) {
		this.root = root;
		this.remote = remote;
		// Never publish private lessons when switching on team sharing.
		this.ref = remote ? `refs/agent/shared/${remote}` : REF;
	}

	async refresh() {
		if (!this.remote) return;
		await git(this.root, ["fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", this.remote, `+${REF}:${this.ref}`]);
		this.rows = (await snapshot(this.root, this.ref)).rows;
	}

	path(cwd: string, input: string) {
		return relative(this.root, resolve(cwd, input)).split(sep).join("/");
	}

	// No Git, provider, or remote on the query path. Auto requires a path or two
	// meaningful terms. Explicit queries allow one term and can revisit old hits.
	async search(query: string, seen?: Set<string>, paths: string[] = []): Promise<Lesson[]> {
		if (!this.rows.length) return [];
		const text = query.slice(0, 2048).toLowerCase();
		const terms = words(query.slice(0, 2048));
		const names = new Set(text.split(/[\s`'"(),:]+/));
		const specific = !seen && this.rows.some(row => text.trim() === row.path.toLowerCase());
		const ranked = this.rows.map(row => {
			if (seen?.has(row.path)) return { row, score: 0 };
			const keys = words(`${row.path} ${row.fact}`);
			const hits = [...terms].filter(t => keys.has(t)).length;
			const exact = paths.includes(row.path) || names.has(row.path.toLowerCase());
			return { row, score: exact ? 1000 + hits : !specific && hits >= (seen ? 2 : 1) ? hits : 0 };
		}).filter(r => r.score).sort((a, b) => b.score - a.score);
		if (!ranked.length) return [];
		const matches = await this.verified(ranked.slice(0, 4).map(r => r.row));
		return matches.slice(0, seen ? 1 : 3);
	}

	async verified(rows: Lesson[]): Promise<Lesson[]> {
		if (!rows.length) return [];
		const check = Promise.all(rows.map(async row => {
			const hash = await evidence(this.root, row.path).catch(() => undefined);
			return hash === row.hash ? row : undefined;
		}));
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const timeout = new Promise<(Lesson | undefined)[]>(resolve => { timer = setTimeout(() => resolve([]), 20); });
			return (await Promise.race([check, timeout])).filter((r): r is Lesson => !!r);
		} finally { clearTimeout(timer); }
	}

	async tracked(path: string) {
		if (!safePath(path)) return;
		await git(this.root, ["ls-files", "--error-unmatch", "--", path]);
		return evidence(this.root, path);
	}

	async remember(lesson: Lesson, base: Lesson | undefined) {
		if (!safeFact(lesson.fact) || !lesson.hash || await this.tracked(lesson.path) !== lesson.hash) return;
		// Compare-and-swap: never overwrite a concurrent update using an old snapshot.
		for (let attempt = 0; attempt < 3; attempt++) {
			const { oid, rows } = await snapshot(this.root, this.ref);
			const prior = rows.find(r => r.path === lesson.path);
			if (prior?.hash === lesson.hash && prior.fact === lesson.fact) return;
			if (prior?.hash !== base?.hash || prior?.fact !== base?.fact) return;
			const next = [lesson, ...rows.filter(r => r.path !== lesson.path)].slice(0, 64);
			while (Buffer.byteLength(JSON.stringify(next)) > BYTES) next.pop();
			const hash = await git(this.root, ["hash-object", "-w", "--stdin"], JSON.stringify(next));
			try {
				if (this.remote) {
					await git(this.root, ["push", "--no-follow-tags", "--recurse-submodules=no",
						`--force-with-lease=${REF}:${oid}`, this.remote, `${hash}:${REF}`]);
				}
				await git(this.root, ["update-ref", "--no-deref", this.ref, hash, oid]);
				this.rows = next;
				return;
			} catch (error) {
				if (attempt === 2) throw error;
				await this.refresh();
			}
		}
	}
}
