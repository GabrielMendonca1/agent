#!/usr/bin/env node
/** Contrato do editor nativo: desenho, Esc duplo, seletor de skills e imagens coladas. */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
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
const { visibleWidth, CombinedAutocompleteProvider } = await jiti.import(dep('@earendil-works/pi-tui'));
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

const menu = new AgentEditor(tui, theme, keys);
menu.setAutocompleteProvider(new CombinedAutocompleteProvider([{ name: 'model' }, { name: 'skill:teach' }], repo));
const sent = [];
menu.onSubmit = text => sent.push(text);
async function type(text) {
  for (const key of text) menu.handleInput(key);
  await new Promise(resolve => setImmediate(resolve));
}
menu.setText('antes  depois');
for (let i = 0; i < 7; i++) menu.handleInput('\x1b[D');
await type('/');
assert.ok(menu.isShowingAutocomplete(), 'barra abre o menu no meio do texto');
await type('mod');
menu.handleInput('\r');
assert.equal(menu.getText(), 'antes /model depois');
assert.deepEqual(sent, [], 'Enter no meio do texto não envia');
menu.setText('metade ');
await type('/');
await type(' ');
assert.equal(menu.isShowingAutocomplete(), false, 'espaço fecha o menu sem sugerir arquivos');
menu.setText('linha 1\n');
await type('/teach');
assert.ok(menu.isShowingAutocomplete(), 'barra na segunda linha');
menu.handleInput('\t');
assert.equal(menu.getText(), 'linha 1\n/skill:teach ');
for (const before of ['https:', 'src', 'a/b', '1', '/open ']) {
  menu.setText(before);
  await type('/');
  assert.equal(menu.isShowingAutocomplete(), false, before);
}
menu.setText('');
await type('/mod');
menu.handleInput('\r');
assert.deepEqual(sent, ['/model'], 'comando inicial ainda executa');
console.log('ok barra no cursor, sem enviar rascunho ou interferir em URLs e caminhos');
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

// Every pasted image arrives with the message or is said to be unavailable: never a bare [Image #N].
const pasteImage = await jiti.import(join(repo, 'agent/extensions/agent/tui/paste-image.ts'), { default: true });
const folder = mkdtempSync(join(tmpdir(), 'agent paste-')), handlers = {}, terminal = [];
try {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const file = name => { writeFileSync(join(folder, name), png); return join(folder, name); };
  pasteImage({ on: (name, run) => { handlers[name] = run; } });
  await handlers.session_start({}, { mode: 'tui', ui: { setWidget() {}, onTerminalInput: run => { terminal.push(run); return () => {}; } } });
  const paste = text => terminal.map(run => run(`\x1b[200~${text}\x1b[201~`)).find(Boolean)?.data.slice(6, -6) ?? text;
  const send = (text, source = 'interactive', images) => handlers.input({ text, source, images });
  const [one, two, gone] = [file('a one.png'), file('b.png'), file('c.png')];
  const typed = `see ${paste(`"${one}"`)} and ${paste(two)} and ${paste(gone)}`;
  assert.equal(typed, 'see [Image #1] and [Image #2] and [Image #3]');
  rmSync(gone);
  const earlier = { type: 'image', data: 'x', mimeType: 'image/png' };
  const out = await send(typed, 'interactive', [earlier]);
  assert.equal(out.text, 'see [image: a one.png] and [image: b.png] and [image unavailable: c.png]');
  const attached = { type: 'image', data: png.toString('base64'), mimeType: 'image/png' };
  assert.deepEqual(out.images, [earlier, attached, attached]);
  // A path typed by hand is attached; one that does not exist, or text that is not from the user, stays as it is.
  assert.deepEqual((await send(`look at ${two}`)).images, [attached]);
  assert.deepEqual(await send(`look at ${gone}`), { action: 'continue' });
  assert.deepEqual(await send(`look at ${two}`, 'extension'), { action: 'continue' });
} finally { rmSync(folder, { recursive: true, force: true }); }
console.log('ok imagens coladas chegam com a mensagem');
