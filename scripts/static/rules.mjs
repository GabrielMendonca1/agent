// Lint rules for mistakes this repository has shipped more than once or found only on another OS.
// Each rule states an invariant on the syntax tree and carries its own bad/good samples, which
// test-static.mjs runs every time: a rule that stops catching the mistake, or starts rejecting the
// correct form, fails the gate itself.
// An exception is written next to the code: `// static-ok: <rule> <reason>`.

import { builtinModules } from "node:module";

const builtins = new Set(builtinModules);
const name = (ts, node) => ts.isIdentifier(node) ? node.text : ts.isPropertyAccessExpression(node) ? node.name.text : "";
const callee = (ts, node) => ts.isCallExpression(node) ? name(ts, node.expression) : "";
const literal = (ts, node) => node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : undefined;
const inside = (node, test) => { for (let n = node.parent; n; n = n.parent) if (test(n)) return n; };
const isFunction = (ts, n) => ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n);
const propertyNames = (ts, object) => object.properties.map(p => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : "...");
const shipped = file => /^(agent|extensions|lts)\//.test(file) || (/^scripts\//.test(file) && !/^scripts\/(test-|bench\/|exp-)/.test(file));
const spawns = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"]);

export const rules = [
	{
		name: "import-file-url",
		why: "import() of a filesystem path fails on Windows; pass pathToFileURL(path).href",
		visit({ ts, node, report }) {
			if (!ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword) return;
			const target = node.arguments[0];
			if (target && ["join", "resolve"].includes(callee(ts, target))) report(node);
		},
		bad: ["await import(join(root, 'dist/index.js'))", "import(path.resolve(dir, file))"],
		good: ["await import(pathToFileURL(join(root, 'dist/index.js')).href)", "import('./local.mjs')", "import(new URL('./a.mjs', import.meta.url))"],
	},
	{
		name: "symlink-type",
		why: "Windows needs the link type (a junction for directories); without it creation fails for ordinary users",
		visit({ ts, node, report }) {
			if (["symlinkSync", "symlink", "createSymlink"].includes(callee(ts, node)) && node.arguments.length === 2) report(node);
		},
		bad: ["symlinkSync(root, join(dir, 'outside'))"],
		good: ["symlinkSync(root, link, process.platform === 'win32' ? 'junction' : 'dir')", "symlinkSync(target, path, undefined)"],
	},
	{
		name: "posix-mode-assert",
		why: "Windows has no POSIX modes; guard the assertion with process.platform",
		visit({ ts, node, report, text }) {
			if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.AmpersandToken || !/\.mode$/.test(text(node.left))) return;
			if (!inside(node, n => ts.isCallExpression(n) && /^assert\b/.test(text(n.expression)))) return;
			const guarded = inside(node, n => (ts.isIfStatement(n) || ts.isConditionalExpression(n) || ts.isBinaryExpression(n) || isFunction(ts, n) && ts.isBlock(n.body ?? n)) && /win32|isWindows|windows/i.test(ts.isBlock(n.body ?? n) ? "" : text(n)));
			if (!guarded) report(node);
		},
		bad: ["assert.equal(statSync(log).mode & 0o777, 0o600)"],
		good: ["if (process.platform !== 'win32') assert.equal(statSync(log).mode & 0o777, 0o600)", "const mode = statSync(log).mode & 0o777"],
	},
	{
		name: "home-pair",
		why: "Node reads USERPROFILE on Windows and HOME elsewhere; isolating only HOME leaves the real profile in use",
		visit({ ts, node, report }) {
			if (ts.isObjectLiteralExpression(node)) {
				const names = propertyNames(ts, node);
				if (names.includes("HOME") && names.includes("...") && !names.includes("USERPROFILE")) report(node);
			}
		},
		bad: ["spawnSync('x', [], { env: { ...process.env, HOME: home } })"],
		good: ["spawnSync('x', [], { env: { ...process.env, HOME: home, USERPROFILE: home } })", "assert.deepEqual(env, { HOME: '/h' })"],
	},
	{
		name: "path-containment",
		why: "a string prefix is not containment (/repo-2 starts with /repo); compare with a trailing separator or path.relative",
		visit({ ts, node, report, text, file }) {
			if (!shipped(file) || callee(ts, node) !== "startsWith" || node.arguments.length !== 1) return;
			const arg = node.arguments[0];
			if ((ts.isIdentifier(arg) || ts.isPropertyAccessExpression(arg)) && /(root|dir|repo|cwd|home|store|folder|worktree)$/i.test(name(ts, arg)) && !/[/\\]$/.test(text(arg))) report(node);
		},
		file: "agent/core/x.mjs",
		bad: ["const inside = real.startsWith(root)", "if (file.startsWith(ctx.cwd)) keep(file)"],
		good: ["const inside = real === root || real.startsWith(root + sep)", "real.startsWith(`${root}/`)", "line.startsWith(prefix)"],
	},
	{
		name: "termination-swallowed",
		why: "an empty SIGTERM/SIGHUP handler leaves the process alive after its terminal closes; forward the signal or exit",
		visit({ ts, node, report, text }) {
			if (callee(ts, node) !== "on" || !/^process\.on$/.test(text(node.expression)) || node.arguments.length < 2) return;
			const [signal, handler] = node.arguments;
			if (!(ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) || !ts.isBlock(handler.body) || handler.body.statements.length) return;
			if (literal(ts, signal) === "SIGINT") return; // the terminal delivers Ctrl+C to the child as well
			const loop = inside(node, ts.isForOfStatement);
			if (/SIG(TERM|HUP)/.test(literal(ts, signal) ?? (loop ? text(loop.expression) : ""))) report(node);
		},
		bad: ["for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => {});", "process.on('SIGHUP', () => {})"],
		good: ["process.on('SIGINT', () => {})", "process.on('SIGTERM', () => child.kill('SIGTERM'))", "process.on('exit', () => {})"],
	},
	{
		name: "blind-wait",
		why: "a loop that sleeps for seconds with no signal or unref cannot react to a stop; poll often or pass a signal",
		visit({ ts, node, report, text }) {
			if (callee(ts, node) !== "setTimeout" || node.arguments.length < 2) return;
			const ms = Number(text(node.arguments[1]).replaceAll("_", ""));
			if (!(ms >= 5000)) return;
			const wait = inside(node, ts.isAwaitExpression);
			if (!wait || !inside(wait, n => ts.isWhileStatement(n) || ts.isForStatement(n) || ts.isDoStatement(n))) return;
			if (!/unref|signal/.test(text(wait))) report(node);
		},
		bad: ["while (!done()) { await new Promise((r) => setTimeout(r, 60_000)); }"],
		good: ["while (!done()) { await new Promise((r) => setTimeout(r, 1_000)); }", "while (run) { await new Promise((r) => setTimeout(r, 10_000).unref()); }", "setTimeout(stop, 60_000)"],
	},
	{
		name: "shell-env",
		why: "a project command run through a shell must get an explicit env, or it inherits the Agent's preload and AGENT_* and measures the running session",
		visit({ ts, node, report, file }) {
			if (!shipped(file) || !spawns.has(callee(ts, node))) return;
			const options = node.arguments.find(a => ts.isObjectLiteralExpression(a));
			if (!options) return;
			const names = propertyNames(ts, options);
			if (names.includes("shell") && !names.includes("env") && !names.includes("...")) report(node);
		},
		file: "scripts/x.mjs",
		bad: ["spawn(check.cmd, [], { cwd, shell: true })"],
		good: ["spawn(check.cmd, [], { cwd, env, shell: true })", "spawn('git', args, { cwd })"],
	},
	{
		name: "env-as-state",
		why: "extensions share one process.env across sessions and children; session state written there leaks into both",
		visit({ ts, node, report, text, file }) {
			if (!/^(agent\/extensions|extensions)\//.test(file)) return;
			const writes = ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && /^process\.env(\.|\[)/.test(text(node.left));
			if (writes) report(node);
		},
		file: "agent/extensions/x.ts",
		bad: ["process.env.MEGAMIND_COMPANY = slug"],
		good: ["const env = { ...process.env, MEGAMIND_COMPANY: slug }", "delete process.env.ONE_SHOT", "if (process.env.A === '1') run()"],
	},
	{
		name: "home-at-load",
		why: "a path taken from HOME at module load ignores a profile chosen later (tests, SDK hosts); compute it when used",
		visit({ ts, node, report, file }) {
			if (!/^(agent\/extensions|extensions)\//.test(file)) return;
			if (callee(ts, node) === "homedir" && !inside(node, n => isFunction(ts, n))) report(node);
		},
		file: "agent/extensions/x.ts",
		bad: ["const CACHE = join(homedir(), '.cache', 'checks')"],
		good: ["const cache = () => join(homedir(), '.cache', 'checks')", "function dir() { return homedir(); }"],
	},
	{
		name: "canonical-temp",
		why: "tmpdir() is a symlink on macOS and an 8.3 name on Windows; build from realpathSync.native(mkdtempSync(...))",
		visit({ ts, node, report, text, file }) {
			if (!/^scripts\/(agent-dist|agent-update|port)\.mjs$/.test(file) || callee(ts, node) !== "mkdtempSync") return;
			if (/tmpdir\(\)/.test(text(node)) && !/realpathSync\.native$/.test(text(node.parent.expression ?? node))) report(node);
		},
		file: "scripts/agent-dist.mjs",
		bad: ["const temp = mkdtempSync(join(tmpdir(), 'dist-'))", "const temp = realpathSync(mkdtempSync(join(tmpdir(), 'dist-')))"],
		good: ["const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'dist-')))", "mkdtempSync(join(store, 'x-'))"],
	},
	{
		name: "extension-import",
		why: "an installed Agent carries no node_modules: extensions can import only what Pi's loader provides",
		visit({ ts, node, report, file }) {
			if (!/^(agent\/(core|extensions)|extensions|lts)\//.test(file)) return;
			if (!(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) || node.isTypeOnly || node.importClause?.isTypeOnly) return;
			const from = literal(ts, node.moduleSpecifier);
			if (from === undefined || /^(\.|node:|@earendil-works\/)/.test(from) || from === "typebox" || from.startsWith("typebox/") || builtins.has(from)) return;
			report(node);
		},
		file: "agent/extensions/x.ts",
		bad: ["import { parse } from 'yaml'"],
		good: ["import { Type } from 'typebox'", "import { join } from 'path'", "import type { X } from 'yaml'", "import { Text } from '@earendil-works/pi-tui'"],
	},
];

export function lint({ ts, file, source, only }) {
	const findings = [];
	const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS);
	const text = node => node.getText(tree);
	// A file that does not parse (an import above the shebang, a broken merge) fails on its own.
	for (const { start, messageText } of only ? [] : tree.parseDiagnostics) {
		findings.push({ file, line: tree.getLineAndCharacterOfPosition(start).line + 1, rule: "syntax", why: ts.flattenDiagnosticMessageText(messageText, " ") });
	}
	const lines = source.split("\n");
	for (const rule of only ? [only] : rules) {
		const report = node => {
			const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line;
			const allowed = [lines[line], lines[line - 1]].some(l => l?.includes(`static-ok: ${rule.name} `));
			if (!allowed) findings.push({ file, line: line + 1, rule: rule.name, why: rule.why });
		};
		const walk = node => { rule.visit({ ts, node, report, text, file }); ts.forEachChild(node, walk); };
		walk(tree);
	}
	return findings;
}
