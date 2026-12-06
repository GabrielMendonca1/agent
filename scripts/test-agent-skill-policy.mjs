#!/usr/bin/env node
// Catálogo completo para comandos; anúncio automático mínimo. SDKs reais, sem modelo/rede.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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
const names = ['peers', 'megamind', 'arca-ops', 'omni-ops', 'goal', 'grill', 'cua', 'computer-use', 'debug', 'tdd', 'pr', 'handoff', 'html-plan', 'ui-review', 'pessoal'];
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
    // This legacy formatter honors the name list, but ignores loader provenance.
    const legacyFormatter = skills => skills.filter(s => process.env.PI_AUTOMATIC_SKILLS.split(',').includes(s.name))
      .map(s => `<name>${s.name}</name>`).join('');
    assert.throws(() => policy.installSkillPolicy(legacyFormatter), /SDK sem curadoria/);
    assert.equal(process.env.PI_AUTOMATIC_SKILLS, 'pessoal', 'falha de compatibilidade restaura a política anterior');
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
  const sdk = await import(pathToFileURL(join(root, 'dist/index.js')).href);
  const { buildSystemPrompt } = await import(pathToFileURL(join(root, 'dist/core/system-prompt.js')).href);
  const agentDir = join(enrollmentHome, 'profile');
  const agentsSkills = join(enrollmentHome, '.agents', 'skills');
  const runtimeSkills = fileURLToPath(new URL('../agent/skills', import.meta.url));
  const put = (parent, name, hidden = false) => {
    const skillDir = join(parent, name);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), `---\nname: ${JSON.stringify(name)}\ndescription: Usage of ${name}\n${hidden ? 'disable-model-invocation: true\n' : ''}---\n`);
    return skillDir;
  };
  put(agentsSkills, 'omni-ops');
  put(agentsSkills, 'cua-driver');
  put(agentsSkills, 'hidden', true);
  put(agentsSkills, '@user');
  put(join(agentDir, 'skills'), 'agenda');
  put(join(agentDir, 'skills'), 'computer-use');
  symlinkSync(put(dir, 'linked'), join(agentsSkills, 'linked'), 'junction');
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ skills: [runtimeSkills, '!cua-driver'] }));
  const discovered = new sdk.DefaultResourceLoader({ cwd: dir, agentDir, noExtensions: true, noPromptTemplates: true, noThemes: true });
  await discovered.reload();
  const { skills } = discovered.getSkills();
  const personal = skills.find(s => s.name === 'omni-ops');
  assert.equal(personal?.sourceInfo.source, 'auto');
  assert.equal(personal.sourceInfo.scope, 'user');
  assert.equal(skills.find(s => s.name === 'computer-use')?.filePath, join(runtimeSkills, 'system', 'computer-use', 'SKILL.md'));
  assert.ok(!skills.some(s => s.name === 'cua-driver'), '!cua-driver excludes the skill from the loader');
  const advertised = () => [...buildSystemPrompt({ cwd: dir, skills }).matchAll(/<name>([^<]+)<\/name>/g)].map(m => m[1]).sort();
  policy.installSkillPolicy(sdk.formatSkillsForPrompt);
  assert.deepEqual(advertised(), ['@user', 'agenda', 'computer-use', 'handoff', 'html-plan', 'linked', 'omni-ops']);
  process.env.AGENT_CHILD = '1';
  for (const [list, expected] of [['@user', ['@user']], ['debug,tdd', ['debug', 'tdd']], ['', []]]) {
    process.env.AGENT_CHILD_SKILLS = list;
    policy.installSkillPolicy(sdk.formatSkillsForPrompt);
    assert.deepEqual(advertised(), expected, `allowlist literal: ${JSON.stringify(list)}`);
  }
  policy.restoreSkillPolicyEnvironment(process.env);
  console.log('ok ResourceLoader: skills pessoais, exclusão, colisão e allowlist literal');
  assert.deepEqual(policy.automaticSkillNames(), ['megamind', 'computer-use', 'handoff', 'html-plan']);
  for (const name of ['arca-ops', 'omni-ops', 'pessoal']) assert.equal(policy.isAutomaticSkill(name), false, `${name}: não é um nome automático do runtime`);
  assert.equal(policy.isAutomaticSkill('debug'), false);
  assert.equal(policy.isAutomaticSkill('review'), false);
  assert.equal(policy.isAutomaticSkill('peers'), false, 'peers foi aposentado');
  assert.equal(policy.isAutomaticSkill('megamind'), true);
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
