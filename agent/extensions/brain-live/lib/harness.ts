// harness: which project a hidden helper may work in.
//
// A hidden helper (subagent, swarm, background agent job) that edits or runs
// code belongs to the session's own repository. Work in another repository
// goes to a visible session there, opened only through Megamind's
// session_start (megamind_session start); mm decides whether it is an App tab or a
// standalone Agent. Read-only research in another repository stays allowed.
// One module decides "same project" for every tool, so the rule cannot drift.
import { execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";

export type Project = {
	/** Identity: the git common dir (every worktree of a repo shares it), else the real directory. */
	key: string;
	/** Main checkout of the repository (what `--repo path:` names), else the directory. */
	root: string;
	git: boolean;
};

const real = (dir: string) => { try { return realpathSync(dir); } catch { return resolve(dir); } };

export function project(dir: string): Project {
	let at = real(dir);
	try { if (!statSync(at).isDirectory()) at = dirname(at); } catch { /* a missing path keeps its text */ }
	try {
		const common = execFileSync("git", ["-C", at, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
			encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000,
		}).trim();
		if (common) {
			const key = real(common);
			return { key, root: basename(key) === ".git" ? dirname(key) : key, git: true };
		}
	} catch { /* not a repository */ }
	return { key: at, root: at, git: false };
}

const inside = (child: string, parent: string) => {
	const rel = relative(parent, child);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/** The other project when `target` is outside the session's repository; undefined for same-repo work. */
export function otherProject(sessionCwd: string, target: string | undefined): { session: Project; target: Project } | undefined {
	if (!target) return undefined;
	const absolute = resolve(sessionCwd, target);
	const session = project(sessionCwd);
	const other = project(absolute);
	if (other.key === session.key) return undefined;
	// A folder under a non-git session (or an untracked subfolder) is still this project.
	if (!other.git && inside(real(absolute), session.git ? session.root : session.key)) return undefined;
	return { session, target: other };
}

/** Refusal shared by subagent, swarm and jobs: the reason and the one next step. Never opens anything itself. */
export function crossProjectRefusal(tool: string, found: { session: Project; target: Project }): string {
	return [
		`cross_project: ${tool} would edit or run code hidden in ${found.target.root}, a different project from this session (${found.session.root}). Hidden helpers that edit or execute stay in this session's repository; read-only research (scout, planner, reviewer) may look elsewhere.`,
		`Next: megamind_session({ action: "start", project_id: <its Megamind project id>, prompt: <brief>, worktree: true }). mm opens a visible session in that project (an App tab when the App is connected, a standalone Agent otherwise) and its result returns to this session.`,
	].join("\n");
}

const AGENT_CLI = /^(?:pi|agent|claude|codex|gemini|agy|opencode|aider)$/u;

/**
 * Directory a background shell command runs an agent CLI in, when it changes
 * directory first (`cd DIR && pi -p ...`, `pi --cwd DIR`, `git -C`-style
 * `-C DIR`). Commands that start no agent stay ordinary jobs.
 */
export function agentJobDir(command: string): string | undefined {
	let dir: string | undefined;
	let agent: string | undefined;
	for (const segment of command.split(/&&|\|\||;|\|/u)) {
		const words = segment.trim().match(/'[^']*'|"[^"]*"|\S+/gu)?.map((word) => word.replace(/^(['"])(.*)\1$/u, "$2")) ?? [];
		let i = 0;
		while (words[i] && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[i]!)) i++;
		if (words[i] === "cd" || words[i] === "pushd") { if (words[i + 1]) dir = dir && !isAbsolute(words[i + 1]!) && !words[i + 1]!.startsWith("~") ? resolve(dir, words[i + 1]!) : words[i + 1]; continue; }
		if (words[i] === "env" || words[i] === "exec" || words[i] === "nohup" || words[i] === "npx") i++;
		const name = words[i] ? basename(words[i]!) : "";
		if (!AGENT_CLI.test(name)) continue;
		agent = name;
		const flag = words.findIndex((word, at) => at > i && (word === "--cwd" || word === "-C" || word === "--cd"));
		if (flag > 0 && words[flag + 1]) dir = words[flag + 1];
		const joined = words.slice(i + 1).find((word) => word.startsWith("--cwd="));
		if (joined) dir = joined.slice("--cwd=".length);
	}
	if (!agent || !dir) return undefined;
	return dir.startsWith("~") ? dir.replace(/^~/u, process.env.HOME || process.env.USERPROFILE || "~") : dir;
}

