#!/usr/bin/env node
/** Collapsed tool cards: consecutive actions as one list, hidden thinking inside it, counts in the recap. */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const store = process.env.AGENT_STORE ? resolve(process.env.AGENT_STORE) : join(homedir(), '.local/share/agent');
const piRoot = join(store, 'current', 'lib/node_modules/@earendil-works/pi-coding-agent');
if (!existsSync(piRoot)) { console.log('skip: Pi não encontrado no store'); process.exit(0); }
const req = createRequire(join(piRoot, 'package.json'));
const { createJiti } = req('jiti');
const dep = (n) => join(piRoot, 'node_modules', n);
const jiti = createJiti(import.meta.url, { fsCache: false, moduleCache: true, alias: {
  '@earendil-works/pi-coding-agent': join(piRoot, 'dist/index.js'),
  '@earendil-works/pi-ai': dep('@earendil-works/pi-ai'),
  '@earendil-works/pi-tui': dep('@earendil-works/pi-tui'),
  typebox: join(piRoot, 'node_modules/typebox/build/index.mjs'),
} });
const tui = (f) => jiti.import(join(repo, 'agent/extensions/agent/tui', f));
const activity = await tui('activity.ts');
const { claudeRenderers } = await tui('claude-cards.ts');
const { actionCounts } = await tui('recap.ts');
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '').replace(/[●⏺]/u, '●');

let hidden = false;
activity.resetActivity(() => hidden);
const call = (id, name, args) => ({ type: 'toolCall', id, name, arguments: args });
let gap = { text: true, thinking: [] };
gap = activity.noteAssistant({ content: [call('a', 'read', { path: 'a.ts' })] }, gap);
gap = activity.noteAssistant({ content: [{ type: 'thinking', thinking: 'Now the types. Then more.' }, call('b', 'read', { path: 'b.ts' }), call('c', 'bash', { command: 'npm test' })] }, gap);
gap = activity.noteAssistant({ content: [{ type: 'text', text: 'Found it.' }, call('d', 'edit', { path: 'a.ts' })] }, gap);

// Thinking shown: it ends the run. Text always does.
assert.deepEqual(['a', 'b', 'c', 'd'].map(activity.followsTool), [false, false, true, false]);
assert.deepEqual(activity.followersOf('b'), ['c']);
assert.deepEqual(activity.thinkingBefore('b'), []);
// Thinking hidden: one run, with the thinking as a line inside it.
hidden = true;
assert.deepEqual(activity.followersOf('a'), ['b', 'c']);
assert.deepEqual(activity.thinkingBefore('b'), ['Now the types.']);

// Renderers: the first card draws the run; the others draw nothing; Ctrl+O draws each card in full.
const r = claudeRenderers();
const ctx = (id, name, args, extra = {}) => ({ toolCallId: id, toolName: name, args, isPartial: false, isError: false, expanded: false, ...extra });
const theme = undefined;
const heads = {};
for (const [id, name, args, extra] of [['a', 'read', { path: 'a.ts' }], ['b', 'read', { path: 'b.ts' }], ['c', 'bash', { command: 'npm test' }, { isError: true }]]) {
  heads[id] = r.renderCall(args, theme, ctx(id, name, args, extra));
  r.renderResult({ content: [{ type: 'text', text: extra?.isError ? 'npm error Missing script' : 'ok' }] }, { expanded: false }, theme, ctx(id, name, args, extra));
}
const list = heads.a.render(100).map(plain).filter(Boolean).map((l) => l.trim());
assert.deepEqual(list, ['● Read(a.ts)', '✻ Now the types.', '● Read(b.ts)', '● Bash(npm test)', '⎿  Erro: npm error Missing script']);
assert.deepEqual(heads.b.render(100), []);
const full = r.renderCall({ path: 'b.ts' }, theme, ctx('b', 'read', { path: 'b.ts' }, { expanded: true })).render(100).map(plain).filter(Boolean);
assert.deepEqual(full.map((l) => l.trim()), ['● Read(b.ts)']);
assert.match(r.renderResult({ content: [{ type: 'text', text: 'x\ny' }] }, { expanded: true }, theme, ctx('b', 'read', { path: 'b.ts' }, { expanded: true })).render(100).map(plain).join('\n'), /Leu 2 linhas/);

// Recap counts.
assert.equal(actionCounts([call('1', 'edit', { path: 'a' }), call('2', 'write', { path: 'b' }), call('3', 'edit', { path: 'a' }), call('4', 'bash', {}), call('5', 'read', {})]), 'alterou 2 arquivos, rodou 1 comando e fez 1 outra ação');
assert.equal(actionCounts([call('1', 'read', {}), call('2', 'read', {})]), 'fez 2 ações');
assert.equal(actionCounts([]), '');
console.log('agent-activity: ok');
