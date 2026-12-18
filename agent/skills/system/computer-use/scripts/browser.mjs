#!/usr/bin/env node
// agent-browser attached to the user's own Chrome, in one pinned tab.
//   node browser.mjs NAME open URL | snapshot -i | click @e3 | ...   (any agent-browser command)
//   node browser.mjs NAME done                                       (close our tab, detach)
// Why: `--auto-connect` reads Chrome's DevToolsActivePort, which macOS can deny to other apps
// ("Operation not permitted"), and Chrome 144+ remote debugging (chrome://inspect) serves no
// /json/version. The browser WebSocket path still works, so we pass it with --cdp.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";

const [name, ...args] = process.argv.slice(2);
if (!name || !/^[a-z0-9][a-z0-9-]{0,23}$/i.test(name) || !args.length) {
	console.error("usage: browser.mjs NAME <agent-browser command...> | browser.mjs NAME done");
	process.exit(2);
}

// Short, private state dir: config `{}` and the daemon socket (long socket paths fail).
const base = process.platform === "win32" ? join(tmpdir(), "ab") : `/tmp/ab-${userInfo().uid}`;
// Scoped to the computer task or Agent session, so two that pick the same NAME get separate tabs.
const owner = (process.env.AGENT_COMPUTER_ID || process.env.PI_SESSION_ID || "").replace(/[^a-z0-9]/gi, "").slice(-8);
const dir = join(base, owner ? `${owner}-${name}` : name);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const config = join(dir, "config.json");
if (!existsSync(config)) writeFileSync(config, "{}\n", { mode: 0o600 });

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("AGENT_BROWSER_")));
env.AGENT_BROWSER_SOCKET_DIR = dir;

function activePortFile() {
	const h = homedir();
	const p = process.platform;
	const dirs = p === "darwin" ? [join(h, "Library/Application Support/Google/Chrome")]
		: p === "win32" ? [join(process.env.LOCALAPPDATA || join(h, "AppData/Local"), "Google/Chrome/User Data")]
		: [join(h, ".config/google-chrome"), join(h, ".config/chromium")];
	return dirs.map(d => join(d, "DevToolsActivePort"));
}

async function endpoint() {
	let port = 9222, path = "";
	for (const f of activePortFile()) {
		try {
			const [p, wsPath] = readFileSync(f, "utf8").split(/\r?\n/);
			if (/^\d+$/.test(p)) { port = Number(p); path = wsPath?.startsWith("/devtools/browser") ? wsPath : ""; break; }
		} catch {} // unreadable (macOS privacy) or absent: fall through
	}
	if (!path) {
		try {
			const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
			const ws = (await r.json()).webSocketDebuggerUrl;
			if (ws) return ws;
		} catch {} // Chrome 144+ inspect mode: no HTTP discovery
		path = "/devtools/browser";
	}
	return `ws://127.0.0.1:${port}${path}`;
}

// With --cdp, agent-browser still prints "launched browser" when its daemon starts; it attached, it did not launch.
let last = "", quiet = false;
function ab(rest) {
	const r = spawnSync("agent-browser", ["--config", config, "--session", name, ...rest], { env, stdio: ["inherit", "inherit", "pipe"], encoding: "utf8" });
	const err = (r.stderr || "").replace(/^\[agent-browser\] launched browser$/m, "[browser.mjs] attached to the user's Chrome");
	last = err;
	if (err && !quiet) process.stderr.write(err);
	return r.status ?? 1;
}

if (args.length === 1 && args[0] === "done") {
	ab(["--cdp", await endpoint(), "--pin-tab", "tab", "close"]);
	const code = ab(["close"]);
	rmSync(dir, { recursive: true, force: true }); // drop the stale tab pin so the name can be reused
	process.exit(code);
}

const url = await endpoint();
const opening = ["open", "goto", "navigate"].includes(args[0]);
quiet = opening;
let code = ab(["--cdp", url, "--pin-tab", ...args]);
quiet = false;
if (code !== 0 && opening && /tab_gone/.test(last)) {
	// Our tab was closed. `tab new` does not move the pin, so detach and attach fresh.
	ab(["close"]);
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	writeFileSync(config, "{}\n", { mode: 0o600 });
	code = ab(["--cdp", url, "--pin-tab", ...args]);
} else if (last) {
	process.stderr.write(last);
	if (/tab_gone/.test(last)) console.error("[browser.mjs] our tab was closed; run `open URL` to get a new one.");
}
if (code !== 0 && opening && !/tab_gone/.test(last)) {
	console.error(`\n[browser.mjs] could not attach via ${url.replace(/\/devtools\/browser\/.+/, "/devtools/browser/…")}. ` +
		"If Chrome is open, ask the user once to enable chrome://inspect/#remote-debugging and click Allow on Chrome's prompt, then retry.");
}
process.exit(code);
