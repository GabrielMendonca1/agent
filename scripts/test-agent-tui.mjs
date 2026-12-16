#!/usr/bin/env node
/**
 * Smoke da TUI real no perfil Agent (host clássico), offline:
 * provider Anthropic falso em loopback, terminal via tmux. Confere a montagem aprovada:
 * startup compacto, editor/rodapé nativos, status único, seletor de skills, thinking
 * manual e o prompt do harness estável em quatro turnos. --regular valida
 * também o modo scrollback do terminal; sem flag usa fullscreen. Requer tmux.
 * Nada fora de um diretório temporário.
 */
import './lib/hermetic-test-env.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { startFakeAnthropic } from './lib/fake-anthropic.mjs';

const repo = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const fixturePiRoot = join(process.env.AGENT_STORE || join(homedir(), '.local/share/agent'), 'current/lib/node_modules/@earendil-works/pi-coding-agent');
const tuiMode = process.argv.includes('--regular') ? 'regular' : 'fullscreen';
function setFixtureTui(info) {
  const path = join(info.agentDir, 'settings.json');
  const settings = JSON.parse(readFileSync(path, 'utf8'));
  settings.tuiMode = tuiMode;
  // This smoke checks normal startup, not an upgrade from the local profile's
  // last seen changelog. Match the SDK used by this fixture's launcher.
  const env = JSON.parse(readFileSync(join(info.root, 'environment.json'), 'utf8'));
  settings.lastChangelogVersion = JSON.parse(readFileSync(join(env.AGENT_PI_ROOT, 'package.json'), 'utf8')).version;
  writeFileSync(path, JSON.stringify(settings));
}
assert.equal(spawnSync('tmux', ['-V']).status, 0, 'tmux necessário');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const parent = mkdtempSync(join(tmpdir(), 'agent-tui-'));
const session = `agenttui${process.pid}`;
/** Um socket tmux PRÓPRIO por terminal de teste (-L): nunca toca o tmux do usuário. */
function terminal(sock) {
  const tmux = (...args) => spawnSync('tmux', ['-L', sock, ...args], { encoding: 'utf8' });
  const screen = () => tmux('capture-pane', '-p', '-t', sock).stdout ?? '';
  /** Captura com os códigos ANSI, para conferir a cor da borda do input. */
  const screenAnsi = () => tmux('capture-pane', '-p', '-e', '-t', sock).stdout ?? '';
  const keys = (...args) => tmux('send-keys', '-t', sock, ...args);
  async function waitScreen(re, what, ms = 30_000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { const s = screen(); if (re.test(s)) return s; await sleep(250); }
    throw new Error(`${what}: não apareceu\n${screen()}`);
  }
  async function waitGone(re, what, ms = 10_000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (!re.test(screen())) return; await sleep(250); }
    throw new Error(`${what}: continua na tela\n${screen()}`);
  }
  return { tmux, screen, screenAnsi, keys, waitScreen, waitGone };
}
const { tmux, screen, screenAnsi, waitScreen, waitGone } = terminal(session);

