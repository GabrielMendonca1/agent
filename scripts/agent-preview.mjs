#!/usr/bin/env node
// Roda o Agent instalado com o código do checkout (extensões + preload), sem instalar nada.
// Perfil temporário: links para tudo de ~/.agent (contas, sessões, modelos), menos settings.json,
// que é uma cópia apontando as extensões e skills do artefato para o checkout.
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { buildAgentLaunch } = await import(pathToFileURL(join(repo, "scripts/lib/agent-runtime.mjs")).href);
const real = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".agent");
const spec = buildAgentLaunch({ store: process.env.AGENT_STORE || join(homedir(), ".local/share/agent"), env: process.env, args: process.argv.slice(2) });
if (spec.mode !== "agent") throw new Error(`launcher em modo ${spec.mode}: ${spec.reason}`);

const profile = mkdtempSync(join(tmpdir(), "agent-preview-"));
for (const name of readdirSync(real)) if (name !== "settings.json") symlinkSync(join(real, name), join(profile, name), "junction"); // type only matters on Windows
const settings = readFileSync(join(real, "settings.json"), "utf8").replaceAll(spec.agentRoot, join(repo, "agent"));
writeFileSync(join(profile, "settings.json"), settings);

const preload = `--import=${pathToFileURL(join(repo, "agent/core/runtime.mjs")).href}`;
const env = { ...spec.env, PI_CODING_AGENT_DIR: profile, NODE_OPTIONS: spec.env.NODE_OPTIONS.replace(spec.preload, preload) };
delete env.AGENT_ARTIFACT_ROOT;
const child = spawn(spec.command, spec.args, { stdio: "inherit", env, cwd: process.cwd() });
const clean = () => rmSync(profile, { recursive: true, force: true });
process.on("SIGINT", () => {}); // o terminal já entrega o Ctrl+C ao Agent
// Terminal ou tmux fechado: o Agent sai junto, sem ficar órfão.
for (const sig of ["SIGTERM", "SIGHUP"]) process.on(sig, () => {
  child.kill(sig);
  setTimeout(() => child.kill("SIGKILL"), 5000).unref();
});
child.on("exit", (code, signal) => { clean(); process.exit(signal ? 1 : code ?? 0); });
