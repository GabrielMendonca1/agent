#!/usr/bin/env node
/** Contrato do editor nativo: desenho, Esc duplo e seletor de skills. */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const store = process.env.AGENT_STORE ? resolve(process.env.AGENT_STORE) : join(homedir(), '.local/share/agent');
function findPiRoot() {
  const rel = 'lib/node_modules/@earendil-works/pi-coding-agent';
  const cur = join(store, 'current', rel);
  if (existsSync(cur)) return cur;
  const releases = join(store, 'releases');
  if (!existsSync(releases)) return undefined;
  for (const r of readdirSync(releases).sort().reverse()) if (existsSync(join(releases, r, rel))) return join(releases, r, rel);
}
const piRoot = findPiRoot();
if (!piRoot) { console.log('skip: Pi não encontrado no store do overlay'); process.exit(0); }

const req = createRequire(join(piRoot, 'package.json'));
const { createJiti } = req('jiti');
const dep = (n) => join(piRoot, 'node_modules', n);
const jiti = createJiti(import.meta.url, { fsCache: false, moduleCache: true, alias: {
  '@earendil-works/pi-coding-agent': join(piRoot, 'dist/index.js'),
  '@earendil-works/pi-ai': dep('@earendil-works/pi-ai'),
  '@earendil-works/pi-tui': dep('@earendil-works/pi-tui'),
  typebox: join(piRoot, 'node_modules/typebox/build/index.mjs'),
} });
const { AgentEditor } = await jiti.import(join(repo, 'agent/extensions/agent/tui/editor.ts'));
const { CustomEditor } = await jiti.import(join(piRoot, 'dist/index.js'));
const { visibleWidth } = await jiti.import(dep('@earendil-works/pi-tui'));
const theme = { fg: (_c, t) => t, borderColor: t => t, selectList: { selectedBg: t => t } };
const tui = { terminal: { rows: 45 }, requestRender() {} };
const keys = { matches: (data, action) => (action === 'tui.editor.cursorDown' && data === '\x1b[B') || (action === 'app.interrupt' && data === '\x1b') };
const native = new CustomEditor(tui, theme, keys);
const editor = new AgentEditor(tui, theme, keys);
const text = 'Texto longo com imagem colada, 日本語, emoji 🦊 e palavras inteiras para conferir resize e cursor sem redesenhar o editor.';
for (const padding of [0, 1, 2]) for (const width of [12, 40, 85, 120, 200]) for (const value of ['', text, 'linha 1\nlinha 2']) {
  native.setPaddingX(padding);
  editor.setPaddingX(padding);
  for (const e of [native, editor]) e.setText(value);
  const expected = native.render(width);
  assert.deepEqual(editor.render(width), expected, `render nativo sem margem extra (${padding}/${width}/${value.length})`);
  for (const line of editor.render(width)) assert.ok(visibleWidth(line) <= width);
}
console.log('ok desenho nativo sem margem extra: vazio, multilinha, Unicode, padding, resize e cursor');
editor.setText('apagar'); editor.handleInput('\x1b'); editor.handleInput('\x1b'); assert.equal(editor.getText(), '');
console.log('ok Esc duplo limpa rascunho');
const skillEditor = new AgentEditor(tui, theme, keys, undefined, {
 commands: () => [{ name: 'skill:fixture', source: 'skill', description: 'Uma skill real' }],
 categories: () => [{ name: 'dev', skills: ['fixture'] }],
});
skillEditor.handleInput('\x1b[200~/skill:fix\x1b[201~');
assert.ok(skillEditor.skillPickerState(), 'paste abre seletor');
assert.ok(skillEditor.render(80).length > native.render(80).length, 'seletor acrescenta linhas');
skillEditor.handleInput('\r');
assert.equal(skillEditor.getText(), '/skill:fixture ', 'Enter insere sem enviar');
assert.equal(skillEditor.skillPickerState(), undefined);
console.log('ok paste e seletor preservados sobre editor nativo');
