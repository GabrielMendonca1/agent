#!/usr/bin/env node
/**
 * Perfil Agent headless (scripts/lib/agent-headless.mjs): `pi -p --mode json` com provider falso numa HOME
 * temporária. Prova que só prompt, limits, boundary, subagents, memory e mm entram (sem TUI nem cache keeper), que o modelo recebe
 * o prompt do harness e as cinco tools do kernel de forma estável entre processos, sem ledger, e que o prompt
 * de sistema é menor que o do perfil completo (bytes impressos).
 *
 * Usa o Pi do store (`<store>/current`); sua ausência é erro. Nenhuma chamada de rede real.
 */
import './lib/hermetic-test-env.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { syncAgentSetup } from './lib/agent-setup.mjs';
import { syncAgentSkills } from './lib/skills.mjs';
import { headlessSettings } from './lib/agent-headless.mjs';
import { startFakeAnthropic } from './lib/fake-anthropic.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const store = process.env.AGENT_STORE || join(homedir(), '.local', 'share', 'agent');
const pi = join(store, 'current', 'bin', 'pi');
const piRoot = join(store, 'current', 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent');
assert.ok(existsSync(pi), `sem Pi instalado em ${store}/current`);

const root = mkdtempSync(join(tmpdir(), 'agent-headless-test-'));
const home = join(root, 'home');
const agentStore = join(root, 'store');
const fake = await startFakeAnthropic([{ text: 'pong', usage: { output: 5 } }]);
let checks = 0;
const ok = (name) => { checks++; console.log(`ok ${name}`); };

/** Um agent dir completo (setup do Agent) e um headless derivado dele; ambos com o mesmo modelo falso. */
function agentDirFor(name, transform) {
	const agentDir = join(home, name, '.pi', 'agent');
	mkdirSync(agentDir, { recursive: true });
	const quiet = { log: () => {}, warn: () => {} };
	syncAgentSkills({ sourceRoot: repo, store: agentStore, agentDir, homeDir: join(home, name), ...quiet });
	syncAgentSetup({ sourceRoot: repo, store: agentStore, agentDir, homeDir: join(home, name), ...quiet });
	const file = join(agentDir, 'settings.json');
	const full = JSON.parse(readFileSync(file, 'utf8'));
	if (transform) writeFileSync(file, `${JSON.stringify(transform(full), null, 2)}\n`);
	writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { anthropic: { baseUrl: fake.baseUrl, apiKey: 'agent-headless-test-not-a-key' } } }));
	return { agentDir, settings: JSON.parse(readFileSync(file, 'utf8')) };
}

/** spawn assíncrono: o provider falso vive neste processo e precisa do event loop livre. */
function spawnAsync(cmd, args, options) {
	return new Promise((resolveRun) => {
		const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
		let output = '';
		child.stdout.on('data', (c) => { output += c; });
		child.stderr.on('data', (c) => { output += c; });
		const timer = setTimeout(() => child.kill('SIGKILL'), 120_000);
		child.on('close', (status, signal) => { clearTimeout(timer); resolveRun({ status, signal, output }); });
	});
}

const preload = pathToFileURL(join(repo, 'agent/core/runtime.mjs')).href;

/** `pi -p --mode json` com Agent ligado; devolve o payload enviado ao provider. */
async function run(agent, label, extraEnv = {}, args = []) {
	const unusedHome = join(root, `unused-${label}`);
	mkdirSync(unusedHome, { recursive: true, mode: 0o700 });
	writeFileSync(join(unusedHome, 'preferences.v3.json'), `${JSON.stringify({ mode: 'complex', supportModel: null })}\n`);
	const before = fake.messages().length;
	const h = join(home, label.split('-')[0]);
	const result = await spawnAsync(pi, ['-p', '--mode', 'json', '--no-session', '--model', 'anthropic/claude-sonnet-4-5', ...args, 'oi'], {
		cwd: root,
		env: {
			PATH: process.env.PATH, HOME: h, USERPROFILE: h, TMPDIR: root, XDG_CONFIG_HOME: join(h, '.config'),
			PI_CODING_AGENT_DIR: agent.agentDir, PI_ACCOUNTS_MIRROR: '0', ORCA_BACKGROUND_LAUNCH: '1',
			AGENT_RUNTIME_ENABLED: '1', AGENT_PI_ROOT: piRoot, AGENT_CHILD: '0',
			NODE_OPTIONS: `--import=${preload}`,
			...extraEnv,
		},
	});
	const output = result.output;
	assert.ok(!/Failed to load extension|does not export a valid factory|Extension error|ENOENT/.test(output), `${label}: ${output.slice(0, 2000)}`);
	const sent = fake.messages().slice(before);
	assert.equal(result.status, 0, output);
	assert.ok(sent.length === 1, `${label}: nenhuma chamada ao provider (status ${result.status} ${result.signal}; urls ${JSON.stringify(fake.requests.map((r) => r.url))}):\n${output.slice(-600)}`);
	const payload = sent[0];
	const system = typeof payload.system === 'string' ? payload.system : JSON.stringify(payload.system);
	const tools = (payload.tools ?? []).map((t) => t.name);
	assert.ok(!existsSync(join(unusedHome, 'run.v3.json')), 'runtime não cria ledger');
	return { system, tools, payloadTools: payload.tools ?? [], bytes: Buffer.byteLength(system), toolBytes: Buffer.byteLength(JSON.stringify(payload.tools ?? [])), output };
}

