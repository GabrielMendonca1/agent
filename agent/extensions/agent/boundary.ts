import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createBashTool, getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULT_TIMEOUT_S, canonical, fileDenial, parseGrants, quietEnv, scrubEnv, seatbeltProfile, userEnv, writableRoots } from "./lib/boundary.mjs";
import { headAndTail } from "./lib/shell-output.mjs";
import { localBash, localWorkEnabled } from "../../core/local-work.mjs";

// The boundary limits what the agent may do, never how it works: bash runs under an OS
// sandbox, Pi's file tools follow the same rules, and the user widens both with grants.
export default function (pi: ExtensionAPI) {
	const cwd = process.cwd();
	const home = canonical(homedir());
	const agentDirs = [...new Set([getAgentDir(), join(home, ".agent"), join(home, ".pi", "agent")].map((p) => resolve(p)))];
	const worktrees = join(getAgentDir(), "worktrees");
	const grants = parseGrants(process.env.AGENT_GRANT);
	// Open by default (the user's decision of 10/12): the agent has the user's credentials and full access.
	// AGENT_LTS_SANDBOX=on closes it: sandboxed shell, path rules on the file tools, grants.
	const off = process.env.AGENT_LTS_SANDBOX !== "on";
	mkdirSync(worktrees, { recursive: true });

	const git = (...args: string[]) => {
		try { return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; }
	};
	// The project is the checkout, its shared .git and every worktree git already knows.
	const projectRoots = () => {
		const top = git("rev-parse", "--show-toplevel");
		if (!top) return [cwd];
		const common = resolve(cwd, git("rev-parse", "--git-common-dir"));
		const listed = git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));
		return [top, common, ...listed];
	};
	const roots = () => writableRoots({ home, project: projectRoots(), worktrees, extra: grants.write });

	// Open: Pi's own shell (the user's shellPath and prefix from settings), with the user's environment.
	const settings = (() => { try { return JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8")); } catch { return {}; } })();
	const native = {
		...(typeof settings.shellPath === "string" ? { shellPath: settings.shellPath.replace(/^~(?=$|[\\/])/, homedir()) } : {}),
		...(typeof settings.shellCommandPrefix === "string" ? { commandPrefix: settings.shellCommandPrefix } : {}),
		spawnHook: (context: any) => ({ ...context, env: { ...quietEnv(userEnv(context.env ?? process.env)), AGENT_WORKTREES: worktrees } }),
	};
	// Pi stops its shell group with SIGKILL. A managed command must give mm
	// SIGTERM first, so it can cancel its own, separate workload group.
	const supervised = (managed: boolean) => createBashTool(cwd, {
		...(off ? native : {}),
		spawnHook: (context: any) => {
			if (off) {
				const { env } = native.spawnHook(context);
				return { ...context, env, command: JSON.stringify([native.shellPath || "/bin/bash", "-c", context.command]) };
			}
			const env = { ...quietEnv(scrubEnv(userEnv(context.env ?? process.env), grants.credentials)), AGENT_WORKTREES: worktrees };
			if (process.platform !== "darwin") throw new Error("AGENT_LTS_SANDBOX=on has no sandbox for this platform yet.");
			const profile = seatbeltProfile({ home, agentDirs, writable: roots(), credentials: grants.credentials, sshSock: process.env.SSH_AUTH_SOCK });
			return { ...context, env, command: JSON.stringify(["/usr/bin/sandbox-exec", "-p", profile, "/bin/bash", "-c", context.command]) };
		},
		operations: {
			exec: (command: string, workdir: string, { onData, signal, timeout, env }: any) => new Promise((done, fail) => {
				if (signal?.aborted) { fail(new Error("aborted")); return; }
				const [executable, ...args] = JSON.parse(command) as string[];
				const limit = timeout ?? DEFAULT_TIMEOUT_S;
				const child = spawn(executable, args, { cwd: workdir, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
				let timedOut = false;
				let escalation: ReturnType<typeof setTimeout> | undefined;
				const send = (name: NodeJS.Signals) => {
					if (child.pid && (!managed || (child.exitCode === null && !child.signalCode))) {
						try { process.kill(-child.pid, name); } catch { /* already gone */ }
					}
				};
				const kill = () => {
					if (!managed) return send("SIGKILL");
					if (escalation) return;
					send("SIGTERM");
					escalation = setTimeout(() => send("SIGKILL"), 2000);
				};
				const timer = setTimeout(() => { timedOut = true; kill(); }, limit * 1000);
				const cleanup = () => { clearTimeout(timer); clearTimeout(escalation); signal?.removeEventListener("abort", kill); };
				child.stdout.on("data", onData);
				child.stderr.on("data", onData);
				signal?.addEventListener("abort", kill, { once: true });
				child.on("error", (error) => { cleanup(); fail(error); });
				child.on("close", (exitCode) => {
					cleanup();
					if (signal?.aborted) fail(new Error("aborted"));
					else if (timedOut) fail(new Error(`timeout:${limit}`));
					else done({ exitCode: exitCode ?? 1 });
				});
			}),
		},
	} as any) as any;
	const base = off ? createBashTool(cwd, native as any) as any : supervised(false);
	const managed = localWorkEnabled() ? supervised(true) : undefined;
	const timeout = { ...base.parameters.properties.timeout, description: `Timeout in seconds (default ${DEFAULT_TIMEOUT_S})` };
	const properties = { ...base.parameters.properties, timeout };
	if (managed) properties.heavy = { type: "boolean", description: "Set true for a heavy build or test script. Direct Cargo builds/tests and Bun tests already share the local slot. Do not retry a deferred job. Leave false for light commands and agent checks." };
	// Long output reaches the model as its first and last lines; scripts still get structuredContent.
	const execute = async (id: string, params: any, ...rest: any[]) => {
		const request = { ...params, timeout: params?.timeout ?? DEFAULT_TIMEOUT_S };
		const job = managed ? localBash(request, (off && native.shellPath) || "/bin/bash") : request;
		try {
			const result = await (job === request ? base : managed).execute(id, job, ...rest);
			const content = result.content?.map((block: any) => block.type === "text" ? { ...block, text: headAndTail(block.text) } : block);
			return content ? { ...result, content } : result;
		} catch (error) {
			// Pi reports timeouts and aborts as errors whose message carries the output.
			if (error instanceof Error) error.message = headAndTail(error.message);
			throw error;
		}
	};
	const description = base.description.replace(/Output is truncated to last (\d+) lines or (\d+KB) \(whichever is hit first\)\./, "Output over $1 lines or $2 keeps its first 200 lines and its end, $1 lines or $2 in all.");
	pi.registerTool({ ...base, description, execute, parameters: { ...base.parameters, properties }, label: "bash" });

	if (off) return;
	pi.on("tool_call", (event: any) => {
		if (!["read", "write", "edit"].includes(event.toolName) || typeof event.input?.path !== "string") return;
		const reason = fileDenial({ tool: event.toolName, path: event.input.path, cwd, home, agentDirs, writable: roots(), credentials: grants.credentials });
		if (reason) return { block: true, reason };
	});

	pi.events.on("agent:child-env", (env: any) => {
		// Only forward live grants expressible in AGENT_GRANT, never a revoked startup grant.
		env.AGENT_GRANT = [grants.credentials ? "credentials" : "", ...grants.write.filter((p: string) => !p.includes(",")).map((p: string) => `write:${p}`)].filter(Boolean).join(",");
	});
	const show = () => `credentials: ${grants.credentials ? "granted" : "not granted"}; extra writable paths: ${grants.write.join(", ") || "none"}`;
	pi.registerCommand("grant", {
		description: "Widen this session's boundary: /grant credentials | /grant write <path>",
		handler: async (args: string, ctx) => {
			const [what, ...rest] = args.trim().split(/\s+/);
			if (what === "credentials") grants.credentials = true;
			else if (what === "write" && rest.length) grants.write.push(resolve(cwd, rest.join(" ")));
			else if (what) { ctx.ui.notify("Usage: /grant credentials | /grant write <path>", "warning"); return; }
			ctx.ui.notify(show(), "info");
		},
	});
	pi.registerCommand("revoke", {
		description: "Take back every grant given in this session",
		handler: async (_args: string, ctx) => { grants.credentials = false; grants.write.length = 0; ctx.ui.notify(show(), "info"); },
	});
}
