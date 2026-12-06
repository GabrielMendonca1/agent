#!/usr/bin/env node
/** Comandos do usuário/agente (bash, codemode) não herdam o preload do Agent nem a curadoria de skills. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { userCommandEnv, subagentEnv } from '../agent/core/child-env.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rt = '/tmp/x/agent/core/runtime.mjs';
const url = `--import=file://${rt}`;

const run = (env) => userCommandEnv(env);
assert.equal(run({ NODE_OPTIONS: url }).NODE_OPTIONS, undefined);
assert.equal(run({ NODE_OPTIONS: `--max-old-space-size=64 ${url} --no-warnings` }).NODE_OPTIONS, '--max-old-space-size=64 --no-warnings');
assert.equal(run({ NODE_OPTIONS: `--no-warnings --import ${rt}` }).NODE_OPTIONS, '--no-warnings');
assert.equal(run({ NODE_OPTIONS: `--import ./other.mjs ${url}` }).NODE_OPTIONS, '--import ./other.mjs');
assert.equal(run({ PI_AUTOMATIC_SKILLS: 'megamind' }).PI_AUTOMATIC_SKILLS, 'megamind'); // sem snapshot: intacto
assert.equal(run({ PI_AUTOMATIC_SKILLS: 'megamind', AGENT_SKILLS_BEFORE: 'null' }).PI_AUTOMATIC_SKILLS, undefined);
const s = run({ PI_AUTOMATIC_SKILLS: 'megamind', AGENT_SKILLS_BEFORE: '"a,b"', AGENT_JUICE_X: '1', KEEP: '1' });
assert.deepEqual(s, { PI_AUTOMATIC_SKILLS: 'a,b', KEEP: '1' });
assert.equal(run({ AGENT_CHILD_SKILLS: 'debug,tdd' }).AGENT_CHILD_SKILLS, undefined, 'bash never inherits the child skill allowlist');
const original = { NODE_OPTIONS: url, AGENT_SKILLS_BEFORE: 'null', PI_AUTOMATIC_SKILLS: 'megamind' };
run(original);
assert.equal(original.NODE_OPTIONS, url); // não muta
for (const snapshot of ['{', '{}', '1', 'true']) {
  const env = { AGENT_SKILLS_BEFORE: snapshot, PI_AUTOMATIC_SKILLS: 'unsafe', A: '1' };
  assert.throws(() => run(env), snapshot === '{' ? SyntaxError : /snapshot de curadoria inválido/);
  assert.equal(env.PI_AUTOMATIC_SKILLS, 'unsafe', 'failed restoration does not mutate parent');
}
const parent = {
  NODE_OPTIONS: url, AGENT_RUNTIME_ENABLED: '1', AGENT_PI_ROOT: '/pi',
  AGENT_CACHE_PREFETCH: '1', AGENT_JUICE_STATE: '/legacy',
  AGENT_SKILLS_BEFORE: 'null', PI_AUTOMATIC_SKILLS: 'megamind', KEEP: 'yes',
};
assert.deepEqual(run({ ...parent, AGENT_CHILD: '1' }), { KEEP: 'yes' });
const child = subagentEnv(parent);
assert.equal(child.NODE_OPTIONS, url, 'Agent child retains preload');
assert.equal(child.AGENT_CHILD, '1');
assert.equal(child.AGENT_SUBAGENTS, undefined, 'no opt-in variable');
assert.equal(child.AGENT_NO_DELEGATE, '1', 'sticky anti-recursion marker for the child');
assert.equal(run(child).AGENT_NO_DELEGATE, '1', "bash of a child keeps the marker (AGENT_CHILD is dropped)");
assert.equal(run(child).AGENT_CHILD, undefined);
assert.equal(child.AGENT_RUNTIME_ENABLED, '1');
assert.equal(child.AGENT_PI_ROOT, '/pi');
assert.equal(child.PI_AUTOMATIC_SKILLS, 'megamind', 'Agent child retains skill policy');
assert.equal(child.AGENT_JUICE_STATE, undefined, 'no accounting env');
assert.equal(child.AGENT_SKILLS_BEFORE, 'null');
assert.equal(parent.AGENT_CHILD, undefined, 'parent env not mutated');
assert.equal(child.PI_CACHE_RETENTION, 'short', 'children default to the 5 min cache');
assert.equal(subagentEnv({ PI_CACHE_RETENTION: 'long' }).PI_CACHE_RETENTION, 'short', 'session long does not reach children');
assert.equal(subagentEnv({ PI_CACHE_RETENTION: 'long', AGENT_CHILD_CACHE_RETENTION: 'long' }).PI_CACHE_RETENTION, 'long', 'explicit child override wins');
assert.equal(subagentEnv({ PI_CACHE_RETENTION: 'none' }).PI_CACHE_RETENTION, 'none', 'cache disabled by the user stays disabled');
console.log('ok userCommandEnv');

const store = process.env.AGENT_STORE ? resolve(process.env.AGENT_STORE) : join(homedir(), '.local/share/agent');
const rel = 'lib/node_modules/@earendil-works/pi-coding-agent';
let piRoot = process.env.AGENT_PI_ROOT;
if (!piRoot && existsSync(join(store, 'current', rel, 'dist/index.js'))) piRoot = join(store, 'current', rel);
if (!piRoot) { console.log('skip: Pi não encontrado'); process.exit(0); }
piRoot = realpathSync(piRoot);

const root = mkdtempSync(join(tmpdir(), 'agent-child-env-'));
const saved = { ...process.env };
try {
  mkdirSync(join(root, 'agent/core'), { recursive: true });
  const fake = join(root, 'agent/core/runtime.mjs');
  writeFileSync(fake, '');
  process.env.HOME = root;
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
  process.env.NODE_OPTIONS = `--no-warnings --import=file://${fake}`;
  process.env.PI_AUTOMATIC_SKILLS = 'peers,megamind';
  process.env.AGENT_SKILLS_BEFORE = 'null';
  process.env.AGENT_RUNTIME_ENABLED = '1';
  process.env.AGENT_PI_ROOT = piRoot;
  process.env.AGENT_CHILD = '1';
  process.env.AGENT_CACHE_PREFETCH = '1';

  const req = createRequire(join(piRoot, 'package.json'));
  const { createJiti } = req('jiti');
  const dep = (n) => join(piRoot, 'node_modules', n);
  const jiti = createJiti(import.meta.url, { fsCache: false, moduleCache: false, alias: {
    '@earendil-works/pi-coding-agent': join(piRoot, 'dist/index.js'),
    '@earendil-works/pi-ai': dep('@earendil-works/pi-ai'),
    '@earendil-works/pi-tui': dep('@earendil-works/pi-tui'),
    typebox: join(piRoot, 'node_modules/typebox/build/index.mjs'),
  } });
  const shell = await jiti.import(join(repo, 'agent/extensions/brain-live/shell-runtime.ts'));
  const display = await jiti.import(join(repo, 'agent/extensions/agent/tui/claude-cards.ts'));

  const probe = `node -e 'console.log(JSON.stringify({o:process.env.NODE_OPTIONS??null,s:process.env.PI_AUTOMATIC_SKILLS??null,j:Object.keys(process.env).filter(k=>k.startsWith("AGENT_JUICE_")||["AGENT_RUNTIME_ENABLED","AGENT_PI_ROOT","AGENT_CHILD","AGENT_CACHE_PREFETCH"].includes(k))}))'`;
  for (const compact of ['1', '0', 'absent']) {
    process.env.GARIME_CLAUDE_STYLE = compact === '0' ? '0' : '1';
    const tools = new Map();
    const handlers = new Map();
    const pi = { registerTool: (t) => tools.set(t.name, t), on: (n, h) => handlers.set(n, h), registerToolRenderer() {} };
    shell.default(pi);
    if (compact !== 'absent') display.default(pi);
    const ctx = { cwd: root, sessionManager: { getSessionId: () => 's1', getSessionFile: () => undefined } };
    const result = await tools.get('bash').execute('t1', { command: probe }, undefined, undefined, ctx);
    const out = JSON.parse(result.content[0].text.trim());
    assert.deepEqual(out, { o: '--no-warnings', s: null, j: [] }, `bash (compact=${compact})`);

    const ops = handlers.get('user_bash')({ command: probe }, ctx).operations;
    let data = '';
    await ops.exec(probe, root, { onData: (b) => { data += b; }, env: { ...process.env } });
    assert.deepEqual(JSON.parse(data.trim()), { o: '--no-warnings', s: null, j: [] }, `user_bash (compact=${compact})`);
  }
  assert.ok(process.env.NODE_OPTIONS.includes(fake) && process.env.PI_AUTOMATIC_SKILLS, 'pai intacto');
  console.log('ok bash e user_bash filtram o env; pai intacto');

  // O Pi real ainda lê settings por SettingsManager.loadFromStorage: é ali que o preload fixa o artefato.
  const { installSettingsPin } = await import('../agent/core/artifact-pin.mjs');
  const { SettingsManager } = await import(pathToFileURL(join(piRoot, 'dist/core/settings-manager.js')).href);
  const releases = join(root, 'store/runtime/releases');
  const [idA, idB] = ['a', 'b'].map((c) => c.repeat(64));
  mkdirSync(join(releases, idA, 'agent/extensions'), { recursive: true });
  writeFileSync(join(releases, idA, 'agent/extensions/todos.ts'), '');
  writeFileSync(join(root, 'agent/settings.json'), JSON.stringify({ extensions: [join(releases, idB, 'agent/extensions/todos.ts')], skills: [join(root, 'store/skills/demo')] }));
  const pin = { artifactId: idA, artifactRoot: join(releases, idA), agentRoot: join(releases, idA, 'agent'), releasesDir: releases, store: join(root, 'store') };
  assert.equal(installSettingsPin(SettingsManager, pin), true, 'SettingsManager.loadFromStorage sumiu do Pi');
  const settings = SettingsManager.create(root, join(root, 'agent'));
  assert.deepEqual(settings.getExtensionPaths(), [join(releases, idA, 'agent/extensions/todos.ts')]);
  assert.deepEqual(settings.getSkillPaths(), [], 'skill ausente no artefato fixado sai');
  console.log('ok settings do Pi real ficam no artefato fixado');

  // Link do app (~/.agents/skills/x -> <store>/skills/x) que o deploy moveu para outro artefato:
  // o Pi real acusa colisão entre gêmeos; o preload a esconde só nesse caso.
  const { installSkillTwinFilter } = await import('../agent/core/artifact-pin.mjs');
  const { loadSkills } = await import(pathToFileURL(join(piRoot, 'dist/core/skills.js')).href);
  const { DefaultResourceLoader } = await import(pathToFileURL(join(piRoot, 'dist/core/resource-loader.js')).href);
  assert.equal(typeof DefaultResourceLoader?.prototype?.getSkills, 'function', 'DefaultResourceLoader.getSkills sumiu do Pi');
  const skillMd = (name) => `---\nname: ${name}\ndescription: ${name} skill.\n---\nbody\n`;
  for (const id of [idA, idB]) for (const name of ['twin', 'mine']) {
    mkdirSync(join(releases, id, 'agent/skills/standard', name), { recursive: true });
    writeFileSync(join(releases, id, 'agent/skills/standard', name, 'SKILL.md'), skillMd(name));
  }
  const links = join(root, 'links');
  mkdirSync(join(links, 'mine'), { recursive: true });
  writeFileSync(join(links, 'mine/SKILL.md'), skillMd('mine'));
  symlinkSync(join(releases, idB, 'agent/skills/standard/twin'), join(links, 'twin'));
  const loaded = loadSkills({ cwd: root, agentDir: join(root, 'agent'), skillPaths: [join(releases, idA, 'agent/skills/standard'), links], includeDefaults: false });
  const names = (diagnostics) => diagnostics.filter((d) => d.type === 'collision').map((d) => d.collision.name).sort();
  assert.deepEqual(names(loaded.diagnostics), ['mine', 'twin'], 'Pi real deixou de acusar a colisão');
  class Loader { getSkills() { return loaded; } }
  assert.equal(installSkillTwinFilter(Loader, pin), true);
  assert.deepEqual(names(new Loader().getSkills().diagnostics), ['mine'], 'só a colisão entre artefatos some');
  console.log('ok colisão de skill entre artefatos gêmeos some; colisão real fica');
} finally {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  rmSync(root, { recursive: true, force: true });
}