try {
	const full = agentDirFor('full');
	const headless = agentDirFor('headless', (settings) => headlessSettings(settings));
	// settings do Agent: cópia legada excluída por `-…/<nome>.ts` + cópia da release → só a da release
	{
		const L = '/o/agent/extensions/agent'; const R = '/o/runtime/releases/abc/agent/extensions/agent';
		const h = headlessSettings({ extensions: [`${L}/prompt.ts`, `${L}/mm.ts`, `-${L}/mm.ts`, `${R}/prompt.ts`, `${R}/mm.ts`, `${R}/tui`, '/o/agent/extensions/brain-live/cache-keeper.ts'] }, { exists: () => false });
		assert.deepEqual(h.extensions, [`${R}/prompt.ts`, `${R}/mm.ts`], 'uma cópia por extensão, a da release');
		ok('sem extensão duplicada no settings do Agent');
	}
	const names = (s) => s.extensions.map((e) => e.split('/').slice(-2).join('/').replace(/\.ts$/, ''));

	assert.deepEqual(names(headless.settings).sort(), ['agent/boundary', 'agent/limits', 'agent/memory', 'agent/mm', 'agent/prompt', 'agent/subagents']);
	for (const entry of ['agent/tui', 'brain-live/cache-keeper.ts']) {
		assert.ok(full.settings.extensions.some((e) => e.endsWith(entry)), `perfil completo sem ${entry}`);
		assert.ok(!headless.settings.extensions.some((e) => e.includes(entry)), `headless carrega ${entry}`);
	}
	assert.equal(headless.settings.tuiMode, undefined);
	assert.equal(headless.settings.theme, undefined);
	ok('settings headless: prompt, limits, boundary, subagents, memory e mm; tui e cache keeper fora');

	const fullRun = await run(full, 'full-default');
	const enabled = await run(headless, 'headless-default');
	// Segundo processo idêntico: prompt e schema não dependem de estado ou chave.
	const again = await run(headless, 'headless-again');

	const harness = readFileSync(join(repo, 'agent/extensions/agent/lib/harness-prompt.md'), 'utf8').trim();
	for (const r of [fullRun, enabled, again]) {
		// `defer_loading` é o marcador do Pi para tools carregadas sob demanda, não uma tool declarada.
		const declared = r.payloadTools.filter((t) => !t.defer_loading).map((t) => t.name).sort();
		assert.deepEqual(declared, ['bash', 'codemode', 'edit', 'read', 'write'], `tools declaradas: ${declared}`);
		assert.ok(JSON.parse(r.system).map((block) => block.text).join('\n').startsWith(harness), 'system não começa pelo prompt do harness');
	}
	ok(`tools: ${enabled.tools.join(', ')}`);

	assert.equal(enabled.system, again.system, 'mesmo prompt entre processos');
	assert.deepEqual(enabled.tools, again.tools, 'schema estável');
	assert.equal(enabled.toolBytes, again.toolBytes, 'bytes do schema estáveis');
	assert.ok(enabled.bytes < fullRun.bytes, `headless (${enabled.bytes}) não é menor que o completo (${fullRun.bytes})`);
	ok(`prompt: completo ${fullRun.bytes} B, headless ${enabled.bytes} B; schemas: completo ${fullRun.toolBytes} B, headless ${enabled.toolBytes} B`);
	// The full and headless profiles register boundary and prompt in opposite orders.
	const personal = "My rules: <skills>keep this verbatim</skills>";
	writeFileSync(join(full.agentDir, 'SYSTEM.md'), personal);
	const closed = await run(full, 'full-sandbox', { AGENT_LTS_SANDBOX: 'on' });
	const text = JSON.parse(closed.system).map(block => block.text).join('\n');
	assert.match(text, /Commands run in a sandbox/);
	assert.doesNotMatch(text, /full access to this machine|<available_skills>/);
	assert.ok(text.includes(personal));
	assert.doesNotMatch(text, /<agent>|tools\.agent\(|Promise\.all for parallel calls/);
	assert.match(text, /Tools scripts can call: agent/);
	ok('sandbox e SYSTEM.md pessoal no payload do perfil completo');
	const limited = await run(headless, 'headless-limited', {}, ['--tools', 'read,write,edit,bash,codemode']);
	assert.doesNotMatch(limited.system, /Tools scripts can call: agent/);
	ok('--tools sem agent não anuncia delegação');
	mkdirSync(join(root, '.pi'), { recursive: true });
	writeFileSync(join(root, '.pi', 'checks.json'), '{}');
	for (const [label, args, expected] of [
		['read', ['--tools', 'read'], ['read']],
		['bash', ['--tools', 'bash'], ['bash']],
		['none', ['--no-tools'], []],
	]) {
		const runResult = await run(headless, `headless-${label}`, {}, args);
		assert.deepEqual(runResult.payloadTools.filter(t => !t.defer_loading).map(t => t.name), expected);
		assert.ok(JSON.parse(runResult.system)[0].text.startsWith(harness));
		assert.doesNotMatch(runResult.system, /<agent>|tools\.agent\(/);
		assert.equal(runResult.system.includes('agent checks gate'), expected.includes('bash'));
		if (expected.includes('bash')) assert.match(JSON.stringify(runResult.payloadTools), /Timeout in seconds \(default 120\)/);
	}
	ok('perfis restritos preservam o prompt base e limitam as declarações das ferramentas');
	console.log(`${checks} checks passed`);
} finally {
	await fake.close();
	rmSync(root, { recursive: true, force: true });
}
