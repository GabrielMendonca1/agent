#!/usr/bin/env node
// Contracts between files that no single test exercises: launchers, installers, release workflow, overlay
// manifest and helper scripts. Every section also runs on a broken sample, so a check cannot rot into a no-op.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hash, signManifest } from "./lib/agent-distribution.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = path => readFileSync(join(repo, path), "utf8");
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "agent-contracts-")));
/** `check` returns the problems it finds: none in the repository, at least one in every broken sample. */
function contract(name, check, current, broken) {
	assert.deepEqual(check(current), [], name);
	for (const sample of broken) assert.ok(check(sample).length, `${name}: the check accepts a broken sample`);
	console.log(`ok ${name}`);
}

try {
	// ---- Overlay: a patched workspace reaches the release only through a declared package.
	contract("every patched workspace ships", ({ manifest, patches }) => {
		const shipped = new Set(["packages/coding-agent", ...manifest.releaseOverlays.map(o => o.workspace)]);
		const misnamed = manifest.releaseOverlays.filter(o => o.package !== `@earendil-works/pi-${o.workspace.replace("packages/", "")}`).map(o => o.package);
		return misnamed.concat(patches.flatMap(text => [...text.matchAll(/^\+\+\+ b\/(packages\/[^/]+)\/src\//gm)].map(m => m[1])).filter(workspace => !shipped.has(workspace)));
	}, (() => {
		const manifest = JSON.parse(read("overlay/manifest.json"));
		return { manifest, patches: manifest.patches.map(p => read(p.path)) };
	})(), [{ manifest: { releaseOverlays: [] }, patches: ["+++ b/packages/tui/src/a.ts\n"] }]);

	contract("patch hashes match the manifest", items => items.filter(p => p.expected !== p.actual).map(p => p.path),
		JSON.parse(read("overlay/manifest.json")).patches.map(p => ({ path: p.path, expected: p.sha256, actual: hash(readFileSync(join(repo, p.path))) })),
		[[{ path: "x", expected: "a", actual: "b" }]]);

	// ---- Launchers: the same commands on both systems, every target present.
	const wrappers = { sh: read("scripts/agent-wrapper.sh"), cmd: read("scripts/agent-wrapper.cmd") };
	contract("both launchers have the same commands", ({ sh, cmd }) => {
		const top = sh.slice(sh.indexOf('case "${1:-}" in'));
		const posix = new Set([...top.matchAll(/^ {2}([a-z][a-z-]*)\)$/gm)].map(m => m[1]));
		const windows = new Map([...cmd.slice(0, cmd.search(/^:normal/m)).matchAll(/^if \/i "%~1"=="([a-z-]+)" goto :(\w+)\r?$/gm)].map(m => [m[1], m[2]]));
		const labels = new Set([...cmd.matchAll(/^:(\w+)\r?$/gm)].map(m => m[1]));
		const scripts = [...sh.matchAll(/\$OVERLAY_REPO\/([\w./-]+\.mjs)/g), ...cmd.matchAll(/%OVERLAY_REPO%\\([\w.\\-]+\.mjs)/g)].map(m => m[1].replaceAll("\\", "/"));
		return [...[...posix].filter(c => !windows.has(c)), ...[...windows.keys()].filter(c => !posix.has(c)), ...[...windows.values()].filter(l => !labels.has(l)),
			...scripts.filter(file => !existsSync(join(repo, file))), ...(posix.size ? [] : ["no commands found"])];
	}, wrappers, [{ ...wrappers, sh: wrappers.sh.replace("  checks)\n", "  checks-new)\n") }, { ...wrappers, cmd: wrappers.cmd.replace(/^:deps\r?$/m, ":gone") }]);

	// ---- Windows PowerShell 5.1 strips double quotes inside an argument of a native command.
	const ps1 = read("scripts/install.ps1");
	contract("install.ps1 passes no embedded double quotes to native commands", text =>
		text.replace(/@'[\s\S]*?\n'@/g, "").split(/\r?\n/).filter(line => /^\s*&\s/.test(line) && (line.match(/'(?:[^']|'')*'/g) ?? []).some(arg => arg.includes('"'))),
	ps1, [`& $node -e 'console.log("x")'`]);
	contract("install.ps1 downloads work unattended on PowerShell 5.1", text => {
		const code = text.replace(/@'[\s\S]*?\n'@/g, "").replace(/^\s*#.*$/gm, "");
		const first = code.search(/Invoke-(WebRequest|RestMethod)|Expand-Archive/), before = code.slice(0, first);
		return [...(first < 0 ? ["no download found"] : []), ...(/\$ProgressPreference\s*=\s*'SilentlyContinue'/.test(before) ? [] : ["progress"]), ...(/SecurityProtocol\s*=.*Tls12/.test(before) ? [] : ["TLS 1.2"]),
			...code.split(/\r?\n/).filter(line => /Invoke-(WebRequest|RestMethod)/.test(line) && !(/-UseBasicParsing/.test(line) && /-TimeoutSec/.test(line)))];
	}, ps1, ["Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 -Uri x", ps1.replace(/^\$ProgressPreference.*$/m, "")]);

	// ---- Names of the retired product appear only in the code that migrates from it.
	contract("no retired store name outside the migration", files => files.filter(({ file, text }) =>
		!/mark|import-durable/.test(file) && /share['"`,/\\ ]+(pi-overlay|mark-ii)|\bpi em ~\/\.local\/bin/.test(text)).map(f => f.file),
	spawnSync("git", ["ls-files", "-z", "agent", "scripts", ".github"], { cwd: repo, encoding: "utf8", maxBuffer: 1 << 26 }).stdout.split("\0")
		.filter(file => /\.(m?js|ts|sh|ps1|cmd|ya?ml)$/.test(file) && file !== "scripts/test-contracts.mjs" && existsSync(join(repo, file))).map(file => ({ file, text: read(file) })),
	[[{ file: "scripts/lib/x.mjs", text: "join(home, '.local', 'share', 'pi-overlay')" }]]);

	// ---- Release workflow: one list of platforms, assets with fixed line endings.
	const workflow = read(".github/workflows/agent-dist.yml");
	contract("the release workflow agrees on its platforms", text => {
		const built = [...text.matchAll(/^\s+AGENT_DIST_PLATFORM: (\S+)$/gm)].map(m => m[1]).sort();
		const required = /for p in ([^;]+); do/.exec(text)?.[1].split(" ").sort() ?? [];
		const merged = [...(/--merge ([^\n]+?) --out/.exec(text)?.[1] ?? "").matchAll(/hosts\/agent-(\S+)/g)].map(m => m[1]).sort();
		const count = Number(/agent-\*\.tar\.gz'[^\n]*-eq (\d+)/.exec(text)?.[1]);
		return [...(String(required) === String(built) ? [] : ["required"]), ...(String(merged) === String(built) ? [] : ["merged"]), ...(count === built.length && count ? [] : ["count"])];
	}, workflow, [workflow.replace(/-eq 4\b(?![\s\S]*-eq 4\b)/, "-eq 5"), workflow.replace(" hosts/agent-win32-x64", ""),
		workflow.replace("AGENT_DIST_PLATFORM: linux-arm64", "AGENT_DIST_PLATFORM: linux-x64")]);
	contract("native smokes wait only for their own build; publication waits for all checks", text => {
		const jobs = new Map();
		for (const block of text.split(/^jobs:\s*$/m)[1].split(/(?=^  [\w-]+:$)/m)) {
			const job = /^  ([\w-]+):/.exec(block)?.[1];
			if (job) jobs.set(job, /^    needs: (.+)$/m.exec(block)?.[1].match(/[\w-]+/g)?.sort() ?? []);
		}
		const problems = [];
		for (const os of ["linux", "windows"]) {
			if (String(jobs.get(`smoke-${os}`)) !== `build-${os}`) problems.push(`smoke-${os}`);
		}
		const checks = [...jobs.keys()].filter(job => job !== "publish").sort();
		if (String(jobs.get("publish")) !== String(checks)) problems.push("publish");
		return problems;
	}, workflow, [workflow.replace("needs: build-linux", "needs: [build-linux, build-windows]"),
		workflow.replace("needs: build-windows", "needs: build-linux"), workflow.replace(", smoke-windows]", "]")]);
	contract("release text files have the same bytes on every host", attributes => {
		const eol = new Map([...attributes.matchAll(/^(\S+): eol: (\S+)$/gm)].map(m => [m[1], m[2]]));
		return ["scripts/lib/agent-distribution.mjs", "scripts/install.sh", "scripts/install.ps1", "scripts/agent-wrapper.sh", "overlay/manifest.json"].filter(file => eol.get(file) !== "lf");
	}, spawnSync("git", ["check-attr", "eol", "--", "scripts/lib/agent-distribution.mjs", "scripts/install.sh", "scripts/install.ps1", "scripts/agent-wrapper.sh", "overlay/manifest.json"], { cwd: repo, encoding: "utf8" }).stdout, ["scripts/install.sh: eol: unspecified"]);

	// ---- The publish step runs for real: it must reject shipped files whose key is not the signing key.
	{
		const script = /node --input-type=module <<'JS'\n([\s\S]*?)\n\s+JS\n/.exec(workflow)?.[1];
		assert.ok(script, "the publish job verifies the release key");
		const pair = generateKeyPairSync("ed25519"), other = generateKeyPairSync("ed25519");
		const pem = key => key.publicKey.export({ type: "spki", format: "pem" });
		const privateKey = pair.privateKey.export({ type: "pkcs8", format: "pem" });
		const names = ["agent-distribution.mjs", "install.sh", "install.ps1"];
		const publish = wrong => {
			const work = mkdtempSync(join(root, "publish-")), dist = join(work, "dist");
			mkdirSync(join(work, "scripts/lib"), { recursive: true }); mkdirSync(dist);
			for (const name of names) {
				const source = read(name.endsWith(".mjs") ? `scripts/lib/${name}` : `scripts/${name}`);
				const set = key => source.replace(/^((?:export )?const RELEASE_PUBLIC_KEY_PEM[ \t]*=[ \t]*)(?:'[^']*'|"[^"]*"|`[^`]*`)/m, (_, head) => head + JSON.stringify(pem(key)).replaceAll('"', name.endsWith(".mjs") ? '"' : "'"));
				writeFileSync(join(dist, name), set(name === wrong ? other : pair));
				// The checkout next to dist/ always has the right key: reading it instead of dist/ must not hide the error.
				writeFileSync(join(work, name.endsWith(".mjs") ? "scripts/lib" : "scripts", name), set(pair));
			}
			for (const file of readdirSync(join(repo, "scripts/lib"))) if (!existsSync(join(work, "scripts/lib", file))) cpSync(join(repo, "scripts/lib", file), join(work, "scripts/lib", file));
			for (const file of ["portable-node.mjs"]) cpSync(join(repo, "scripts/lib", file), join(dist, file));
			writeFileSync(join(dist, "SHA256SUMS"), "x\n");
			writeFileSync(join(dist, "SHA256SUMS.sig"), signManifest(join(dist, "SHA256SUMS"), privateKey));
			return spawnSync(process.execPath, ["--input-type=module"], { cwd: work, input: script.replace(/^ {10}/gm, ""), encoding: "utf8", env: { ...process.env, AGENT_SIGNING_PRIVATE_KEY: privateKey } });
		};
		const good = publish();
		assert.equal(good.status, 0, good.stderr);
		for (const name of names) assert.notEqual(publish(name).status, 0, `publish accepts a ${name} with another key`);
		console.log("ok publish checks the key of every shipped installer");
	}

	// ---- An isolated profile has no credentials unless asked.
	{
		const source = join(root, "profile"), pi = join(root, "pi");
		mkdirSync(join(pi, "dist/core"), { recursive: true }); mkdirSync(source);
		writeFileSync(join(pi, "dist/core/model-runtime.js"), "");
		for (const name of ["auth.json", "models.json"]) writeFileSync(join(source, name), '{"anthropic":{"type":"api_key","key":"SENTINEL-CREDENTIAL"}}');
		const holds = (...flags) => {
			const parent = mkdtempSync(join(root, "isolated-"));
			const run = spawnSync(process.execPath, [join(repo, "scripts/prepare-agent-test.mjs"), "--agent-dir", source, "--pi-root", pi, "--temp-parent", parent, ...flags], { encoding: "utf8", env: { ...process.env, HOME: root, USERPROFILE: root } });
			const found = readdirSync(parent, { recursive: true }).filter(name => /(auth|models)\.json$/.test(name));
			assert.ok(readdirSync(parent).length, run.stderr);
			return found.length;
		};
		assert.equal(holds(), 0, "the isolated profile carries credentials by default");
		assert.ok(holds("--share-auth") > 0);
		console.log("ok isolated test profile has no credentials by default");
	}

	// ---- A download may take long, but not stall. Time runs 60 times faster than the real limit.
	{
		const { createServer } = await import("node:http");
		const { downloadArtifact } = await import("./lib/agent-distribution.mjs");
		const attempt = async drip => {
			const server = createServer((_req, res) => {
				res.write("x");
				let sent = 0;
				const timer = drip && setInterval(() => { if (++sent > 12) { clearInterval(timer); res.end(); } else res.write("x"); }, 150);
				res.on("close", () => clearInterval(timer));
			});
			await new Promise(ready => server.listen(0, "127.0.0.1", ready));
			const { setTimeout: real } = globalThis, base = process.env.AGENT_RELEASE_BASE_URL;
			globalThis.setTimeout = (run, ms, ...rest) => real(run, ms >= 30_000 ? ms / 60 : ms, ...rest);
			process.env.AGENT_RELEASE_BASE_URL = `http://127.0.0.1:${server.address().port}`;
			try { await downloadArtifact(mkdtempSync(join(root, "download-"))); return ""; }
			catch (error) { return error.message; }
			finally {
				globalThis.setTimeout = real;
				if (base === undefined) delete process.env.AGENT_RELEASE_BASE_URL; else process.env.AGENT_RELEASE_BASE_URL = base;
				server.closeAllConnections(); server.close();
			}
		};
		const slow = await attempt(true), stalled = await attempt(false);
		assert.ok(slow && !/cannot download/.test(slow), `a slow but moving download was aborted: ${slow}`);
		assert.match(stalled, /cannot download/);
		console.log("ok slow downloads finish, stalled ones stop");
	}

	// ---- The launcher reads its own option and hands everything else to Pi in order.
	{
		const { extractWorktreeOption } = await import("./lib/session-worktree.mjs");
		for (const args of [["--name", "--", "x"], ["--name", "--worktree", "-p", "y"], ["--", "--worktree", "z"], ["-p", "a -- b"]]) {
			assert.deepEqual(extractWorktreeOption(args), { slug: undefined, args });
		}
		assert.deepEqual(extractWorktreeOption(["--model", "m", "--worktree", "fix", "go"]), { slug: "fix", args: ["--model", "m", "go"] });
		for (const slug of ["../x", "a..b", "-x/y", "x."]) assert.throws(() => extractWorktreeOption([`--worktree=${slug}`]), /Invalid worktree slug/);
		console.log("ok the launcher keeps the user's arguments");
	}

	// ---- `agent --worktree x` opens the folder the user is in, and never takes over work that is not its own.
	{
		const { prepareSessionWorktree } = await import("./lib/session-worktree.mjs");
		const project = join(root, "real/project"), sub = join(project, "sub"), env = { PI_CODING_AGENT_DIR: join(root, "worktree-profile") };
		mkdirSync(sub, { recursive: true });
		const git = (...args) => { const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: project, encoding: "utf8" }); assert.equal(run.status, 0, run.stderr); return run.stdout.trim(); };
		git("init", "-q", "-b", "main"); writeFileSync(join(sub, "a"), "a"); git("add", "-A"); git("commit", "-qm", "a");
		// Reached through a link, as /tmp is on macOS.
		symlinkSync(join(root, "real"), join(root, "link"), process.platform === "win32" ? "junction" : "dir");
		const open = (slug, cwd = sub) => prepareSessionWorktree(slug, { cwd, env });
		const first = open("one", join(root, "link/project/sub")), top = first.env.AGENT_WORKTREE_SESSION;
		assert.equal(first.cwd, join(top, "sub"), "the session opened in another folder");
		assert.ok(existsSync(join(first.cwd, "a")));
		// The same name returns to the same checkout, with what was left there.
		writeFileSync(join(first.cwd, "draft"), "mine");
		assert.equal(open("one").cwd, first.cwd);
		assert.equal(readFileSync(join(first.cwd, "draft"), "utf8"), "mine");
		git("switch", "-qc", "other");
		assert.throws(() => open("one"), /recorded source does not match/, "a checkout made from another branch was reused");
		// A folder Git does not have cannot be opened there: nothing half made stays.
		mkdirSync(join(project, "untracked"));
		const state = () => [git("worktree", "list"), git("branch")], before = state();
		assert.throws(() => open("two", join(project, "untracked")));
		assert.deepEqual(state(), before, "a failed --worktree left a checkout or a branch");
		git("checkout", "-q", "--detach"); // also where a rebase in progress leaves HEAD
		assert.throws(() => open("three"), /detached HEAD/);
		console.log("ok --worktree opens the user's folder and keeps other work");
	}

	// ---- Computer use attaches to a given browser endpoint; it never depends on Chrome's own port file.
	if (process.platform !== "win32") {
		const bin = join(root, "bin"), log = join(root, "browser.log");
		mkdirSync(bin);
		writeFileSync(join(bin, "agent-browser"), `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`);
		chmodSync(join(bin, "agent-browser"), 0o755);
		const run = spawnSync(process.execPath, [join(repo, "agent/skills/system/computer-use/scripts/browser.mjs"), "contract", "snapshot"], { encoding: "utf8", timeout: 20_000, env: { PATH: `${bin}${delimiter}${process.env.PATH}`, HOME: root, USERPROFILE: root } });
		assert.equal(run.status, 0, run.stderr);
		const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
		assert.ok(calls.length > 0 && calls.every(args => /^ws:\/\/127\.0\.0\.1:\d+\//.test(args[args.indexOf("--cdp") + 1] ?? "") && !args.includes("--auto-connect")), JSON.stringify(calls));
		console.log("ok computer use passes an explicit endpoint without Chrome's port file");
	}
} finally { rmSync(root, { recursive: true, force: true }); }