const fake = await startFakeAnthropic([
  { text: 'resposta falsa', usage: { input: 100, cacheRead: 900, output: 3 } },
]);
try {
  const seed = join(parent, 'seed'); mkdirSync(seed);
  const prep = spawnSync(process.execPath, [join(repo, 'scripts/prepare-agent-test.mjs'), '--temp-parent', parent, '--agent-dir', seed, '--pi-root', fixturePiRoot], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
  assert.equal(prep.status, 0, prep.stderr);
  const info = JSON.parse(prep.stdout);
  setFixtureTui(info);
  rmSync(join(info.agentDir, 'auth.json'), { force: true });
  writeFileSync(join(info.agentDir, 'models.json'), JSON.stringify({ providers: { anthropic: { baseUrl: fake.baseUrl, apiKey: 'fake-key', compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } } } }));
  // Uma extensão fixa publica statuses de outras extensões, reescritos algumas vezes,
  // para a linha de status ser conferida na tela real sem duplicar.
  writeFileSync(join(info.agentDir, 'extensions/agent-tui-coordination.ts'), `export default function (pi) {
  pi.on('session_start', async (_event, ctx) => {
    if (!ctx.hasUI) return;
    const publish = () => {
      ctx.ui.setStatus('megamind', '◈ megamind · ARCA');
      ctx.ui.setStatus('agent-meta-local', '4 sessões');
    };
    publish();
    const timer = setInterval(publish, 500); timer.unref?.();
    pi.on('session_shutdown', () => clearInterval(timer));
  });
}
`);
  const home = join(info.agentDir, '../..');
  mkdirSync(join(home, '.config/arca-projects'), { recursive: true });
  writeFileSync(join(home, '.config/arca-projects/config.json'), '{}');
  mkdirSync(join(info.agentDir, 'skills/arca-ops'), { recursive: true });
  writeFileSync(join(info.agentDir, 'skills/arca-ops/SKILL.md'), '---\nname: arca-ops\ndescription: Fixture offline de dica de operações\n---\nFixture.\n');
  const env = JSON.parse(readFileSync(join(info.root, 'environment.json'), 'utf8'));
  const exports = Object.entries({ ...env, AGENT_LEARN: '0', AGENT_DISPATCHER: '0', AGENT_CACHE_KEEPER: '0' }).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ');
  // Projeto vazio: sem .pi, sem pergunta de confiança. Com git, para o rodapé ter branch.
  const work = join(parent, 'work'); mkdirSync(work);
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: work, encoding: 'utf8' }).status, 0, `git ${args[0]}`);
  git('init', '-b', 'main');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'init');
  const cmd = `cd ${JSON.stringify(work)} && env ${exports} ${JSON.stringify(join(info.root, 'launch.sh'))} --model anthropic/claude-haiku-5-5`;
  assert.equal(tmux('new-session', '-d', '-s', session, '-x', '150', '-y', '200', cmd).status, 0, 'tmux abriu');

  // Compact startup + native editor/footer; statuses each have one producer.
  await waitScreen(/claude-haiku-5-5/, 'modelo no status nativo');
  assert.doesNotMatch(screen(), /simple|complex/, 'sem modos legados');
  await waitScreen(/4 sessões/u, 'sessões locais no rodapé nativo');
  const startup = tmux('capture-pane', '-p', '-S', '-500', '-t', session).stdout;
  assert.match(startup, /✳ Agent/, 'marca compacta no startup');
  assert.match(startup, /Use \/skill:arca-ops para operar o projeto/);
  assert.doesNotMatch(screen(), /Dicas|┌─|└─|US\$|⠀⠀⠀⢠⣶/u, 'sem palco, caixa ou custo Agent duplicado');
  assert.match(screen(), /work \(main\)/, 'diretório e branch nativos');
  assert.match(screen(), /claude-haiku-5-5/, 'modelo no rodapé nativo');
  for (const width of [200, 85, 150]) {
    tmux('resize-window', '-t', session, '-x', String(width), '-y', '45');
    await sleep(1000);
    assert.equal(screen().split('4 sessões').length - 1, 1, 'uma contagem de sessões após resize');
    assert.doesNotMatch(screen(), /┌─|└─|Dicas/);
  }
  assert.equal(fake.messages().length, 0, 'startup não consulta modelo');
  if (tuiMode === 'fullscreen') {
    const type = text => tmux('send-keys', '-t', session, '-l', text);
    type('abcdefghi');
    const rows = (await waitScreen(/abcdefghi/, 'rascunho para clique')).split('\n');
    const y = rows.findIndex(line => line.includes('abcdefghi'));
    const cell = `${rows[y].indexOf('abcdefghi') + 4};${y + 1}`; // SGR é 1-based, depois de abc
    type(`\x1b[<0;${cell}M\x1b[<32;${cell}M\x1b[<0;${cell}m`);
    type('X');
    await waitScreen(/abcXdefghi/, 'clique move o cursor uma única vez', 3000);
    tmux('send-keys', '-t', session, 'C-e', 'C-u');
    await waitGone(/abcXdefghi/, 'limpa o rascunho');
  }
  tmux('send-keys', '-t', session, '-l', 'oi');
  await waitScreen(/oi/, 'texto no editor nativo');
  tmux('send-keys', '-t', session, 'Enter');
  await waitScreen(/resposta falsa/, 'turno responde');
  await waitScreen(/◈ megamind · ARCA/u, 'status de outra extensão preservado');
  await waitScreen(/4 sessões/, 'status após o turno');
  assert.equal(screen().split('4 sessões').length - 1, 1, 'status não duplicado na conversa');

  if (process.env.SHOW) console.log(screen().split('\n').filter(l => l.trim()).slice(-8).join('\n'));
  assert.equal(fake.messages().length, 1, 'provider falso recebeu um turno');
  console.log(`ok tui ${info.host}: startup compacto, editor/rodapé nativos e status único`);
} finally {
  tmux('kill-server');
  await fake.close();
  rmSync(parent, { recursive: true, force: true });
}

