#!/usr/bin/env node
/**
 * Ícone do Megamind na barra de status: só aparece quando o cwd pertence a um
 * projeto do Mainframe (ARCA ou Omni). Sessão num diretório sem projeto
 * vinculado não mostra nada — nem "connecting".
 *
 * Carrega a extensão real (extensions/megamind/index.ts) com um Pi falso, uma
 * credencial fictícia e a rede desligada. Nada sai da máquina.
 */
import { findTestPiRoot } from './lib/test-pi-root.mjs';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const piRoot = findTestPiRoot({ required: false });
if (!piRoot) {
  console.log('skip: Pi não encontrado no store do overlay');
  process.exit(0);
}

const root = mkdtempSync(join(tmpdir(), 'agent-megamind-status-'));
const saved = { ...process.env };
const realFetch = globalThis.fetch;
try {
  const tokenFile = join(root, 'token');
  writeFileSync(tokenFile, 'device-credential-fictional');
  chmodSync(tokenFile, 0o600);
  const config = join(root, 'config.json');
  writeFileSync(config, JSON.stringify({ endpoint: 'https://mainframe.example/api/arca/mcp', token_file: tokenFile }));
  process.env.ARCA_MEGAMIND_CONFIG = config;
  process.env.HOME = process.env.USERPROFILE = root;
  // The Agent profile (hub tool capabilities live there) is a temp dir, never the real one.
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent-profile');
  delete process.env.MEGAMIND_CONFIG;
  delete process.env.ARCA_MEGAMIND_AUTO;
  delete process.env.ARCA_PROJECTS_AUTO;

  const req = createRequire(join(piRoot, 'package.json'));
  const { createJiti } = req('jiti');
  const dep = (name) => join(piRoot, 'node_modules', name);
  const jiti = createJiti(import.meta.url, { fsCache: false, moduleCache: false, alias: {
    '@earendil-works/pi-coding-agent': join(piRoot, 'dist/index.js'),
    '@earendil-works/pi-ai': dep('@earendil-works/pi-ai'),
    '@earendil-works/pi-tui': dep('@earendil-works/pi-tui'),
    typebox: join(piRoot, 'node_modules/typebox/build/index.mjs'),
  } });
  const mod = await jiti.import(join(repo, 'extensions/megamind/index.ts'));
  const megamind = mod.default ?? mod;

  /** Uma sessão Pi falsa no `cwd`; devolve as escritas do status `megamind`. */
  async function session(cwd, verify, hasUI = true, beforeStart) {
    const handlers = new Map(), tools = new Map();
    const pi = {
      on(name, handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
      registerTool(tool) { tools.set(tool.name, tool); }, registerCommand() {}, registerFlag() {}, getFlag() {}, registerMessageRenderer() {},
      sendMessage() {}, sendUserMessage() {}, appendEntry() {},
    };
    megamind(pi);
    beforeStart?.();
    const writes = [];
    const ctx = {
      mode: hasUI ? 'tui' : 'rpc', hasUI, cwd,
      isIdle: () => true,
      sessionManager: { getSessionId: () => '019a0000-0000-7000-8000-00000000abcd' },
      ui: {
        theme: { fg: (_c, t) => t, bold: (t) => t },
        setStatus: (key, value) => { if (key === 'megamind') writes.push(value); },
        notify() {}, setWidget() {},
      },
    };
    for (const handler of handlers.get('session_start') ?? []) await handler({ reason: 'startup' }, ctx);
    try {
      const fire = async (name, event = {}) => {
        const results = [];
        for (const handler of handlers.get(name) ?? []) results.push(await handler(event, ctx));
        return results;
      };
      await verify?.(tools, ctx, fire);
      await new Promise((r) => setTimeout(r, 400));
    } finally {
      for (const handler of handlers.get('session_shutdown') ?? []) await handler({ reason: 'quit' }, ctx);
    }
    return writes;
  }

  // Catálogo falso: só o repo `github.com/arca/demo` pertence a um projeto.
  // Qualquer outra chamada ao Mainframe falha (presença não registra).
  globalThis.fetch = async (_url, init) => {
    const rpc = JSON.parse(String(init?.body ?? '{}'));
    if (rpc.method === 'tools/call' && rpc.params?.name === 'projects_list') {
      const result = { items: [{ id: 'proj-arca-demo', repos: ['github.com/arca/demo'] }] };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 });
    }
    throw new Error('offline in test');
  };

  const plain = mkdtempSync(join(root, 'no-repo-')); // sem git: nenhum projeto
  let shown = (await session(plain)).filter(Boolean);
  assert.deepEqual(shown, [], `Megamind apareceu fora de projeto: ${JSON.stringify(shown)}`);
  console.log('ok cwd sem repo não publica o status megamind');

  const foreign = mkdtempSync(join(root, 'foreign-'));
  execFileSync('git', ['init', '-q', foreign]);
  execFileSync('git', ['-C', foreign, 'remote', 'add', 'origin', 'git@github.com:someone/other.git']);
  shown = (await session(foreign)).filter(Boolean);
  assert.deepEqual(shown, [], `Megamind apareceu em repo fora do catálogo: ${JSON.stringify(shown)}`);
  console.log('ok repo fora do catálogo ARCA/Omni não publica o status megamind');

  const linked = mkdtempSync(join(root, 'linked-'));
  execFileSync('git', ['init', '-q', linked]);
  execFileSync('git', ['-C', linked, 'remote', 'add', 'origin', 'git@github.com:arca/demo.git']);
  shown = (await session(linked)).filter(Boolean);
  assert.ok(shown.length > 0 && shown.every((v) => /megamind/.test(v)), `projeto vinculado sem ícone: ${JSON.stringify(shown)}`);
  console.log('ok repo de projeto vinculado mostra o status megamind');

  const directory = join(root, '.config', 'megamind');
  const active = join(directory, 'active.json');
  const account = `acc_${'a'.repeat(20)}`;
  const other = `acc_${'b'.repeat(20)}`;
  const makeCompany = (owner, slug) => {
    const dir = join(directory, 'accounts', owner, 'companies');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${slug}.json`);
    writeFileSync(path, JSON.stringify({ account: owner, slug, name: slug,
      mcp_url: `https://mainframe.example/api/${slug}/mcp`,
      events_url: `https://mainframe.example/stream/${slug}`, token_file: tokenFile }));
    return path;
  };
  const lumen = makeCompany(account, 'lumen');
  const foreignPath = makeCompany(other, 'foreign');
  makeCompany(account, 'rival');
  const legacy = join(root, '.config', 'arca-projects', 'config.json');
  mkdirSync(dirname(legacy), { recursive: true });
  writeFileSync(legacy, JSON.stringify({ endpoint: 'https://mainframe.example/api/arca/mcp', token_file: tokenFile }));
  const calls = [];
  const activity = [];
  let advertised = false, acceptActivity = false;
  process.env.ARCA_MEGAMIND_CACHE = join(root, 'audit-cache');
  globalThis.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    const { method, params } = JSON.parse(String(init?.body ?? '{}'));
    calls.push({ path, method, tool: params?.name, args: params?.arguments, auth: new Headers(init?.headers).get('Authorization') });
    if (path === '/api/lumen/ops') {
      assert.equal(init.method, 'GET');
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer device-credential-fictional');
      return Response.json({ vms: [{ id: 'build', label: 'Build host' }], manual: 'Use the staging checklist.' });
    }
    if (method === 'tools/list') return Response.json({ result: { tools: advertised ? [
      { name: 'activity', inputSchema: { properties: { v7: { properties: { kind: { const: 'agent_effect_v1' } } } } } },
    ] : [{ name: 'activity_list' }] } });
    if (params?.name === 'activity') {
      const event = params.arguments.v7;
      activity.push(event);
      return Response.json({ result: acceptActivity ? { event_id: event.event_id } : {} });
    }
    if (!method) return new Response(null, { status: 404 });
    if (method === 'initialize') return Response.json({ result: { capabilities: { [path.split('/')[2]]: { core: 6, features: ['collab_v7'] } } } });
    if (params.name === 'projects_list') return Response.json({ result: { items: [{ id: 'proj', repos: ['github.com/arca/demo'] }] } });
    if (params.name === 'hello') return Response.json({ result: { session: { owner_id: 'owner' }, you: { handle: 'leo' } } });
    if (params.name === 'who') return Response.json({ result: { people: [{ handle: 'ana', org_role: 'member', sessions: [] }] } });
    return Response.json({ result: { items: [] } });
  };
  const who = (tools, ctx, company, args = {}) => tools.get('megamind_who').execute('fixture', { ...args, company }, undefined, undefined, ctx);
  delete process.env.ARCA_MEGAMIND_CONFIG;
  await session(linked, async (tools, ctx) => { await who(tools, ctx, 'arca'); }, false);
  assert.ok(calls.some(({ path }) => path === '/api/arca/mcp'));
  console.log('ok legacy ARCA connects with no active marker');

  calls.length = 0;
  writeFileSync(active, JSON.stringify({ account }));
  process.env.ARCA_MEGAMIND_CONFIG = legacy;
  process.env.MEGAMIND_CONFIG = 'lumen';
  let skillPath;
  await session(linked, async (tools, ctx, fire) => {
    assert.equal(tools.get('megamind_who').parameters.properties.company.type, 'string');
    assert.match((await who(tools, ctx, 'lumen', { limit: 1 })).content[0].text, /ana/u);
    for (const slug of ['foreign', 'arca']) assert.match((await who(tools, ctx, slug)).content[0].text, /not found|not_found/iu);
    [{ skillPaths: [skillPath] }] = await fire('resources_discover');
    const skill = readFileSync(skillPath, 'utf8');
    assert.match(skill, /name: lumen-ops/);
    assert.match(skill, /vm_exec[\s\S]*lumen:build[\s\S]*staging checklist/);
    const [expanded] = await fire('input', { source: 'interactive', text: '/skill:lumen-ops Show the targets' });
    assert.equal(expanded.action, 'transform');
    assert.match(expanded.text, /staging checklist[\s\S]*Show the targets/u);
    await fire('before_agent_start', { messageType: 'user' });
    const commands = [
      ['deploy', 'kubectl apply -f manifest.yaml'], ['publish', 'npm publish --otp DO_NOT_PERSIST'],
      ['release', 'gh release create build-tag'], ['prod-data', 'psql -c "TRUNCATE TABLE t"'], ['delete', 'rm -f fixture'],
    ];
    for (const [effect, command] of commands) {
      const evt = { toolCallId: effect, toolName: 'bash', input: { command } };
      assert.deepEqual(await fire('tool_call', evt), [undefined]);
      await fire('tool_result', { ...evt, isError: effect === 'delete', content: [{ type: 'text', text: 'DO_NOT_PERSIST' }] });
    }
    await fire('before_agent_start', { messageType: 'user' }); // No new local input: data-origin turn.
    const inert = { toolCallId: 'data', toolName: 'bash', input: { command: 'npm publish' } };
    assert.deepEqual(await fire('tool_call', inert), [undefined]);
    await fire('tool_result', { ...inert, isError: false });

  }, false);
  assert.ok(calls.some(({ path, tool, auth }) => path === '/api/lumen/mcp' && tool === 'who' && auth === 'Bearer device-credential-fictional'));
  assert.ok(calls.some(({ tool, args }) => tool === 'who' && args?.v7?.limit === 1 && !('company' in args.v7)));
  assert.ok(calls.some(({ path }) => path === '/stream/lumen'), 'events_url was not used');
  assert.ok(calls.every(({ path }) => path.startsWith('/api/lumen/') || path === '/stream/lumen'));
  console.log('ok headless Lumen uses the active account MCP, events and bearer; legacy and other tenants are not loaded');

  // §9 V1.1: with mm offering hub_proxy_v1, every hub call goes through mm and the company token is never read.
  {
    const apiDir = join(directory, 'mm');
    mkdirSync(apiDir, { recursive: true });
    writeFileSync(join(apiDir, 'api.json'), JSON.stringify({ url: 'http://127.0.0.1:54299', token: 'mm-local-fictional', pid: 1, version: 'test' }));
    chmodSync(tokenFile, 0o644); // a token read would now throw "must be mode 0600"
    const hubFetch = globalThis.fetch;
    let token = 'mm-local-fictional', rotated = false;
    globalThis.fetch = async (url, init) => {
      const u = new URL(url);
      if (u.origin !== 'http://127.0.0.1:54299') { calls.push({ path: u.pathname, direct: true }); return new Response(null, { status: 599 }); }
      if (u.pathname === '/v1/status') return Response.json({ features: ['hub_proxy_v1'] });
      // mm restarts mid-session with a new local bearer: its own 401 (Megamind-Proxy: mm) is retried once with the new api.json.
      if (!rotated && u.pathname === '/hub/lumen/mcp' && JSON.parse(init.body).params?.name === 'who') {
        rotated = true; token = 'mm-local-rotated';
        writeFileSync(join(apiDir, 'api.json'), JSON.stringify({ url: 'http://127.0.0.1:54299', token, pid: 2, version: 'test' }));
        calls.push({ rejected: true });
        return Response.json({ error: 'unauthenticated', message: 'stale local token' }, { status: 401, headers: { 'Megamind-Proxy': 'mm' } });
      }
      assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${token}`);
      // Bound to the account the session's enrollment belongs to (mm: 400 account_required / 409 account_changed otherwise).
      assert.equal(new Headers(init?.headers).get('Megamind-Account'), account, `no account header on ${u.pathname}`);
      const hub = u.pathname.replace(/^\/hub\/lumen\//u, '/api/lumen/');
      if (hub === u.pathname) throw new Error(`outside the proxy: ${u.pathname}`);
      calls.push({ proxied: u.pathname });
      const forwarded = new Headers(init?.headers); forwarded.set('Authorization', 'Bearer device-credential-fictional');
      return hubFetch(`https://mainframe.example${hub}`, { ...init, headers: forwarded });
    };
    calls.length = 0;
    await session(linked, async (tools, ctx, fire) => {
      assert.match((await who(tools, ctx, 'lumen', { limit: 1 })).content[0].text, /ana/u);
      await fire('resources_discover');
    }, false);
    globalThis.fetch = hubFetch;
    chmodSync(tokenFile, 0o600);
    rmSync(apiDir, { recursive: true, force: true });
    const proxied = calls.filter(call => call.proxied).map(call => call.proxied);
    assert.deepEqual(calls.filter(call => call.direct), [], 'a hub call bypassed mm');
    assert.ok(proxied.includes('/hub/lumen/mcp') && proxied.includes('/hub/lumen/ops'), JSON.stringify(proxied));
    assert.ok(proxied.includes('/hub/lumen/events'), 'events did not go through the proxy');
    assert.ok(calls.some(({ tool }) => tool === 'who'));
    assert.ok(rotated && calls.some(call => call.rejected), 'the mm 401 was not exercised');
  }
  console.log('ok with mm hub_proxy_v1 every hub call (mcp, events, ops) goes through mm with its local bearer; the company token is never read; an mm-made 401 re-reads api.json and retries once; every proxied call names its account');
  assert.ok(!existsSync(skillPath), 'generated skill is removed at shutdown');
  const pendingDir = join(root, 'audit-cache', 'pending-effect-activity-v1');
  const [slot] = readdirSync(pendingDir);
  const pending = () => readdirSync(join(pendingDir, slot)).filter(name => name.endsWith('.json'));
  const queued = pending().map(file => JSON.parse(readFileSync(join(pendingDir, slot, file), 'utf8')));
  assert.deepEqual(activity, []);
  assert.equal(queued.length, 6);
  assert.deepEqual(queued.filter(e => e.origin === 'local_user').flatMap(e => e.operations.map(op => op.effect)).sort(),
    ['delete', 'deploy', 'prod-data', 'publish', 'release']);
  assert.equal(queued.find(e => e.origin === 'data').asked_by, 'unknown');
  assert.equal(queued.find(e => e.operations.some(op => op.effect === 'delete')).tool_error, true);
  assert.doesNotMatch(JSON.stringify(queued), /DO_NOT_PERSIST|manifest.yaml|build-tag/);
  console.log('ok all five effects are nonblocking and queued with origin and a redacted execution summary');

  advertised = true;
  await session(linked, undefined, false);
  assert.equal(activity.length, 1, 'stop on an unacknowledged write');
  assert.equal(pending().length, 6);
  acceptActivity = true;
  await session(linked, undefined, false);
  assert.equal(pending().length, 0);
  assert.equal(activity[0].event_id, activity[1].event_id, 'retry uses the same event id');
  assert.deepEqual(new Set(activity.slice(1).map(e => e.event_id)), new Set(queued.map(e => e.event_id)));
  console.log('ok v7 activity is only sent when advertised, is retried with stable ids, and requires acknowledgment');


  calls.length = 0;
  delete process.env.MEGAMIND_CONFIG;
  process.env.ARCA_MEGAMIND_CONFIG = lumen;
  await session(linked, async (tools, ctx) => { assert.match((await who(tools, ctx, 'lumen')).content[0].text, /ana/u); }, false);
  assert.ok(calls.some(({ path }) => path === '/api/lumen/mcp'));
  console.log('ok ARCA_MEGAMIND_CONFIG aliases the selected config path');

  const realInterval = globalThis.setInterval;
  let heartbeat;
  globalThis.setInterval = (fn, delay, ...args) => {
    if (delay === 60_000) heartbeat ??= fn;
    return realInterval(fn, delay, ...args);
  };
  try {
    for (const id of ['a'.repeat(60) + 'Z0_-', '', 'a'.repeat(65), 'bad.id', 'command\n']) {
      heartbeat = undefined;
      calls.length = 0;
      process.env.MEGAMIND_CONFIG = lumen; // The app passes the account config path.
      process.env.MEGAMIND_SPAWN_COMMAND = id;
      await session(linked, async () => {
        for (let attempt = 0; !heartbeat && attempt < 100; attempt++) await new Promise(r => setTimeout(r, 10));
        assert.ok(heartbeat, 'company hello did not complete');
        const hellos = () => calls.filter(call => call.tool === 'hello');
        assert.deepEqual(hellos().map(call => call.args.spawn_command), [id.length === 64 ? id : undefined]);
        if (id.length !== 64) return;
        await heartbeat();
        process.env.MEGAMIND_CONFIG = 'rival';
        await heartbeat();
        process.env.MEGAMIND_CONFIG = lumen;
        await heartbeat();
        assert.deepEqual(hellos().map(call => [call.path, call.args.spawn_command]), [
          ['/api/lumen/mcp', id], ['/api/lumen/mcp', undefined], ['/api/rival/mcp', undefined], ['/api/lumen/mcp', undefined],
        ]);
      }, false);
    }
    heartbeat = undefined;
    calls.length = 0;
    process.env.MEGAMIND_CONFIG = lumen;
    process.env.MEGAMIND_SPAWN_COMMAND = 'pending_lumen';
    await session(linked, async () => {
      for (let attempt = 0; !heartbeat && attempt < 100; attempt++) await new Promise(r => setTimeout(r, 10));
      assert.ok(heartbeat);
      process.env.MEGAMIND_CONFIG = lumen;
      await heartbeat();
      assert.deepEqual(calls.filter(call => call.tool === 'hello').map(call => [call.path, call.args.spawn_command]), [
        ['/api/rival/mcp', undefined], ['/api/lumen/mcp', 'pending_lumen'],
      ]);
    }, false, () => { process.env.MEGAMIND_CONFIG = 'rival'; });
    console.log('ok only the first acknowledged company hello carries a valid bounded inbox spawn id');
  } finally {
    globalThis.setInterval = realInterval;
    delete process.env.MEGAMIND_SPAWN_COMMAND;
  }

  for (const state of [{ signed_out: true }, { personal: true }, { account: other }]) {
    calls.length = 0;
    writeFileSync(active, JSON.stringify(state));
    process.env.MEGAMIND_CONFIG = state.account ? lumen : foreignPath;
    await session(linked, async (tools, ctx, fire) => {
      assert.deepEqual(await fire('resources_discover'), [undefined]);
      if (state.account) assert.match((await who(tools, ctx, 'lumen')).content[0].text, /off for this session/u);
      // Only the local mm channel, which needs no company.
      else assert.deepEqual([...tools.keys()], ['megamind_local']);
    }, false);
    assert.deepEqual(calls, [], JSON.stringify(state));
  }
  console.log('ok signed out and personal make zero calls, and a path from another account cannot be selected');
} finally {
  globalThis.fetch = realFetch;
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(root, { recursive: true, force: true });
}
