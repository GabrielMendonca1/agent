#!/usr/bin/env node
// The cross-project rule: hidden helpers that edit or run code (subagent,
// swarm, background agent jobs) stay in the session's repository; read-only
// research may look elsewhere. The refusal points to megamind_session start
// (Megamind session_start, tested in test-megamind-requests) and never opens anything.
import './lib/hermetic-test-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { findTestPiRoot } from './lib/test-pi-root.mjs';

const repo = resolve(import.meta.dirname, '..');
const piRoot = findTestPiRoot();
const { createJiti } = createRequire(join(piRoot, 'package.json'))('jiti');
const jiti = createJiti(import.meta.url, { fsCache: false, moduleCache: true, alias: {
  typebox: join(piRoot, 'node_modules/typebox/build/index.mjs'),
  '@earendil-works/pi-coding-agent': join(piRoot, 'dist/index.js'),
  '@earendil-works/pi-ai': join(piRoot, 'node_modules/@earendil-works/pi-ai/dist/index.js'),
  '@earendil-works/pi-tui': join(piRoot, 'node_modules/@earendil-works/pi-tui'),
} });
let checks = 0;
const ok = async (name, fn) => { await fn(); checks++; console.log(`ok ${name}`); };
const root = realpathSync(mkdtempSync(join(tmpdir(), 'agent-open-agent-')));
const git = (...args) => execFileSync('git', args, { stdio: ['ignore', 'pipe', 'ignore'] });
try {
  const home = join(root, 'home'), other = join(root, 'other');
  for (const dir of [home, other]) {
    mkdirSync(dir);
    git('init', '-q', dir);
    git('-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  }
  const worktree = join(root, 'home-wt');
  git('-C', home, 'worktree', 'add', '-q', worktree);
  mkdirSync(join(home, 'sub'));

  const harness = await jiti.import(join(repo, 'agent/extensions/brain-live/lib/harness.ts'));
  await ok('a worktree or folder of the same repository is the same project; another repository is not', () => {
    assert.equal(harness.otherProject(home, join(home, 'sub')), undefined);
    assert.equal(harness.otherProject(home, worktree), undefined);
    assert.equal(harness.otherProject(worktree, home), undefined);
    assert.equal(harness.otherProject(home, '.'), undefined);
    assert.equal(harness.otherProject(home, other)?.target.root, other);
    assert.equal(harness.otherProject(worktree, other)?.session.root, home, 'a worktree names its main checkout');
  });
  await ok('background jobs count as agents only when they start an agent CLI', () => {
    assert.equal(harness.agentJobDir(`cd ${other} && pi -p "fix it"`), other);
    assert.equal(harness.agentJobDir(`claude --cwd ${other} -p x`), other);
    assert.equal(harness.agentJobDir(`cd ${other} && npm test`), undefined);
    assert.equal(harness.agentJobDir('pi -p "same repo"'), undefined);
  });

  const { CONFIG_DIR_NAME } = await jiti.import('@earendil-works/pi-coding-agent');
  const agentsDir = join(home, CONFIG_DIR_NAME, 'agents');
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(join(agentsDir, 'reader.md'), '---\nname: reader\ndescription: read-only research\ntools: read, grep, bash\n---\nRead.\n');
  writeFileSync(join(agentsDir, 'writer.md'), '---\nname: writer\ndescription: edits\ntools: read, edit, write, bash\n---\nWrite.\n');
  const tools = new Map(), handlers = new Map();
  const pi = {
    on: (name, fn) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
    registerTool: tool => tools.set(tool.name, tool), registerCommand() {}, registerMessageRenderer() {}, registerShortcut() {}, registerFlag() {},
    appendEntry() {}, sendMessage() {}, getActiveTools: () => [], setActiveTools() {}, getAllTools: () => [], getFlag() {},
    events: { emit() {}, on: () => () => {} },
  };
  const ctx = { cwd: home, hasUI: false, isIdle: () => true, model: undefined, thinkingLevel: 'off', ui: { confirm: async () => true, notify() {}, setStatus() {}, setWidget() {} },
    isProjectTrusted: () => true,
    sessionManager: { getSessionId: () => 'session-open-agent', getSessionFile: () => join(root, 'session.jsonl'), getSessionDir: () => root, getLeafId: () => null, getBranch: () => [], getEntries: () => [] } };
  (await jiti.import(join(repo, 'agent/extensions/brain-live/subagent/index.ts'))).default(pi);
  (await jiti.import(join(repo, 'agent/extensions/brain-live/jobs/index.ts'))).default(pi);
  const text = result => result.content.map(part => part.text).join('\n');
  const expectRefusal = (result, tool) => {
    assert.equal(result.isError, true);
    assert.match(text(result), new RegExp(`^cross_project: ${tool} would edit or run code hidden in ${other}`));
    assert.match(text(result), /Next: megamind_session\(\{ action: "start", project_id: <its Megamind project id>, prompt: <brief>, worktree: true \}\)\. mm opens a visible session/);
    assert.doesNotMatch(text(result), /worktree create/, 'the Agent never opens sessions through the App CLI');
  };
  // timeoutSeconds -1 fails right after the guard, and the job's agent binary does not exist,
  // so nothing real is launched even without the guard.
  const subagent = args => tools.get('subagent').execute('t', { agentScope: 'project', confirmProjectAgents: false, ...args }, undefined, undefined, ctx);

  await ok('subagent refuses a hidden writer in another repository and names the session_start door', async () => {
    expectRefusal(await subagent({ agent: 'writer', task: 'change the agent project', cwd: other, timeoutSeconds: -1 }), 'subagent');
    expectRefusal(await subagent({ tasks: [{ agent: 'reader', task: 'a' }, { agent: 'writer', task: 'b', cwd: other }], timeoutSeconds: -1 }), 'subagent');
  });
  await ok('read-only research in another repository and writers in this repository (worktrees included) pass the guard', async () => {
    for (const args of [{ agent: 'reader', task: 'x', cwd: other }, { agent: 'writer', task: 'x', cwd: worktree }, { agent: 'writer', task: 'x' }]) {
      const result = await subagent({ ...args, timeoutSeconds: -1 });
      assert.match(text(result), /timeoutSeconds/i, JSON.stringify(args) + text(result));
    }
  });
  await ok('swarm refuses a writer in another repository before any other gate', async () => {
    expectRefusal(await tools.get('swarm').execute('t', { mode: 'loop', writer: { task: 'w' }, cwd: other }, undefined, undefined, ctx), 'swarm');
    assert.doesNotMatch(text(await tools.get('swarm').execute('t', { mode: 'loop', writer: { task: 'w' } }, undefined, undefined, ctx)), /cross_project/);
  });
  await ok('jobs refuses a background agent in another repository; ordinary jobs still run', async () => {
    expectRefusal(await tools.get('jobs').execute('t', { action: 'start', command: `cd ${other} && ${join(root, 'missing-bin', 'pi')} -p "fix it"` }, undefined, undefined, ctx), 'jobs');
    const plain = await tools.get('jobs').execute('t', { action: 'start', command: 'echo same-repo-job', timeout_s: 10 }, undefined, undefined, ctx);
    assert.match(text(plain), /same-repo-job/);
  });
  console.log(`cross-project: ${checks} checks`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