// ---- quatro turnos no MESMO processo --------------------------------------
// ctx.getSystemPrompt() mede o prompt efetivo em before_provider_request.
// PID e contador sequencial provam que o processo não reinicia durante a troca.
async function runHotSwitch(host) {
  const hotParent = mkdtempSync(join(tmpdir(), `agent-tui-hot-${host}-`));
  const sock = `agenthot${process.pid}${host}`;
  const term = terminal(sock);
  const hotFake = await startFakeAnthropic([{ text: '**Corrigi o cache.** Mas falta publicar.\n\nQuer que eu continue?' }]);
  try {
    const seed = join(hotParent, 'seed'); mkdirSync(seed);
    const prep = spawnSync(process.execPath, [join(repo, 'scripts/prepare-agent-test.mjs'), '--temp-parent', hotParent, '--host', host, '--agent-dir', seed, '--pi-root', fixturePiRoot], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
    if (prep.status !== 0) {
      throw new Error(prep.stderr);
    }
    const info = JSON.parse(prep.stdout);
  setFixtureTui(info);
    rmSync(join(info.agentDir, 'auth.json'), { force: true });
    writeFileSync(join(info.agentDir, 'models.json'), JSON.stringify({ providers: { anthropic: { baseUrl: hotFake.baseUrl, apiKey: 'fake-key', compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } } } }));
    // Observador: NÃO devolve nada (não altera prompt, mensagens nem tools); só anota
    // PID, um contador local e o system efetivo antes de cada requisição ao provider.
    const observeFile = join(hotParent, 'system.jsonl');
    writeFileSync(join(info.agentDir, 'extensions', 'agent-observe-system.ts'), [
      "import { appendFileSync, writeFileSync } from 'node:fs';",
      'export default function (pi: any) {',
      '  let seq = 0;',
      "  pi.on('session_start', (_event: any, ctx: any) => writeFileSync(process.env.AGENT_OBSERVE_SYSTEM + '.session', ctx.sessionManager.getSessionId()));",
      "  pi.on('before_provider_request', async (_event: any, ctx: any) => {",
      '    const file = process.env.AGENT_OBSERVE_SYSTEM;',
      '    if (!file) return;',
      "    appendFileSync(file, JSON.stringify({ pid: process.pid, seq: ++seq, system: ctx.getSystemPrompt() }) + '\\n');",
      '  });',
      '}',
      '',
    ].join('\n'));
    const env = JSON.parse(readFileSync(join(info.root, 'environment.json'), 'utf8'));
    const exports = Object.entries({ ...env, AGENT_LEARN: '0', AGENT_DISPATCHER: '0', AGENT_CACHE_KEEPER: '0', AGENT_OBSERVE_SYSTEM: observeFile, AGENT_LUCID_SSH: '/usr/bin/false' })
      .map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ');
    const work = join(hotParent, 'work'); mkdirSync(work);
    assert.equal(spawnSync('git', ['init', '-b', 'main'], { cwd: work }).status, 0, 'git init');
    const cmd = `cd ${JSON.stringify(work)} && env ${exports} ${JSON.stringify(join(info.root, 'launch.sh'))} --model anthropic/claude-haiku-5-5`;
    assert.equal(term.tmux('new-session', '-d', '-s', sock, '-x', '200', '-y', '45', cmd).status, 0, `tmux abriu (${host})`);

    const observed = () => {
      let raw = ''; try { raw = readFileSync(observeFile, 'utf8'); } catch { return []; }
      return raw.split('\n').filter(Boolean).map(l => JSON.parse(l));
    };
    /** Espera por CONDIÇÃO: nova observação do turno e depois quiescência (sem novas linhas). */
    const turn = async (text, label) => {
      const before = observed().length;
      term.keys('-l', text);
      await term.waitScreen(new RegExp(text), `${host}/${label}: texto no input`);
      term.keys('Enter');
      const deadline = Date.now() + 60_000;
      while (observed().length === before) {
        if (Date.now() > deadline) throw new Error(`${host}/${label}: nenhuma requisição ao provider\n${term.screen()}`);
        await sleep(200);
      }
      let stable = observed().length;
      const quiet = Date.now() + 10_000;
      while (Date.now() < quiet) {
        await sleep(400);
        const now = observed().length;
        if (now === stable) break;
        stable = now;
      }
      return observed().slice(before);
    };

    await term.waitScreen(/claude-haiku-5-5/, `${host}: TUI subiu`);


    // ---- seletor Agent real: não basta provar o autocomplete nativo ------
    assert.equal(hotFake.messages().length, 0, `${host}: provedor consultado antes do seletor`);
    const sessionId = () => readFileSync(observeFile + '.session', 'utf8');
    const sessionDeadline = Date.now() + 20_000;
    while (!existsSync(observeFile + '.session')) {
      if (Date.now() > sessionDeadline) throw new Error('observer did not capture session');
      await sleep(200);
    }
    const originalSession = sessionId();
    assert.ok(originalSession, `${host}: sessão capturada pelo observador`);
    term.keys('-l', '/skill');
    // tmux can capture a partial repaint: wait for the last picker line, not just the title.
    let picker = await term.waitScreen(/skills · design[\s\S]*esc fechar/, `${host}: /skill sem dois-pontos abre seletor próprio abaixo do input`, 5_000);
    assert.match(picker, /^ *▸ creative-ui +[^◆\s]/m, `${host}: seleção e descrição; design sob demanda`);
    assert.match(picker, /^ +impeccable +[^◆\s]/m, `${host}: design não é automática`);
    assert.doesNotMatch(picker, /^\s*(?:▸ )?(?:humanizer|teach|repeat)\s+◆/m, `${host}: manuais sem marca`);
    assert.ok(picker.split('\n').findIndex(l => /─{10}/.test(l)) < picker.split('\n').findIndex(l => l.includes('skills · design')), 'seletor fica abaixo do editor nativo');
    assert.doesNotMatch(picker, /→ skill:/, 'autocomplete nativo não divide tela com o seletor');
    term.keys('Escape');
    await term.waitGone(/skills · design/, `${host}: Esc fecha /skill sem dois-pontos`);
    assert.match(term.screen(), /^\s*\/skill\s*$/m, 'Esc preserva /skill sem reescrever o rascunho');
    term.keys('C-u');
    await term.waitGone(/^\s*\/skill\s*$/m, `${host}: limpa /skill após Esc`);
    term.keys('-l', '/skill');
    await term.waitScreen(/skills · design/, `${host}: /skill reabre o seletor`);
    term.keys('Down');
    await term.waitScreen(/^\s*▸ impeccable\s+ /m, `${host}: seta escolhe impeccable`);
    term.keys('Tab');
    await term.waitScreen(/skills · system\n +▸ computer-use +◆/, `${host}: Tab visita system; computer-use automática`);
    assert.equal(sessionId(), originalSession, 'Tab não troca sessão');
    term.keys('Down');
    await term.waitScreen(/^\s*▸ plan\s+◆/m, `${host}: plan automática`);
    term.keys('Tab');
    await term.waitScreen(/skills · design/, `${host}: Tab volta a design`);
    term.keys('-l', ':impec');
    picker = await term.waitScreen(/^\s*▸ impeccable\s+\S/m, `${host}: filtro encontra skill manual`);
    assert.doesNotMatch(picker, /^\s*(?:▸ )?creative-ui\s+/m, 'filtro remove outra skill');
    assert.doesNotMatch(picker, /^\s*▸ impeccable\s+◆/m, 'impeccable continua manual');
    term.keys('Enter');
    await term.waitScreen(/\/skill:impeccable\s/, `${host}: Enter insere o comando`);
    await term.waitGone(/skills · design/, `${host}: Enter fecha sem enviar`);
    term.keys('C-u');
    await term.waitGone(/\/skill:/, `${host}: limpa comando sem enviar`);
    term.keys('-l', '/skill:');
    await term.waitScreen(/skills · design/, `${host}: /skill: continua abrindo sem filtro`);
    term.keys('Enter');
    await term.waitScreen(/\/skill:creative-ui\s/, `${host}: Enter em /skill: insere comando`);
    await term.waitGone(/skills · design/, `${host}: /skill: fecha após inserir`);
    term.keys('C-u');
    await term.waitGone(/\/skill:/, `${host}: limpa /skill: sem enviar`);
    term.keys('-l', '/sk');
    term.keys('Tab');
    await term.waitScreen(/skills · design/, `${host}: /sk+Tab abre na primeira categoria`);
    term.keys('Escape');
    await term.waitGone(/skills · design/, `${host}: Esc fecha o seletor`);
    assert.match(term.screen(), /\/skill:/, 'Esc preserva o rascunho');
    term.keys('C-u');
    await term.waitGone(/\/skill:/, `${host}: limpa após Esc`);
    assert.equal(hotFake.messages().length, 0, `${host}: seleção não consulta o provedor`);
    assert.equal(observed().length, 0, `${host}: seleção não inicia turno`);
    assert.equal(sessionId(), originalSession, 'seletor preserva sessão');
    console.log(`ok skill-picker ${host}: filtro, ◆, setas, Tab visita sem trocar sessão, Enter insere, Esc fecha; zero requests`);

    // ---- escolha manual de modelo + thinking (bug relatado) ---------------
    // `/thinking <nível>` é do Pi; o Agent não pode desfazer nem levar o modelo
    // com ele. O rodapé nativo mostra modelo e nível.
    {
      const footerLine = () => term.screen().split('\n').filter(l => /claude-haiku-5-5/.test(l)).at(-1) ?? '';
      term.keys('-l', '/thinking high');
      await term.waitScreen(/\/thinking high/, `${host}: /thinking no input`);
      // O primeiro Enter pode ser consumido pelo dropdown de argumentos do próprio Pi
      // (níveis de thinking): insiste até o comando sair do input.
      for (let i = 0; i < 6 && /\/thinking/.test(term.screen()); i++) { term.keys('Enter'); await sleep(500); }
      await term.waitScreen(/claude-haiku-5-5.*high/, `${host}: /thinking high aplicado no rodapé`);
      assert.match(footerLine(), /claude-haiku-5-5.*high/, `${host}: Agent mexeu no thinking/modelo escolhidos:\n${footerLine()}`);
      console.log(`ok manual ${host}: /thinking high persiste e o modelo não troca`);
    }

    const phases = [];
    // Quatro turnos no mesmo processo, sem acumular bloco no system.
    phases.push({ label: 'turno1', obs: await turn('oi', 'turno1') });
    phases.push({ label: 'turno2', obs: await turn('mais um', 'turno2') });
    phases.push({ label: 'turno3', obs: await turn('continue', 'turno3') });
    phases.push({ label: 'turno4', obs: await turn('sozinho de novo', 'turno4') });

    const settled = await term.waitScreen(/∴ resumo: Corrigi o cache\. Mas falta publicar\./, `${host}: resumo mantém a ressalva, não a despedida`);
    assert.equal(settled.match(/∴ resumo:/g)?.length, 1, 'só o resumo mais recente');
    assert.match(settled, /^( +)⧗ Trabalhou por .* · concluído \d\d:\d\d\n\n\n\1∴ resumo: /m, 'mesmo recuo e duas linhas em branco antes do resumo');
    assert.doesNotMatch(JSON.stringify(hotFake.messages()), /∴ resumo:|⧗ Trabalhou por/, 'o resumo não entra no contexto');

    // MESMO PROCESSO: um único PID e um contador que nunca reinicia (relançar zeraria os dois).
    const all = observed();
    const pids = [...new Set(all.map(o => o.pid))];
    assert.equal(pids.length, 1, `${host}: observações de mais de um processo (${pids.join(', ')}) — houve relançamento`);
    assert.deepEqual(all.map(o => o.seq), all.map((_, i) => i + 1), `${host}: contador da extensão reiniciou — não foi o mesmo processo`);
    assert.ok(all.length >= 4, `${host}: ${all.length} observações para 4 turnos`);

    const count = (text, re) => (text.match(re) ?? []).length;
    const harness = readFileSync(join(repo, 'agent/extensions/agent/lib/harness-prompt.md'), 'utf8').trim();
    for (const o of all) {
      assert.ok(o.system.startsWith(harness), `${host}: observação ${o.seq} não começa pelo prompt do harness`);
      assert.equal(count(o.system, /You are running in Agent, a harness on Pi\./g), 1, `${host}: observação ${o.seq} repete o harness`);
      assert.equal(count(o.system, /<agent_autonomy>|<skills>/g), 0, `${host}: observação ${o.seq} com bloco antigo`);
    }
    for (const { label, obs } of phases) assert.ok(obs.length > 0, `${host}/${label}: turno sem requisição observada`);
    // Ancoragem: na 1ª requisição da sessão nova o observado é o system que foi pela rede
    // (prova que `ctx.getSystemPrompt()` não é uma reconstrução do teste).
    const wire = hotFake.messages()[0].system;
    assert.equal(all[0].system, Array.isArray(wire) ? wire.map(b => b.text).join('\n') : wire, `${host}: observado == system da 1ª requisição`);
    const [p1, p2, p3, p4] = phases;
    assert.equal(p3.obs.at(-1).system, p2.obs.at(-1).system, `${host}: turnos seguidos mandam o mesmo system efetivo (sem acúmulo)`);
    assert.equal(p4.obs.at(-1).system, p1.obs.at(-1).system, `${host}: quarto turno preserva o system efetivo inicial`);
    assert.equal(p2.obs.at(-1).system, p1.obs.at(-1).system, `${host}: segundo turno preserva o system efetivo`);
    assert.equal(hotFake.messages().length, 4, `quatro turnos, sem inferência auxiliar: ${JSON.stringify(hotFake.messages().map(p => ({ model: p.model, max_tokens: p.max_tokens })))}`);
    console.log(`ok turns ${host}: mesmo processo (PID ${pids[0]}, ${all.length} observações seq 1..${all.length}) em 4 turnos — prompt do harness estável, sem inferência extra`);
  } finally {
    term.tmux('kill-server');
    await hotFake.close();
    rmSync(hotParent, { recursive: true, force: true });
  }
}

for (const host of ['classic']) await runHotSwitch(host);
console.log(`PASS tui ${tuiMode} (Pi real, tmux, provider falso, sem rede)`);
