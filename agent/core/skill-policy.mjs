import { loadCompanySkillCategories, loadSkillCategories } from './skill-categories.mjs';
/** Curadoria Agent: catálogo completo para o humano, anúncio automático mínimo. */
export const AUTOMATIC_GLOBAL_SKILLS = Object.freeze(['peers', 'megamind']);

const SYSTEM_SKILLS = Object.freeze(loadSkillCategories().find(c => c.name === 'system')?.skills ?? []);
/** Skills de empresa (ARCA/Omni) entram só para quem tem o enrollment, e aí são automáticas. */
const COMPANY_SKILLS = Object.freeze(loadCompanySkillCategories().flatMap(c => c.skills));
/** Nomes automáticos do runtime. O formatter inclui as skills pessoais pelo metadado do loader. */
export function automaticSkillNames() {
  return [...new Set([...AUTOMATIC_GLOBAL_SKILLS, ...SYSTEM_SKILLS, ...COMPANY_SKILLS])];
}
export function isAutomaticSkill(name) {
  return automaticSkillNames().includes(name);
}

export const PREVIOUS_SKILL_POLICY_ENV = 'AGENT_SKILLS_BEFORE';
/** Skill names a subagent advertises (comma list, may be empty). Set by the runner; bash never inherits it. */
export const CHILD_SKILLS_ENV = 'AGENT_CHILD_SKILLS';
// Shared with the SDK formatter, but never inherited by subprocesses.
const INCLUDE_PERSONAL_SKILLS = Symbol.for('agent.skills.includePersonal');

/** Desfazer só a política instalada pelo Agent, preservando eventual env do usuário. */
export function restoreSkillPolicyEnvironment(env) {
  if (env === process.env) delete globalThis[INCLUDE_PERSONAL_SKILLS];
  // Read-only compatibility for a parent process started before the rename.
  const key = Object.hasOwn(env, PREVIOUS_SKILL_POLICY_ENV) ? PREVIOUS_SKILL_POLICY_ENV : 'AGENT_JUICE_SKILLS_BEFORE';
  if (!Object.hasOwn(env, key)) return;
  const previous = JSON.parse(env[key]);
  if (previous !== null && typeof previous !== 'string') throw new Error('Agent: snapshot de curadoria inválido');
  if (previous === null) delete env.PI_AUTOMATIC_SKILLS;
  else env.PI_AUTOMATIC_SKILLS = previous;
  delete env[PREVIOUS_SKILL_POLICY_ENV];
  delete env.AGENT_JUICE_SKILLS_BEFORE;
}

/**
 * Opt-in do formatter compartilhado do SDK (overlay/agent-skill-curation.patch).
 * O catálogo inteiro segue em /skill:, inclusive no host durável, sem modificar
 * objetos nem SKILL.md. As automáticas de trabalho vêm da pasta system/.
 * A prova de capacidade evita ativar silenciosamente sobre um SDK antigo.
 */
export function installSkillPolicy(formatSkillsForPrompt) {
  const env = process.env;
  env[PREVIOUS_SKILL_POLICY_ENV] ??= JSON.stringify(env.PI_AUTOMATIC_SKILLS ?? null);
  // Probe both halves of the curation contract, even in a child with an exact allowlist.
  env.PI_AUTOMATIC_SKILLS = automaticSkillNames().join(',');
  globalThis[INCLUDE_PERSONAL_SKILLS] = true;
  const probe = { name: 'agent-policy-probe', description: 'compatibility probe', filePath: '/agent-policy-probe/SKILL.md', baseDir: '/agent-policy-probe', disableModelInvocation: false };
  const personalProbe = { ...probe, sourceInfo: { source: 'auto', scope: 'user', origin: 'top-level', path: probe.filePath } };
  try {
    if (typeof formatSkillsForPrompt !== 'function' || formatSkillsForPrompt([probe]) !== '' ||
        !formatSkillsForPrompt([personalProbe]).includes(`<name>${probe.name}</name>`)) {
      throw new Error('Agent: SDK sem curadoria de skills pessoais; prepare/promova a release com agent-skill-curation antes de ativar este artefato');
    }
  } catch (error) {
    restoreSkillPolicyEnvironment(env);
    throw error;
  }
  // Subagent with an allowlist (runner.ts): advertise exactly what the parent resolved.
  if (env.AGENT_CHILD === '1' && env[CHILD_SKILLS_ENV] !== undefined) {
    env.PI_AUTOMATIC_SKILLS = env[CHILD_SKILLS_ENV];
    delete globalThis[INCLUDE_PERSONAL_SKILLS];
  }
}
