import { dirname } from "node:path";

// Pi lists every skill with its description on every request. Here the model gets
// the names and where they live; it reads a SKILL.md when it decides one fits.
const BLOCK = /<skills>[\s\S]*?<\/skills>/;

export function skillsLine(systemPrompt) {
	const block = systemPrompt.match(BLOCK);
	if (!block) return systemPrompt;
	const byDir = new Map();
	for (const [, name, location] of block[0].matchAll(/<name>([^<]+)<\/name>[\s\S]*?<location>([^<]+)<\/location>/g)) {
		const dir = dirname(dirname(location.trim()));
		byDir.set(dir, [...(byDir.get(dir) ?? []), name.trim()]);
	}
	const lines = [...byDir].map(([dir, names]) => `Skills in ${dir} (each a directory with a SKILL.md): ${names.join(", ")}.`);
	return systemPrompt.replace(BLOCK, lines.join("\n"));
}
