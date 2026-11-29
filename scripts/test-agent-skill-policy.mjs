#!/usr/bin/env node
// Catálogo completo para comandos; anúncio automático mínimo. SDKs reais, sem modelo/rede.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.env.AGENT_PI_ROOT || join(process.env.AGENT_STORE || join(homedir(), '.local/share/agent'), 'current/lib/node_modules/@earendil-works/pi-coding-agent');
const enrollmentHome = mkdtempSync(join(tmpdir(), 'agent-skill-enrollment-'));
const originalHome = process.env.HOME;
const originalConfig = process.env.ARCA_MEGAMIND_CONFIG;
process.env.HOME = enrollmentHome;
process.env.ARCA_MEGAMIND_CONFIG = 'none';
const policy = await import('../agent/core/skill-policy.mjs');
const dir = mkdtempSync(join(tmpdir(), 'agent-skill-policy-'));
const savedEnv = { ...process.env };
delete process.env.AGENT_CHILD;
delete process.env.AGENT_CHILD_SKILLS;
const names = ['peers', 'megamind', 'arca-ops', 'omni-ops', 'goal', 'grill', 'cua', 'computer-use', 'debug', 'tdd', 'pr', 'handoff', 'sources', 'html-plan', 'ui-review', 'pessoal'];
try {
  for (const name of names) {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: Uso de ${name}\n---\n`);
  }
  const bytes = names.map(name => readFileSync(join(dir, name, 'SKILL.md'), 'utf8'));
  for (const entry of ['dist/index.js']) {
    const sdk = await import(pathToFileURL(join(root, entry)).href);
    const source = names.map(name => ({ name, description: `Uso de ${name}`, filePath: join(dir, name, 'SKILL.md'), baseDir: join(dir, name), source: 'user', disableModelInvocation: false }));
    const before = JSON.stringify(source);
    const loader = new sdk.DefaultResourceLoader({ cwd: dir, agentDir: dir, settingsManager: sdk.SettingsManager.inMemory({ packages: [] }), noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, skillsOverride: () => ({ skills: source, diagnostics: [] }) });
    await loader.reload();
    assert.equal(loader.getSkills().skills.length, names.length);
    policy.restoreSkillPolicyEnvironment(process.env);
    process.env.PI_AUTOMATIC_SKILLS = 'pessoal'; // configuração nativa a preservar no opt-out
    policy.installSkillPolicy(sdk.formatSkillsForPrompt);
    policy.installSkillPolicy(sdk.formatSkillsForPrompt); // idempotente
    const result = loader.getSkills();
    assert.deepEqual(result.skills.map(s => s.name), names, 'todos continuam disponíveis para /skill:');
    assert.deepEqual(result.skills.filter(s => !s.disableModelInvocation).map(s => s.name), names, 'catálogo e flags nativos intactos');
    const prompt = sdk.formatSkillsForPrompt(result.skills);
    for (const name of names) assert.equal(prompt.includes(`<name>${name}</name>`), policy.automaticSkillNames().includes(name), `${entry}: anúncio de ${name}`);
    assert.equal(JSON.stringify(source), before, 'o catálogo original não é mutado');
    assert.deepEqual(names.map(name => readFileSync(join(dir, name, 'SKILL.md'), 'utf8')), bytes, 'arquivos pessoais intactos');
    await loader.reload();
    assert.equal(sdk.formatSkillsForPrompt(loader.getSkills().skills), prompt, 'reload mantém curadoria');
    policy.restoreSkillPolicyEnvironment(process.env);
    assert.equal(process.env.PI_AUTOMATIC_SKILLS, 'pessoal', 'opt-out restaura env nativa anterior');
    assert.deepEqual([...sdk.formatSkillsForPrompt(result.skills).matchAll(/<name>([^<]+)<\/name>/g)].map(m => m[1]), ['pessoal']);
    delete process.env.PI_AUTOMATIC_SKILLS;
    console.log(`ok ${entry}: system automáticas, catálogo inteiro, fonte intacta e reload`);
  }
  // Subagent com allowlist: o preload anuncia exatamente AGENT_CHILD_SKILLS (vazia = nenhuma).
  for (const [child, expected] of [['1', 'debug,tdd'], [undefined, [...policy.automaticSkillNames(), '@user'].join(',')]]) {
    const sdk = await import(pathToFileURL(join(root, 'dist/index.js')).href);
    if (child) process.env.AGENT_CHILD = child; else delete process.env.AGENT_CHILD;
    process.env.AGENT_CHILD_SKILLS = 'debug,tdd';
    policy.installSkillPolicy(sdk.formatSkillsForPrompt);
    assert.equal(process.env.PI_AUTOMATIC_SKILLS, expected, `AGENT_CHILD=${child}`);
    policy.restoreSkillPolicyEnvironment(process.env);
    delete process.env.AGENT_CHILD_SKILLS;
    delete process.env.AGENT_CHILD;
  }
  console.log('ok filho com AGENT_CHILD_SKILLS anuncia só a allowlist; fora de filho, a curadoria normal');
  assert.deepEqual(policy.automaticSkillNames(), ['peers', 'megamind', 'computer-use', 'handoff', 'html-plan', 'sources']);
  for (const name of ['arca-ops', 'omni-ops', 'pessoal']) assert.equal(policy.isAutomaticSkill(name), false, `${name}: não é um nome automático do runtime`);
  assert.equal(policy.isAutomaticSkill('debug'), false);
  assert.equal(policy.isAutomaticSkill('review'), false);
  assert.equal(policy.isAutomaticSkill('peers'), true);
  console.log('PASS skill-policy (SDK clássico, zero provider)');
} finally {
  for (const key of ['PI_AUTOMATIC_SKILLS', policy.PREVIOUS_SKILL_POLICY_ENV, 'AGENT_CHILD', 'AGENT_CHILD_SKILLS']) {
    if (Object.hasOwn(savedEnv, key)) process.env[key] = savedEnv[key]; else delete process.env[key];
  }
  rmSync(dir, { recursive: true, force: true });
  rmSync(enrollmentHome, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  if (originalConfig === undefined) delete process.env.ARCA_MEGAMIND_CONFIG; else process.env.ARCA_MEGAMIND_CONFIG = originalConfig;
}
