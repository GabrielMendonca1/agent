#!/usr/bin/env node
// Pi real, sem provedor: compare o catálogo do loader com o prompt produzido pela extensão.
import './lib/hermetic-test-env.mjs';
import { installSkillTwinFilter } from '../agent/core/artifact-pin.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const pi = join(process.env.AGENT_STORE || join(homedir(), '.local/share/agent'), 'current/lib/node_modules/@earendil-works/pi-coding-agent');
const home = mkdtempSync(join(tmpdir(), 'agent-skill-policy-'));
const agentDir = join(home, 'profile');
const cwd = join(home, 'project');
const repo = fileURLToPath(new URL('../', import.meta.url));
const put = (parent, name, hidden = false) => {
  const path = join(parent, name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'SKILL.md'), `---\nname: ${JSON.stringify(name)}\ndescription: SENTINELA ${name}\n${hidden ? 'disable-model-invocation: true\n' : ''}---\n`);
  return path;
};
try {
  Object.assign(process.env, { HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agentDir, ARCA_MEGAMIND_CONFIG: 'none', PI_OFFLINE: '1' });
  const { DefaultResourceLoader, ExtensionRunner, SessionManager } = await import(pathToFileURL(join(pi, 'dist/index.js')).href);
  const { buildSystemPrompt } = await import(pathToFileURL(join(pi, 'dist/core/system-prompt.js')).href);
  const personal = join(home, '.agents/skills');
  put(personal, 'omni-ops');
  put(personal, 'cua-driver');
  put(personal, 'hidden', true);
  put(personal, '@user');
  put(join(agentDir, 'skills'), 'agenda');
  put(join(agentDir, 'skills'), 'computer-use');
  put(join(cwd, '.agents/skills'), 'project-only');
  symlinkSync(put(home, 'linked'), join(personal, 'linked'), 'junction');
  const runtimeSkills = join(repo, 'agent/skills');
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ skills: [runtimeSkills, join(repo, 'skills'), '!cua-driver'] }));
  const loader = new DefaultResourceLoader({ cwd, agentDir, noExtensions: true, noPromptTemplates: true, noThemes: true,
    additionalExtensionPaths: [join(repo, 'agent/extensions/agent/prompt.ts')] });
  const expected = ['@user', 'agenda', 'computer-use', 'linked', 'megamind', 'omni-ops', 'plan'];
  for (const phase of ['parent', 'reload', 'child']) {
    process.env.AGENT_CHILD = phase === 'child' ? '1' : '0';
    await loader.reload();
    const { extensions, runtime, errors } = loader.getExtensions();
    assert.deepEqual(errors, []);
    const runner = new ExtensionRunner(extensions, runtime, cwd, SessionManager.inMemory(cwd));
    const { skills } = loader.getSkills();
    const catalog = JSON.stringify(skills);
    const names = skills.map(s => s.name);
    assert.deepEqual(names.sort(), [...expected, 'creative-ui', 'impeccable', 'humanizer', 'teach', 'repeat', 'hidden', 'project-only'].sort());
    assert.ok(!names.includes('cua-driver'));
    assert.equal(skills.find(s => s.name === 'computer-use').filePath, join(runtimeSkills, 'system/computer-use/SKILL.md'));
    if (phase !== 'child') {
      // Every known skill is loaded wherever it is mentioned; other text and other commands stay as written.
      runtime.getCommands = () => skills.map(s => ({ name: `skill:${s.name}`, source: 'skill', sourceInfo: { path: s.filePath } }));
      const input = async text => { const r = await runner.emitInput(text, undefined, 'interactive'); return r.action === 'transform' ? r.text : text; };
      const loaded = text => [...text.matchAll(/^<skill name="([^"]+)"/gm)].map(m => m[1]);
      for (const [text, expected] of [['/skill:agenda now', ['agenda']], ['fix it, then run /skill:agenda.', ['agenda']], ['use /skill:plan and /skill:agenda, then /skill:plan', ['plan', 'agenda']],
        ['read /skill:unknown and a/skill:agenda', []], ['/other /skill:agenda', []]]) {
        const out = await input(text);
        assert.deepEqual(loaded(out), expected, text);
        if (!expected.length) assert.equal(out, text);
      }
    }
    for (const selectedTools of [['read'], ['bash'], ['write']]) {
      const { systemPromptOptions } = await runner.emitBeforeAgentStart({ messageType: 'user', prompt: 'oi' }, { cwd, skills, selectedTools });
      const prompt = buildSystemPrompt(systemPromptOptions);
      const advertised = [...prompt.matchAll(/^Skills in .+?\): (.+)\.$/gm)].flatMap(m => m[1].replace(/ \([^()]*\)/g, '').split(', ')).sort();
      assert.deepEqual(advertised, phase === 'child' || selectedTools[0] === 'write' ? [] : expected, `${phase} ${selectedTools}`);
      for (const name of ['computer-use', 'plan', 'megamind']) {
        const description = skills.find(s => s.name === name).description.replace(/\.$/, '');
        assert.equal(prompt.includes(`${name} (${description})`), advertised.includes(name), name);
      }
      assert.doesNotMatch(prompt, /<skills>|SENTINELA/);
    }
    assert.equal(JSON.stringify(loader.getSkills().skills), catalog, 'o prompt não altera o catálogo');
  }
  assert.match(readFileSync(join(personal, 'hidden/SKILL.md'), 'utf8'), /disable-model-invocation: true/);
  // App links in ~/.agents/skills can move on rollback. A name absent from the pinned
  // artifact has no collision diagnostic, but must not leak into its live sessions.
  const releasesDir = join(home, 'runtime/releases');
  const other = join(releasesDir, 'b'.repeat(64), 'agent/skills/standard');
  symlinkSync(put(other, 'retired'), join(personal, 'retired'), 'junction');
  // The same skill from two artifacts is one skill; a personal one with a taken name is a real collision.
  const own = join(releasesDir, 'a'.repeat(64), 'agent/skills/standard');
  put(own, 'twin'); put(own, 'taken'); put(personal, 'taken');
  symlinkSync(put(other, 'twin'), join(personal, 'twin'), 'junction');
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ skills: [runtimeSkills, own, '!cua-driver'] }));
  await loader.reload();
  const collisions = () => loader.getSkills().diagnostics.filter(d => d.type === 'collision').map(d => d.collision.name).filter(n => ['twin', 'taken'].includes(n)).sort();
  assert.deepEqual(collisions(), ['taken', 'twin']);
  const before = loader.getSkills().skills.map(s => s.name);
  assert.ok(before.includes('retired'));
  installSkillTwinFilter(DefaultResourceLoader, { releasesDir: realpathSync(releasesDir), artifactId: 'a'.repeat(64) });
  assert.deepEqual(loader.getSkills().skills.map(s => s.name), before.filter(n => n !== 'retired'));
  assert.deepEqual(collisions(), ['taken']);
  console.log('PASS catálogo, seleção do prompt, exclusão, colisão, reload e Agent filho sem skills');
} finally {
  rmSync(home, { recursive: true, force: true });
}
