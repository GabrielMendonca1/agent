#!/usr/bin/env node
import './lib/hermetic-test-env.mjs';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createArtifactLink, hash, packArchive, extractArchive, inventory, validateDirectory } from './lib/agent-distribution.mjs';
import { PORTABLE_NODE_TARGETS, PORTABLE_NODE_VERSION } from './lib/portable-node.mjs';
const root=realpathSync(mkdtempSync(join(tmpdir(),'agent-dist-test-'))), repo=resolve(fileURLToPath(new URL('..',import.meta.url)));
const json=(p,v)=>{mkdirSync(dirname(p),{recursive:true});writeFileSync(p,`${JSON.stringify(v,null,2)}\n`);};
const load=p=>JSON.parse(readFileSync(p,'utf8'));
let checks=0;
const passed=name=>{checks++;console.log(`ok ${name}`);};
const test=(name,fn)=>{fn();passed(name);};
const testAsync=async (name,fn)=>{await fn();passed(name);};
// Reproduce a normal updater's modes even on hosts running the gate with umask 002 or 077.
// The installer still sets its own umask 077, so reusing a release crosses both modes.
const originalUmask=process.umask(0o022);
try {
 const source=join(root,'source');mkdirSync(source);
 cpSync(join(repo,'scripts'),join(source,'scripts'),{recursive:true});
 const runtimeFile=join(source,'scripts/lib/agent-runtime.mjs');
 writeFileSync(runtimeFile,readFileSync(runtimeFile,'utf8').replace('const normalized = validateConfig(config, path);', 'if (process.env.FIXTURE_FAIL_CONFIG === "1") throw Error("fixture config failure"); const normalized = validateConfig(config, path);'));

 mkdirSync(join(source,'overlay'));writeFileSync(join(source,'overlay/base.patch'),'fixture patch');writeFileSync(join(source,'overlay/README.md'),'fixture');
 const patch={name:'base',path:'overlay/base.patch',sha256:hash(Buffer.from('fixture patch')),tests:['fixture.test.ts']};
 const manifest={name:'agent',officialPackage:'fixture-pi',officialRepository:'https://example.invalid/pi',overlayRef:'v1.0.0',overlayBase:'a'.repeat(40),patches:[patch],compatibility:{forbiddenOverlayMarkers:[],upstreamLayouts:[{name:'classic',binPi:'dist/cli.js'}],bundleMarkers:[{name:'base',path:'dist/cli.js',marker:'BASE',patch:'base'}]}};
 json(join(source,'overlay/manifest.json'),manifest);
 mkdirSync(join(source,'agent/core'),{recursive:true});writeFileSync(join(source,'agent/core/runtime.mjs'),'// no-op fixture preload\n');
 mkdirSync(join(source,'agent/extensions/agent/demo'),{recursive:true});writeFileSync(join(source,'agent/extensions/agent/demo/index.ts'),'// fixture extension\n');
 mkdirSync(join(source,'extensions/megamind'),{recursive:true});writeFileSync(join(source,'extensions/megamind/index.ts'),'// fixture Megamind\n');
 mkdirSync(join(source,'skills/megamind'),{recursive:true});writeFileSync(join(source,'skills/megamind/SKILL.md'),'---\nname: megamind\ndescription: fixture\n---\nfixture');
 const env={PATH:process.env.PATH,HOME:join(root,'home'),USERPROFILE:join(root,'home'),
  PI_CODING_AGENT_DIR:join(root,'home/.agent'),AGENT_PROFILE:join(root,'home/.agent'),AGENT_STORE:join(root,'store'),TMPDIR:join(root,'tmp'),
  AGENT_WARM_START:'0',AGENT_RUST_AUTO_INSTALL:'0',GIT_CONFIG_NOSYSTEM:'1',
  HTTP_PROXY:'http://127.0.0.1:0',HTTPS_PROXY:'http://127.0.0.1:0',NO_PROXY:'127.0.0.1',NODE_USE_ENV_PROXY:'1'};
 mkdirSync(env.HOME);mkdirSync(env.TMPDIR);
 const run=(command,args,ok=true,extra={})=>{
  const r=spawnSync(command,args,{env:{...env,...extra},encoding:'utf8',cwd:source});
  assert.equal(r.status===0,ok,r.stdout+r.stderr);return r;
 };
 for(const args of [['init','-q'],['-c','user.name=fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','--allow-empty','-qm','fixture']]) run('git',args);
 const api=await import(pathToFileURL(join(source,'scripts/agent-update.mjs')));
 function release(id) {
  const dir=join(root,id),pkg=join(dir,'lib/node_modules/fixture-pi');mkdirSync(join(pkg,'dist/core'),{recursive:true});mkdirSync(join(dir,'bin'));
  json(join(pkg,'package.json'),{name:'fixture-pi',version:'1.0.0',bin:{pi:'dist/cli.js'}});
  writeFileSync(join(pkg,'dist/core/model-runtime.js'),'export class ModelRuntime {}');
  writeFileSync(join(pkg,'dist/cli.js'),`#!/usr/bin/env node\n// BASE ${id}\nif(process.argv.includes('--version'))console.log('1.0.0');else {console.log(JSON.stringify({type:'fixture',args:process.argv.slice(2),runtime:process.env.AGENT_RUNTIME_ENABLED,piRoot:process.env.AGENT_PI_ROOT,legacyHome:process.env.AGENT_JUICE_HOME}));process.exit(Number(process.env.FIXTURE_EXIT||0));}\n`,{mode:0o755});
  symlinkSync('../lib/node_modules/fixture-pi/dist/cli.js',join(dir,'bin/pi'), 'file');
  const fp=hash(Buffer.concat([readFileSync(join(source,'overlay/manifest.json')),readFileSync(join(source,patch.path))]));
  json(join(dir,'agent-release.json'),{officialRef:'v1.0.0',officialCommit:'a'.repeat(40),officialVersion:'1.0.0',overlayFingerprint:fp,patches:{base:patch.sha256},optionalLayers:[],digestAlgorithm:3,treeDigest:api.digestTree(dir)});
  return dir;
 }
 const dist=join(source,'scripts/agent-dist.mjs'), updater=join(source,'scripts/agent-update.mjs');
 test('Windows adoption preserves both foreign launchers and only rolls back unchanged new ones',()=>{
  const updaterHome=join(root,'win-launcher-home'), cmd=join(updaterHome,'.local/bin/agent.cmd');
  const ps1=join(dirname(cmd),'agent.ps1');
  const adopt=(wrapper,ok=true,extra='')=>run(process.execPath,['--input-type=module','-e',
   `import { adoptWindowsLauncher, removeCreatedWindowsLaunchers } from ${JSON.stringify(pathToFileURL(updater).href)};
    import { writeFileSync } from 'node:fs';
    const created = [];
    adoptWindowsLauncher(process.env.FIXTURE_WRAPPER, 'fixture', created);
    ${extra}`],ok,{HOME:updaterHome,USERPROFILE:updaterHome,FIXTURE_WRAPPER:wrapper});
  const wrapper=join(env.AGENT_STORE,'bin/pi-wrapper.cmd');
  mkdirSync(dirname(ps1),{recursive:true});
  writeFileSync(ps1,'# foreign');
  assert.match(adopt(wrapper,false).stderr,/Will not overwrite .*agent\.ps1/);
  assert.equal(existsSync(cmd),false);
  assert.equal(readFileSync(ps1,'utf8'),'# foreign');
  rmSync(ps1);
  adopt(wrapper,true,'removeCreatedWindowsLaunchers(created);');
  assert.equal(existsSync(cmd),false);
  assert.equal(existsSync(ps1),false);
  adopt(wrapper,true,`writeFileSync(${JSON.stringify(ps1)}, '# externally edited'); removeCreatedWindowsLaunchers(created);`);
  assert.equal(existsSync(cmd),false);
  assert.equal(readFileSync(ps1,'utf8'),'# externally edited');
  rmSync(ps1);
  adopt(wrapper);
  const original=readFileSync(cmd,'utf8');
  assert.ok(original.includes(`call "${wrapper}" %*`));
  adopt(wrapper,true,'removeCreatedWindowsLaunchers(created);');
  assert.equal(readFileSync(cmd,'utf8'),original);
  assert.match(adopt(join(root,'another','bin/pi-wrapper.cmd'),false).stderr,/Will not overwrite .*agent\.cmd/);
  assert.equal(readFileSync(cmd,'utf8'),original);
 });
 test('Windows maintenance routes pass the selected store to the updater',()=>{
  const wrapper=readFileSync(join(repo,'scripts/agent-wrapper.cmd'),'utf8');
  const routes=wrapper.split(/\r?\n/u).filter(line=>line.startsWith('"%NODE_BIN%" "%UPDATER%" '));
  assert.equal(routes.length,6);
  for (const route of routes) assert.match(route,/^"%NODE_BIN%" "%UPDATER%" --store "%STORE%"(?: |$)/u);
 });
 // The real PowerShell bootstrap can exercise launcher failure paths with a local,
 // hashed child fixture; no downloads or real profile needed.
 const powershell = process.platform === 'win32' ? 'powershell' : 'pwsh';
 if (spawnSync(powershell, ['-NoProfile', '-Command', 'exit 0']).status === 0) {
  const psDist=join(root,'ps-dist'), psHome=join(root,'ps-home'), psStore=join(psHome,'.local/share/agent');
  mkdirSync(psDist);
  const moduleName='agent-distribution.mjs';
  const fixture=Buffer.from(`import { writeFileSync } from 'node:fs';
    writeFileSync(process.env.FIXTURE_ARGS, JSON.stringify(process.argv.slice(2)));`);
  const capability='export const WINDOWS_LAUNCHER_CREATE_ONLY = 1;\nexport const INSTALLER_PROFILE_ISOLATION = 1;';
  const writeModule=body=>{
   writeFileSync(join(psDist,moduleName),body);
   writeFileSync(join(psDist,'SHA256SUMS'),`${hash(body)}  ${moduleName}\n`);
  };
  writeModule(Buffer.concat([fixture,Buffer.from(`\n${capability}\n`)]));
  const argsFile=join(root,'ps-args.json'), cmd=join(psHome,'.local/bin/agent.cmd');
  const psEnv={...process.env,HOME:psHome,USERPROFILE:psHome,AGENT_STORE:psStore,
   AGENT_RELEASE_DIR:psDist,AGENT_PORTABLE_NODE:'0',FIXTURE_ARGS:argsFile};
  const ps=(...args)=>spawnSync(powershell,['-NoProfile','-File',join(repo,'scripts/install.ps1'),...args],{env:psEnv,encoding:'utf8'});
  test('Windows bootstrap rejects a successful install missing the default launcher',()=>{
   const r=ps();
   assert.deepEqual(load(argsFile),['install','--adopt-launcher']);
   assert.notEqual(r.status,0,r.stdout+r.stderr);
   assert.match(r.stderr,/agent\.cmd/);
   assert.match(r.stderr,/powershell -NoProfile -File .*install\.ps1 --adopt-launcher --store/);
  });
  test('Windows bootstrap refuses an older verified distribution module before running it',()=>{
   mkdirSync(dirname(cmd),{recursive:true});
   writeFileSync(cmd,'@echo off\r\ncall "C:\\another\\pi-wrapper.cmd" %*\r\nexit /b\r\n');
   const original=readFileSync(cmd);
   rmSync(argsFile);
   writeModule(fixture);
   const r=ps();
   assert.notEqual(r.status,0,r.stdout+r.stderr);
   assert.match(r.stderr,/release bootstrap does not support protected Windows launcher adoption/);
   assert.deepEqual(readFileSync(cmd),original);
   assert.equal(existsSync(argsFile),false);
   writeModule(Buffer.concat([fixture,Buffer.from(`\n${capability}\n`)]));
   const alternate=ps('--store',join(root,'ps-alt'));
   assert.equal(alternate.status,0,alternate.stdout+alternate.stderr);
   assert.deepEqual(load(argsFile),['install','--store',join(root,'ps-alt')]);
   assert.deepEqual(readFileSync(cmd),original);
  });
  if (process.platform === 'win32') test('Windows bootstrap smokes an explicitly adopted custom store without AGENT_STORE',()=>{
   rmSync(cmd);
   const alternate=join(root,'ps-adopt-alt');
   const wrapper=join(alternate,'bin/pi-wrapper.cmd');
   const fixtureOverlay=join(root,'ps-smoke-overlay');
   mkdirSync(join(fixtureOverlay,'scripts'),{recursive:true});
   writeFileSync(join(fixtureOverlay,'scripts/agent-launch.mjs'),`
     if (process.env.AGENT_STORE || process.argv[3] !== ${JSON.stringify(alternate)} || process.argv.at(-1) !== '--version') process.exit(8);
     console.log('custom store version fixture');`);
   mkdirSync(dirname(wrapper),{recursive:true});
   writeFileSync(wrapper,readFileSync(join(repo,'scripts/agent-wrapper.cmd'),'utf8')
    .replaceAll('__OVERLAY_REPO__',()=>fixtureOverlay).replaceAll('__AGENT_STORE__',()=>alternate));
   const body=Buffer.from(`${capability}\nimport { adoptWindowsLauncher } from ${JSON.stringify(pathToFileURL(updater).href)};
     if (!process.argv.includes('--adopt-launcher')) process.exit(7);
     adoptWindowsLauncher(${JSON.stringify(wrapper)}, ${JSON.stringify(fixtureOverlay)});`);
   writeModule(body);
   const r=ps('--adopt-launcher','--store',alternate);
   assert.equal(r.status,0,r.stdout+r.stderr);
   assert.match(r.stdout,/custom store version fixture/);
   writeFileSync(join(fixtureOverlay,'scripts/agent-update.mjs'),`
     if (process.env.AGENT_STORE || process.argv.slice(2).join("|") !== ${JSON.stringify(['--store',alternate,'--status'].join("|"))}) process.exit(9);
     console.log('custom store maintenance fixture');`);
   const maintenanceEnv={...psEnv};
   delete maintenanceEnv.AGENT_STORE;
   delete maintenanceEnv.AGENT_REPO;
   const maintenance=spawnSync(powershell,['-NoProfile','-Command',
    '& $env:FIXTURE_CMD overlay-status; exit $LASTEXITCODE'],{
    env:{...maintenanceEnv,FIXTURE_CMD:cmd},encoding:'utf8',
   });
   assert.equal(maintenance.status,0,maintenance.stdout+maintenance.stderr);
   assert.match(maintenance.stdout,/custom store maintenance fixture/);
  });
 } else {
  console.log('skip Windows bootstrap launcher fixtures (PowerShell unavailable)');
 }
 const a=release('release-a'),b=release('release-b'),outA=join(root,'dist-a'),outB=join(root,'dist-b');
 const { publicKey, privateKey }=generateKeyPairSync('ed25519');
 const keyPath=join(root,'fixture-signing.pem'),tagA='v-agent-a',tagB='v-agent-b';
 writeFileSync(keyPath,privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600,flag:'wx'});
 for (const [release,out,tag] of [[a,outA,tagA],[b,outB,tagB]]) {
  run(process.execPath,[dist,'--release',release,'--out',out,'--sign-key',keyPath,'--tag',tag]);
 }
 rmSync(keyPath);
 const unsignedA=join(root,'again');
 const archive=dir=>join(dir,readdirSync(dir).find(n=>n.endsWith('.tar.gz')));
 test('Windows directory links use absolute junction targets; file contract stays unchanged',()=>{
  const calls=[];
  const path=join(root,'link');
  createArtifactLink('target',path,{platform:'win32',directory:true,createSymlink:(...args)=>calls.push(args)});
  assert.deepEqual(calls[0],[join(root,'target'),path,'junction']);
  createArtifactLink('target',path,{platform:'win32',directory:false,createSymlink:(...args)=>calls.push(args)});
  assert.deepEqual(calls[1],['target',path,'file']);
 });
 test('merge host artifacts with verified checksums and both installers',()=>{
  const merged=join(root,'merged');
  run(process.execPath,[dist,'--merge',outA,outB,'--out',merged]);
  assert.equal(readdirSync(merged).filter(n=>n.endsWith('.tar.gz')).length,2);
  assert.ok(readFileSync(join(merged,'SHA256SUMS'),'utf8').includes('  install.ps1'));
  assert.equal(hash(readFileSync(archive(outA))),hash(readFileSync(join(merged,archive(outA).split('/').at(-1)))));
  writeFileSync(join(merged,'install.ps1'),'corrupt');
  run(process.execPath,[dist,'--merge',merged,'--out',join(root,'bad-merge')],false);
 });
 test('pack is deterministic and metadata portable',()=>{
  run(process.execPath,[dist,'--release',a,'--out',unsignedA]);
  assert.equal(hash(readFileSync(archive(outA))),hash(readFileSync(archive(unsignedA))));
  // Agent-only updates must reserve another physical pair, even when Pi bytes are unchanged.
  const changed=join(root,'core-only');writeFileSync(join(source,'extensions/megamind/index.ts'),'// changed standard integration');
  run(process.execPath,[dist,'--release',a,'--out',changed]);
  const changedRoot=join(root,'changed-payload');extractArchive(archive(changed),changedRoot);
  const originalRoot=join(root,'original-payload');extractArchive(archive(outA),originalRoot);
  assert.notEqual(load(join(changedRoot,'artifact.json')).releaseId,load(join(originalRoot,'artifact.json')).releaseId);

  const payload=join(root,'inspect');extractArchive(archive(outA),payload);const m=validateDirectory(payload);
  assert.equal(m.runtimeContract,3);assert.ok(!JSON.stringify(m).includes(root));assert.ok(!readFileSync(join(payload,'release/agent-release.json'),'utf8').includes('sourceRepo'));
 });
 const launcher=join(env.HOME,'.local/bin/agent'),store=env.AGENT_STORE,config=()=>load(join(store,'runtime/config.json'));
 const current=()=>realpathSync(join(store,'current'));
 test('bootstrap install A, first CLI, own profile, registered Megamind and core skills',()=>{
  const personal=join(env.PI_CODING_AGENT_DIR,'extensions/arca-megamind/index.ts');mkdirSync(dirname(personal),{recursive:true});writeFileSync(personal,'// personal alias sentinel');
  json(join(env.PI_CODING_AGENT_DIR,'settings.json'),{extensions:[dirname(personal)],defaultModel:'personal-model'});
  run('bash',[join(repo,'scripts/install.sh'),'--adopt-launcher'],true,{AGENT_RELEASE_DIR:unsignedA});
  assert.match(current(),/release-a-[0-9a-f]{10}$/);assert.ok(existsSync(launcher));
  assert.equal(load(join(store,'active.json')).release,undefined);
  assert.match(run(launcher,['overlay-status']).stdout,/Release: unknown/);
  assert.equal(config().version,2);assert.equal(config().juiceHome,undefined);
  const settings=load(join(env.PI_CODING_AGENT_DIR,'settings.json'));
  assert.ok(settings.extensions.some(p=>p.endsWith('/extensions/standard/megamind')));
  assert.equal(settings.defaultModel,'personal-model');assert.equal(readFileSync(personal,'utf8'),'// personal alias sentinel');
  assert.ok(settings.extensions.includes('-'+personal));
  assert.ok(settings.extensions.some(p=>p.endsWith('/extensions/agent/demo')));
  assert.ok(settings.skills.some(p=>p.endsWith('/agent/skills')));
  assert.deepEqual(settings.warnings,{anthropicExtraUsage:false});assert.equal(existsSync(join(env.PI_CODING_AGENT_DIR,'keybindings.json')),false);
  assert.ok(!existsSync(join(env.HOME,'.pi')));assert.ok(!existsSync(join(env.HOME,'.agent-juice')));
  assert.ok(!existsSync(join(env.HOME,'.bashrc')));assert.ok(!existsSync(join(env.HOME,'.zshrc')));
  const r=run(launcher,['--mode','json','-p','hello']);const observed=JSON.parse(r.stdout);
  assert.equal(observed.runtime,'1');assert.equal(observed.legacyHome,undefined);assert.deepEqual(observed.args,['--mode','json','-p','hello']);
  assert.equal(run(launcher,['-p','error'],false,{FIXTURE_EXIT:'7'}).status,7);
 });
 test('update B, idempotence, rollback A keeps resources/config paired',()=>{
  run(process.execPath,[updater,'--install-artifact',archive(outB)]);
  assert.equal(load(join(store,'active.json')).release,undefined);
  const previous=realpathSync(join(store,'previous'));assert.ok(previous.includes('/release-a-'));
  run(process.execPath,[updater,'--install-artifact',archive(outB)]);assert.equal(realpathSync(join(store,'previous')),previous);
  run(launcher,['overlay-rollback']);assert.ok(current().includes('/release-a-'));assert.ok(config().piRoot.startsWith(current()));
  assert.equal(load(join(store,'active.json')).release,undefined);
  const registrations=load(join(env.PI_CODING_AGENT_DIR,'settings.json')).extensions.filter(p=>!p.startsWith('-'));
  assert.ok(registrations.filter(p=>p.includes('/runtime/releases/')).every(p=>p.includes(config().artifactId)));
 });
 const snapshot=()=>[current(),readFileSync(join(store,'runtime/config.json'),'utf8'),readFileSync(join(env.PI_CODING_AGENT_DIR,'settings.json'),'utf8'),readFileSync(config().resourceReceipt,'utf8'),readFileSync(join(store,'active.json'),'utf8')];
 test('bad archive hash fails without changing pair/settings/receipt',()=>{
  const before=snapshot(),bad=join(root,'bad-hash');mkdirSync(bad);cpSync(archive(outB),join(bad,'bad.tar.gz'));writeFileSync(join(bad,'SHA256SUMS'),`${'0'.repeat(64)}  bad.tar.gz\n`);
  run(process.execPath,[updater,'--install-artifact',join(bad,'bad.tar.gz')],false);assert.deepEqual(snapshot(),before);
 });
 function altered(name,mutate) {
  const dir=join(root,name),payload=join(dir,'payload');mkdirSync(dir);extractArchive(archive(outB),payload);mutate(payload);
  const m=load(join(payload,'artifact.json'));m.files=inventory(payload);m.contentDigest=hash(JSON.stringify(m.files));json(join(payload,'artifact.json'),m);
  const tar=join(dir,`${name}.tar.gz`);packArchive(payload,tar);writeFileSync(join(dir,'SHA256SUMS'),`${hash(readFileSync(tar))}  ${name}.tar.gz\n`);return tar;
 }
 test('protected Windows bootstrap rejects an older verified payload updater before running it',()=>{
  const older=altered('old-launcher-updater',p=>writeFileSync(join(p,'bundle/scripts/agent-update.mjs'),
   `console.error('unprotected updater was executed');`));
  const rejected=run(process.execPath,[join(source,'scripts/lib/agent-distribution.mjs'),older,'--adopt-launcher'],false,
   {AGENT_REQUIRE_SAFE_WINDOWS_LAUNCHER:'1'});
  assert.match(rejected.stderr,/release updater does not support protected Windows launcher adoption/);
  assert.doesNotMatch(rejected.stderr,/unprotected updater was executed/);
 });
 test('wrong platform and content fail before executing payload',()=>{
  const before=snapshot();const wrong=altered('wrong-platform',p=>{const m=load(join(p,'artifact.json'));m.platforms=[{os:'wrong',arch:process.arch}];json(join(p,'artifact.json'),m);});
  run(process.execPath,[updater,'--install-artifact',wrong],false);assert.deepEqual(snapshot(),before);
  const corrupt=join(root,'inspect/bundle/scripts/agent-update.mjs');writeFileSync(corrupt,'throw Error("must not run")');
  assert.throws(()=>validateDirectory(join(root,'inspect')),/content digest/);
 });
 test('unsafe tar traversal and escaping links rejected before extraction',()=>{
  const original=gunzipSync(readFileSync(archive(outB)));
  for (const link of [false,true]) {
   let bytes=Buffer.from(original);const h=bytes.subarray(0,512),originalSize=parseInt(h.subarray(124,136).toString().replace(/\0.*$/s,''),8);h.fill(0,0,100);Buffer.from(link?'escape':'../escape').copy(h);
   if(link){h[156]=50;h.fill(0,157,257);Buffer.from('../../escape').copy(h,157);h.fill(0,124,136);Buffer.from('00000000000\0').copy(h,124);}
   h.fill(32,148,156);Buffer.from(`${h.reduce((a,b)=>a+b,0).toString(8).padStart(6,'0')}\0 `).copy(h,148);
   if(link) bytes=Buffer.concat([h,bytes.subarray(512+Math.ceil(originalSize/512)*512)]);
   const tar=join(root,`unsafe-${link}.tar.gz`);writeFileSync(tar,gzipSync(bytes));const dest=join(root,`unsafe-${link}`);
   assert.throws(()=>extractArchive(tar,dest),/unsafe archive path|unsafe symlink/);assert.equal(existsSync(dest),false);
  }
 });
 test('activation failure restores prior pointers/config/settings/receipt/metadata',()=>{
  const before=snapshot();
  const wrapper=join(store,'bin/pi-wrapper'),saved=readFileSync(wrapper);rmSync(wrapper);mkdirSync(wrapper);
  try {run(process.execPath,[updater,'--install-artifact',archive(outB)],false);assert.deepEqual(snapshot(),before);}
  finally {rmSync(wrapper,{recursive:true});writeFileSync(wrapper,saved,{mode:0o755});}
 });

 test('failure after resource switch restores the exact old receipt and registrations',()=>{
  const before=snapshot();
  run(process.execPath,[updater,'--install-artifact',archive(outB)],false,{FIXTURE_FAIL_CONFIG:'1'});
  assert.deepEqual(snapshot(),before);
 });
 test('failed adoption restores a regular launcher without following the new symlink',()=>{
  const before=snapshot(),wrapper=join(store,'bin/pi-wrapper'),wrapperBefore=readFileSync(wrapper);
  const link=readlinkSync(launcher),body='#!/bin/sh\necho personal launcher\n';
  rmSync(launcher);writeFileSync(launcher,body,{mode:0o751});chmodSync(launcher,0o751);
  try {
   run(process.execPath,[updater,'--install-artifact',archive(outB),'--adopt-launcher'],false,{FIXTURE_FAIL_CONFIG:'1'});
   assert.ok(lstatSync(launcher).isFile());if (process.platform !== 'win32') assert.equal(lstatSync(launcher).mode & 0o777,0o751);
   assert.equal(readFileSync(launcher,'utf8'),body);assert.deepEqual(readFileSync(wrapper),wrapperBefore);
   assert.deepEqual(snapshot(),before);
  } finally {rmSync(launcher,{force:true});symlinkSync(link,launcher, "file");}
 });
 async function checkRemote() {
  const contents=dir=>new Map(readdirSync(dir).map(name=>[name,readFileSync(join(dir,name))]));
  const assetsA=contents(outA),assetsB=contents(outB);
  let latest=assetsA, overrides=new Map();
  const requests=[];
  const server=createServer((req,res)=>{
   requests.push({path:req.url,authorization:req.headers.authorization});
   const [prefix,name,asset,...rest]=req.url.slice(1).split('/');
   let body;
   if (req.method==='GET' && !rest.length) {
    if (prefix==='node' && name===PORTABLE_NODE_VERSION && asset===target.file) body=nodeBytes;
    if (prefix==='release' || prefix==='alternate') {
     if (name==='latest.json' && !asset) body=latest.get(name);
     if (asset) {
      const files=name===tagA?assetsA:name===tagB?assetsB:undefined;
      body=overrides.has(asset)?overrides.get(asset):files?.get(asset);
     }
    }
   }
   if (body===undefined) res.writeHead(404).end();
   else res.writeHead(200,{'Content-Length':Buffer.byteLength(body)}).end(body);
  });

  // Allowlist system tools rather than assuming /usr/bin lacks node or gh (not true on Linux).
  const bin=join(root,'tools');mkdirSync(bin);
  const optional=['sha256sum','shasum','xz'];
  for (const tool of ['bash','curl','uname','mktemp','mkdir','rm','cat','tar','gzip','git','ps',...optional]) {
   const lookup=spawnSync('/bin/sh',['-c','command -v "$1"','sh',tool],{encoding:'utf8',env:{...env,PATH:'/usr/bin:/bin:/usr/sbin:/sbin'}});
   if (lookup.status===0) symlinkSync(lookup.stdout.trim(),join(bin,tool), "file");
   else assert.ok(optional.includes(tool),`missing system tool ${tool}: ${lookup.stderr}`);
  }
  const platform=`${process.platform}-${process.arch}`,target=PORTABLE_NODE_TARGETS[platform];
  assert.ok(target?.file.endsWith('.tar.gz') || target?.file.endsWith('.tar.xz'),`unsupported shell fixture target: ${platform}`);
  const nodeTree=join(root,'node-fixture/bin');mkdirSync(nodeTree,{recursive:true});
  const quote=s=>`'${s.replaceAll("'", "'\\''")}'`;
  const nodeTrace=join(root,'portable.trace');
  writeFileSync(join(nodeTree,'node'),`#!/bin/sh\nprintf '%s\\t%s\\n' "$0" "\${1:-}" >> ${quote(nodeTrace)}\nexec ${quote(process.execPath)} "$@"\n`,{mode:0o755});
  const nodeArchive=join(root,target.file);
  run(join(bin,'tar'),[target.file.endsWith('.xz')?'-cJf':'-czf',nodeArchive,'-C',root,'node-fixture'],true,{PATH:bin});
  const nodeBytes=readFileSync(nodeArchive);
  const home=join(root,'remote-home'),remoteStore=join(root,'remote-store'),profile=join(home,'.agent');mkdirSync(home);
  const remoteLauncher=join(home,'.local/bin/agent'),installer=join(repo,'scripts/install.sh');
  const portable=join(remoteStore,'node/current/bin/node');
  const activePath=join(remoteStore,'active.json'),identitiesPath=join(remoteStore,'release-identities.json');
  const token='synthetic-release-token',githubToken='synthetic-github-token';
  const snapshotTree=path=>{
   const st=lstatSync(path,{throwIfNoEntry:false});
   if (!st) return null;
   if (st.isSymbolicLink()) return readlinkSync(path);
   if (st.isDirectory()) return [st.mode,readdirSync(path).sort().map(name=>[name,snapshotTree(join(path,name))])];
   return [st.mode,hash(readFileSync(path))];
  };
  const snapshotPair=()=>['current','previous','active.json','release-identities.json','runtime/config.json'].map(name=>snapshotTree(join(remoteStore,name)))
   .concat(snapshotTree(profile),snapshotTree(load(join(remoteStore,'runtime/config.json')).resourceReceipt));

  await new Promise((resolve,reject)=>{
   server.once('error',reject);
   server.listen(0,'127.0.0.1',resolve);
  });
  try {
   const origin=`http://127.0.0.1:${server.address().port}`,baseUrl=`${origin}/release`;
   const remote={...env,PATH:bin,HOME:home,USERPROFILE:home,PI_CODING_AGENT_DIR:profile,AGENT_PROFILE:profile,AGENT_STORE:remoteStore,
    AGENT_RELEASE_BASE_URL:baseUrl,AGENT_RELEASE_PUBLIC_KEY:publicKey.export({type:'spki',format:'pem'}),
    AGENT_NODE_BASE_URL:`${origin}/node`,AGENT_NODE_SHA256:hash(nodeBytes)};
   const call=async (command,args,failure,extra={})=>{
    requests.length=0;
    // spawnSync would block the event loop serving the fixture's own HTTP requests.
    const child=spawn(command,args,{env:{...remote,...extra},cwd:source,stdio:['ignore','pipe','pipe'],timeout:30_000,killSignal:'SIGKILL'});
    let stdout='',stderr='';
    child.stdout.setEncoding('utf8').on('data',chunk=>stdout+=chunk);
    child.stderr.setEncoding('utf8').on('data',chunk=>stderr+=chunk);
    const [code,signal]=await new Promise((resolve,reject)=>{
     child.once('error',reject);child.once('close',(...result)=>resolve(result));
    });
    assert.equal(signal,null,`${command} ${args.join(' ')}: ${stderr}`);
    if (failure) {
     assert.notEqual(code,0,stdout);assert.match(stderr,failure);
    } else assert.equal(code,0,stdout+stderr);
    for (const secret of [token,githubToken]) assert.ok(!(stdout+stderr).includes(secret),'token leaked in command output');
    return stdout;
   };
   const paths=()=>requests.map(r=>r.path);
   const identity=(tag,dir)=>({tag,assetId:load(join(dir,'latest.json')).assets[platform].assetId,repo:'GabrielMendonca1/agent',baseUrl});
   const idA=identity(tagA,outA),idB=identity(tagB,outB);
   const assertActive=async id=>{
    assert.deepEqual(load(activePath).release,id);
    const current=realpathSync(join(remoteStore,'current'));
    assert.equal(basename(current),id.assetId);
    assert.deepEqual(load(identitiesPath)[current],id);
    assert.ok(load(join(remoteStore,'runtime/config.json')).piRoot.startsWith(`${current}/`));
    assert.ok((await call(remoteLauncher,['overlay-status'])).includes(`Release: ${id.tag} (assetId ${id.assetId}, repo ${id.repo})`));
    for (const file of [activePath,identitiesPath]) {
     const contents=readFileSync(file,'utf8');
     for (const secret of [token,githubToken]) assert.ok(!contents.includes(secret),`token leaked to ${file}`);
    }
   };
   await testAsync('installer checks portable Node SHA-256 before executing or activating',async ()=>{
    await call('bash',[installer],/Portable Node SHA-256 mismatch/,{AGENT_NODE_SHA256:'0'.repeat(64)});
    assert.deepEqual(paths(),[`/node/${PORTABLE_NODE_VERSION}/${target.file}`]);
    for (const path of [nodeTrace,portable,activePath,remoteLauncher,profile,join(remoteStore,'current')]) assert.ok(!existsSync(path),path);
   });
   await testAsync('signed remote install without gh or PATH node; wrapper uses node/current',async ()=>{
    await call('/bin/sh',['-c','! command -v gh && ! command -v node']);
    await call('bash',[installer,'--adopt-launcher'],undefined,{AGENT_RELEASE_TOKEN:token});
    const releaseRequests=requests.filter(r=>r.path.startsWith('/release/'));
    assert.ok(releaseRequests.some(r=>r.path===`/release/${tagA}/${basename(archive(outA))}`));
    assert.ok(releaseRequests.every(r=>r.authorization===`Bearer ${token}`));
    const nodeRequests=requests.filter(r=>r.path.startsWith('/node/'));
    assert.deepEqual(nodeRequests,[{path:`/node/${PORTABLE_NODE_VERSION}/${target.file}`,authorization:undefined}]);
    assert.equal(readlinkSync(join(remoteStore,'node/current')),PORTABLE_NODE_VERSION);
    assert.equal(realpathSync(portable),join(remoteStore,'node',PORTABLE_NODE_VERSION,'bin/node'));
    await assertActive(idA);
    writeFileSync(nodeTrace,'');
    const result=JSON.parse(await call(remoteLauncher,['-p','portable']));
    assert.deepEqual(result.args,['-p','portable']);assert.equal(result.runtime,'1');
    assert.ok(readFileSync(nodeTrace,'utf8').split('\n').some(line=>line.startsWith(`${portable}\t`) && line.endsWith('/scripts/agent-launch.mjs')));
   });
   const otherKey=generateKeyPairSync('ed25519').privateKey;
   const sum='SHA256SUMS',sig=`${sum}.sig`,module='agent-distribution.mjs';
   const marker=join(root,'unverified-bootstrap-ran');
   const cases=[
    ['missing signature',sig,undefined,/Cannot download SHA256SUMS\.sig/],
    ['corrupt signature',sig,'not-base64\n',/Invalid manifest signature/],
    ['wrong signer',sig,sign(null,assetsB.get(sum),otherKey).toString('base64'),/Invalid manifest signature/],
    ['tampered sums',sum,Buffer.concat([assetsB.get(sum),Buffer.from('\n')]),/Invalid manifest signature/],
    ['tampered bootstrap',module,`import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(marker)},'ran');`,/agent-distribution\.mjs SHA256SUMS mismatch/],
   ];
   for (const [name,file,body,error] of cases) {
    await testAsync(`installer rejects ${name} without executing or activating`,async ()=>{
     const before=[snapshotTree(remoteStore),snapshotTree(home)];
     overrides=new Map([[file,body]]);
     try {
      await call('bash',[installer,'--tag',tagB,'--adopt-launcher'],error);
      assert.deepEqual(paths(),['latest.json',sum,sig,...(file===module?[module]:[])].map(name=>`/release/${tagB}/${name}`));
      assert.ok(!existsSync(marker));
      assert.deepEqual([snapshotTree(remoteStore),snapshotTree(home)],before);
     } finally {overrides.clear();}
    });
   }
   await testAsync('agent update, rollback in both directions, and failed updates preserve signed identity',async ()=>{
    latest=assetsB;
    await call(remoteLauncher,['update'],undefined,{AGENT_RELEASE_TOKEN:token});
    assert.ok(paths().includes('/release/latest.json'));
    assert.ok(requests.every(r=>r.authorization===`Bearer ${token}`));
    await assertActive(idB);
    const rollback=async id=>{await call(remoteLauncher,['overlay-rollback']);await assertActive(id);};
    await rollback(idA);await rollback(idB);await rollback(idA);
    const before=snapshotPair(),beforeStore=snapshotTree(remoteStore);
    overrides.set(sig,'corrupt');
    try {
     await call(remoteLauncher,['update'],/invalid manifest signature/i);
     assert.deepEqual(paths(),['/release/latest.json',`/release/${tagB}/${sum}`,`/release/${tagB}/${sig}`]);
     assert.deepEqual(snapshotTree(remoteStore),beforeStore);
     assert.deepEqual(snapshotPair(),before);
    } finally {overrides.clear();}
    await call(remoteLauncher,['update'],/fixture config failure/,{FIXTURE_FAIL_CONFIG:'1'});
    assert.ok(paths().includes(`/release/${tagB}/${basename(archive(outB))}`));
    assert.deepEqual(snapshotPair(),before);
    await rollback(idB);await rollback(idA);
    await call(remoteLauncher,['overlay-update','--install-artifact',tagB]);await assertActive(idB);
   });
   await testAsync('installer and updater reuse immutable releases; inherited mirrors receive no tokens',async ()=>{
    const ambient={GITHUB_TOKEN:githubToken};
    const assertAnonymous=assetPath=>{
     assert.ok(paths().includes(assetPath),'expected a release tarball request to the mirror');
     assert.ok(requests.every(r=>r.authorization===undefined),'mirror received ambient credentials');
    };
    const installed=id=>join(remoteStore,'releases',id.assetId);
    const modesAndContentsA=snapshotTree(installed(idA)),modesAndContentsB=snapshotTree(installed(idB));
    if (process.platform !== "win32") assert.equal(lstatSync(installed(idA)).mode & 0o777,0o700);
    if (process.platform !== "win32") assert.equal(lstatSync(installed(idB)).mode & 0o777,0o755);
    const noBase={...ambient,AGENT_RELEASE_TOKEN:token,AGENT_RELEASE_BASE_URL:undefined};
    await call(remoteLauncher,['update'],undefined,{...noBase,AGENT_VERSION:tagA});
    assertAnonymous(`/release/${tagA}/${basename(archive(outA))}`);
    await assertActive(idA);
    assert.deepEqual(snapshotTree(installed(idA)),modesAndContentsA);

    const saved=load(activePath);
    json(activePath,{...saved,release:{...saved.release,baseUrl:'http://example.invalid/release'}});
    try {
     await call(remoteLauncher,['update'],/invalid release base URL.*HTTPS required/,noBase);
     assert.deepEqual(requests,[]);
     assert.equal(load(activePath).release.baseUrl,'http://example.invalid/release');
    } finally {json(activePath,saved);}

    const alternate=`${origin}/alternate`;
    await call(remoteLauncher,['update'],undefined,{...ambient,AGENT_RELEASE_BASE_URL:alternate,AGENT_RELEASE_TOKEN:token});
    assert.ok(paths().includes(`/alternate/${tagB}/${basename(archive(outB))}`));
    assert.ok(paths().every(path=>path.startsWith('/alternate/')));
    assert.ok(requests.every(r=>r.authorization===`Bearer ${token}`),'explicit mirror should receive only the release token');
    await assertActive({...idB,baseUrl:alternate});
    await call('bash',[installer,'--tag',tagB],undefined,ambient);
    assertAnonymous(`/release/${tagB}/${basename(archive(outB))}`);
    await assertActive(idB);
    assert.deepEqual(snapshotTree(installed(idB)),modesAndContentsB);
   });
  } finally {
   await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  }
 }
 await checkRemote();
 test('explicit runtime opt-out survives artifact updates without legacy profile sync',()=>{
  run(launcher,['overlay-update','--agent-disable']);
  assert.equal(load(join(env.PI_CODING_AGENT_DIR,'settings.json')).warnings,undefined);
  const before=readFileSync(join(env.PI_CODING_AGENT_DIR,'settings.json'),'utf8');
  run(process.execPath,[updater,'--install-artifact',archive(outA),'--adopt-launcher']);
  assert.equal(load(join(store,'active.json')).release,undefined);
  assert.equal(config().enabled,false);assert.equal(readFileSync(join(env.PI_CODING_AGENT_DIR,'settings.json'),'utf8'),before);
  assert.equal(existsSync(join(env.HOME,'.bashrc')),false);assert.equal(existsSync(join(env.HOME,'.zshrc')),false);
 });
 console.log(`install-artifact: ${checks} fixture checks OK; no provider inference or remote access`);
} finally {
 process.umask(originalUmask);
 rmSync(root,{recursive:true,force:true});
}
