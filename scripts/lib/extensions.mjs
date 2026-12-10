/**
 * Migração do Megamind antigo.
 *
 * Até a LTS o updater copiava `extensions/megamind/` do bundle para `<store>/extensions/megamind`
 * e registrava esse caminho em `extensions[]` do `settings.json` do Pi. A LTS não traz essa
 * extensão: o Megamind entra pelo `mm mcp` (agent/extensions/agent/mm.ts). A cada ativação o updater
 * tira do settings as entradas desse caminho exato (positiva, `+`, `-` e `!`) e apaga a cópia
 * gerenciada, para a extensão antiga não carregar mais.
 *
 * Nada além disso é tocado: outras entradas (um `arca-megamind` pessoal, `-megamind` por nome, a
 * cópia de outro store) ficam como estão. Settings ilegível não é reescrito, e nesse caso a cópia
 * também fica, para a entrada não apontar para um caminho inexistente.
 */
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";

export const legacyMegamindPath = (store) => resolve(store, "extensions", "megamind");

/**
 * Arquivos de `extensions/` (relativos à raiz do repo) que viajam no bundle: o artefato do Agent copia
 * essa pasta como integrações padrão (`agent/extensions/standard`). A LTS não tem nenhuma.
 */
export function standardExtensionFiles(repoRoot) {
	const files = [];
	const walk = (relative) => {
		for (const entry of readdirSync(join(repoRoot, relative), { withFileTypes: true })) {
			if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
			const child = `${relative}/${entry.name}`;
			if (entry.isDirectory()) walk(child);
			else if (entry.isFile()) files.push(child);
		}
	};
	if (existsSync(join(repoRoot, "extensions"))) walk("extensions");
	return files.sort();
}

/** `true` se `entry` é o caminho gerenciado, ligado ou desligado. */
const isManagedEntry = (entry, target) => {
	if (typeof entry !== "string") return false;
	// Written by the old codemode wrapper; the LTS harness needs Pi's own code mode.
	if (/^[-!]builtin:codemode$/.test(entry)) return true;
	const path = resolve(entry.replace(/^[-!+]/, "").replace(/[\\/]+$/, ""));
	return path === target || path.startsWith(target + sep);
};

/**
 * Remove o registro e a cópia do Megamind antigo de `<store>`.
 * Devolve `{ settingsUpdated, removed, deletedCopy }`.
 */
export function removeLegacyMegamind({ store, agentDir, log = console.log, warn = console.warn }) {
	const target = legacyMegamindPath(store);
	const settingsFile = resolve(agentDir, "settings.json");
	let removed = [];
	if (existsSync(settingsFile)) {
		let settings;
		try {
			settings = JSON.parse(readFileSync(settingsFile, "utf8"));
		} catch {
			settings = undefined;
		}
		if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
			if (existsSync(target)) warn(`${settingsFile} não é um objeto JSON válido; tire ${target} de "extensions" à mão`);
			return { settingsUpdated: false, removed, deletedCopy: false };
		}
		const current = Array.isArray(settings.extensions) ? settings.extensions : [];
		removed = current.filter((entry) => isManagedEntry(entry, target));
		if (removed.length) {
			settings.extensions = current.filter((entry) => !removed.includes(entry));
			const temporary = `${settingsFile}.tmp-${process.pid}`;
			writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`);
			renameSync(temporary, settingsFile);
			log(`Entradas do harness antigo tiradas do settings do Pi: ${removed.join(", ")}`);
		}
	}
	const deletedCopy = existsSync(target);
	if (deletedCopy) {
		rmSync(target, { recursive: true, force: true });
		const parent = resolve(target, "..");
		try {
			if (readdirSync(parent).length === 0) rmdirSync(parent);
		} catch {
			/* a pasta pai some ou continua; nada depende dela */
		}
		log(`Cópia do Megamind antigo apagada: ${target}`);
	}
	return { settingsUpdated: removed.length > 0, removed, deletedCopy };
}
