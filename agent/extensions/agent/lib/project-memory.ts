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

// Approved GitHub projects only. SHA-256 of lowercase owner/repo keeps private
// names out of the public distribution. These identifiers are not credentials.
const managed = new Set([
	"212cf2cbd42aafeaa9daa536e63140f2501cb77878b52287901d1d3adf8b102c",
	"d8bf7202c508d792e8460915d415dda423526995060a38baeca6538dd51beaf0",
	"8aa9562b5e2fa2299d283b00217a387eb45864ba3d9185cca18152e3f4e60a8a",
	"7329e9e297f659ec925f1e4cda6c4afba15aa43ed31258bce5b9fd9e901d0dd7",
	"85d2eb147c8fc31b2f5ebd9773ab646b9d3be4d5780c5dcdca328409cbdbbd70",
	"5e820455bbe8a44eea906153ffcc8f3ebddd8a1866eabb8a8ce445781c5d2272",
	"a5430867a01970e96c8b759b6f940aa17c619b084b646b043e7671b0d2d46641",
	"2c5d515f58367b21e9243c0ebb234d4bdd0c86081271f52f5144bfc65c7dfa37",
]);

async function managedOrigin(root: string) {
	// Ask Git for the effective URLs (including rewrites). Reject multiple
	// destinations, forks, credentials, local paths and non-GitHub hosts.
	const identify = async (push: boolean) => {
		const url = await git(root, ["remote", "get-url", "--all", ...(push ? ["--push"] : []), "origin"]);
		const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9-]+\/[a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(url);
		if (!match) return;
		return createHash("sha256").update(match[1].toLowerCase()).digest("hex");
	};
	const [source, target] = await Promise.all([identify(false), identify(true)]);
	if (source && source === target && managed.has(source)) return source;
	// Don't let an older clone's explicit `origin` setting silently fall back
	// to manual publishing when a managed repository has a different push URL.
	if ((source && managed.has(source)) || (target && managed.has(target))) return false;
}

export async function openMemory(cwd: string, remote?: string) {
	const root = await realpath(await git(cwd, ["rev-parse", "--show-toplevel"]));
	remote ??= await git(root, ["config", "--local", "--get", "agent.memoryRemote"]).catch(error => {
		if (error.code !== 1) throw error;
		return undefined;
	});
	const project = remote === undefined || remote === "origin" ? await managedOrigin(root).catch(() => false as const) : undefined;
	if (project) remote = "origin";
	if (project === false || remote === "0" || remote === "") remote = undefined;
	if (remote && !project) {
		if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(remote)) throw Error("Expected Git remote name");
		await git(root, ["remote", "get-url", remote]);
	}
	const memory = new ProjectMemory(root, remote, project || undefined);
	// A failed cache validation must not permanently prevent a fresh fetch.
	memory.rows = await snapshot(root, memory.ref).then(s => s.rows, error => {
		if (remote) return [];
		throw error;
	});
	return memory;
}

export class ProjectMemory {
	root: string;
	remote?: string;
	ref: string;
	rows: Lesson[] = [];
	readonly project?: string;
	constructor(root: string, remote?: string, project?: string) {
		this.root = root;
		this.remote = remote;
		this.project = project;
		// Never publish local lessons or reuse another project's cached snapshot.
		this.ref = project ? `refs/agent/managed/${project}` : remote ? `refs/agent/shared/${remote}` : REF;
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
					// A managed clone may update a seeded ref, never create one. Origin
					// can change while the session is open, including its push URL.
					if (this.project && (!oid || await managedOrigin(this.root) !== this.project)) return;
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
