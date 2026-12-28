// The boundary: where the agent may write, and which credentials it may reach.
// Pure functions; extensions/boundary.ts applies them to bash, read, write and edit.
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const DEFAULT_TIMEOUT_S = 120;

// SYSTEM.md states the open boundary. With the sandbox on, the same sentence is replaced by what is true then.
export const OPEN_LINE = "Commands run with the user's credentials and full access to this machine.";
export const CLOSED_LINES = "Commands run in a sandbox: writes are limited to this project and its\nworktrees, and credentials are available only when the user granted\nthem for this run. A denied action returns an error.";
export const boundaryPrompt = (systemPrompt, closed) => (closed ? systemPrompt.replace(OPEN_LINE, CLOSED_LINES) : systemPrompt);

// Deepest existing ancestor resolved, so a not-yet-created file under a symlink lands on the real target.
export function canonical(path) {
	const absolute = resolve(path);
	if (existsSync(absolute)) return realpathSync(absolute);
	const parent = dirname(absolute);
	return parent === absolute ? absolute : join(canonical(parent), basename(absolute));
}

export const within = (path, root) => path === root || path.startsWith(`${root}/`);

// The agent's own provider tokens: never readable by the model, with or without a grant.
export function agentSecrets(agentDirs) {
	return {
		dirs: agentDirs.flatMap((root) => ["accounts.rotations", "secrets"].map((p) => join(root, p))),
		files: agentDirs.flatMap((root) => ["auth.json", "accounts.json", "accounts-mirror.json", "models.json"].map((p) => join(root, p))),
	};
}

// The user's credentials: reachable only after the "credentials" grant.
export function userCredentials(home) {
	return {
		dirs: ["Library/Keychains", ".ssh", ".aws", ".gnupg", ".config/gh", ".config/gcloud", ".kube"].map((p) => join(home, p)),
		files: [".netrc", ".git-credentials"].map((p) => join(home, p)),
		services: ["com.apple.SecurityServer", "com.apple.securityd", "com.apple.securityd.xpc", "com.apple.secd", "com.apple.security.agent", "com.apple.ctkd.token-client"],
	};
}

const TOKEN_ENV = /(_TOKEN|_SECRET|_PASSWORD|_API_KEY|_ACCESS_KEY|_KEY_ID)$|^(GH_TOKEN|GITHUB_TOKEN|SSH_AUTH_SOCK|NPM_TOKEN)$/i;
// Commands the agent runs get the user's environment, without the Agent's own preload and markers:
// otherwise every node program in bash would load the harness runtime.
const PRELOAD = /core[\\/]runtime\.mjs/;
const HARNESS_KEYS = /^(AGENT_RUNTIME_ENABLED|AGENT_PI_ROOT|AGENT_ARTIFACT(_ROOT)?|AGENT_JUICE_\w+|AGENT_SKILLS_BEFORE)$/;
export function userEnv(env) {
	const copy = {};
	for (const [k, v] of Object.entries(env)) if (!HARNESS_KEYS.test(k)) copy[k] = v;
	if (typeof copy.NODE_OPTIONS === "string") {
		const tokens = copy.NODE_OPTIONS.split(/\s+/).filter(Boolean);
		const kept = [];
		for (let i = 0; i < tokens.length; i++) {
			if (/^--(import|require)$/.test(tokens[i]) && PRELOAD.test(tokens[i + 1] ?? "")) { i++; continue; }
			if (/^--(import|require)=/.test(tokens[i]) && PRELOAD.test(tokens[i])) continue;
			kept.push(tokens[i]);
		}
		if (kept.length) copy.NODE_OPTIONS = kept.join(" ");
		else delete copy.NODE_OPTIONS;
	}
	return copy;
}

// Progress bars keep redrawing into a pipe and fill the output the model reads. A value the user set wins.
export const QUIET_ENV = Object.freeze({ TQDM_DISABLE: "1", PIP_PROGRESS_BAR: "off" });
export function quietEnv(env) {
	const copy = { ...env };
	for (const [k, v] of Object.entries(QUIET_ENV)) if (copy[k] === undefined) copy[k] = v;
	return copy;
}

export function scrubEnv(env, credentials) {
	if (credentials) return { ...env };
	return Object.fromEntries(Object.entries(env).filter(([name]) => !TOKEN_ENV.test(name)));
}

/** @param {{home: string, project: string[], worktrees: string, extra?: string[]}} roots */
export function writableRoots({ home, project, worktrees, extra = [] }) {
	const caches = ["Library/Caches", ".cache", ".npm", ".pnpm-store", "Library/pnpm", ".bun/install/cache", ".cargo/registry", ".cargo/git", "go/pkg"].map((p) => join(home, p));
	return [...new Set([...project, worktrees, "/private/tmp", "/private/var/folders", "/dev", ...caches, ...extra].map(canonical))];
}

// Set-uid tools cannot start inside a sandbox. These two only read process state, so they run outside it.
const INSPECTION_TOOLS = ["/bin/ps", "/usr/bin/top"];
const both = (paths) => [...new Set(paths.flatMap((p) => [resolve(p), canonical(p)]))];
const q = (value) => `"${value.replace(/[\\"]/g, (c) => `\\${c}`)}"`;

export function seatbeltProfile({ home, agentDirs, writable, credentials, sshSock }) {
	const secrets = agentSecrets(agentDirs);
	const user = userCredentials(home);
	const denyDirs = [...secrets.dirs, ...(credentials ? [] : user.dirs)];
	const denyFiles = [...secrets.files, ...(credentials ? [] : user.files)];
	const lines = ["(version 1)", "(allow default)"];
	if (!credentials) {
		lines.push(`(deny mach-lookup\n${user.services.map((s) => `  (global-name ${q(s)})`).join("\n")})`);
		if (sshSock) lines.push(`(deny network-outbound (literal ${q(sshSock)}))`);
	}
	lines.push(`(deny file-read* file-write*\n${[...both(denyDirs).map((p) => `  (subpath ${q(p)})`), ...both(denyFiles).map((p) => `  (literal ${q(p)})`)].join("\n")})`);
	lines.push(`(allow process-exec\n${INSPECTION_TOOLS.map((p) => `  (literal ${q(p)})`).join("\n")}\n  (with no-sandbox))`);
	lines.push(`(deny file-write*\n  (require-all\n${both(writable).map((p) => `    (require-not (subpath ${q(p)}))`).join("\n")}))`);
	return `${lines.join("\n")}\n`;
}

// Same rules for Pi's in-process file tools, which no OS sandbox covers.
export function fileDenial({ tool, path, cwd, home, agentDirs, writable, credentials }) {
	const target = canonical(resolve(cwd, path.replace(/^~(?=\/|$)/, home)));
	const secrets = agentSecrets(agentDirs);
	const user = credentials ? { dirs: [], files: [] } : userCredentials(home);
	const secret = [...secrets.dirs, ...user.dirs].map(canonical).some((dir) => within(target, dir))
		|| [...secrets.files, ...user.files].map(canonical).includes(target);
	if (secret) return `${target} holds credentials and is outside this run's grants.`;
	if (tool !== "read" && !writable.some((root) => within(target, root))) return `${target} is outside the writable roots of this run.`;
	return undefined;
}

/** @returns {{credentials: boolean, write: string[]}} */
export function parseGrants(text) {
	const grants = { credentials: false, write: /** @type {string[]} */ ([]) };
	for (const item of (text ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
		if (item === "credentials") grants.credentials = true;
		else if (item.startsWith("write:")) grants.write.push(item.slice(6));
		else throw new Error(`Unknown grant: ${item}`);
	}
	return grants;
}
