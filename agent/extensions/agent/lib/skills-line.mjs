import { dirname } from "node:path";
import { isBundledAutomaticSkill } from "../../../core/skill-categories.mjs";

/** @param {ReadonlyArray<{name: string, filePath: string, description?: string}>} skills */
export function skillsLine(skills) {
	const groups = Map.groupBy(skills, skill => dirname(dirname(skill.filePath)));
	return Array.from(groups, ([dir, entries]) =>
		`Skills in ${dir} (each a directory with a SKILL.md): ${entries.map(label).join(", ")}.`
	).join("\n");
}

/** @param {{name: string, description?: string}} skill */
function label({ name, description }) {
	if (!description || !isBundledAutomaticSkill(name)) return name;
	return `${name} (${description.trim().replace(/\.$/, "")})`;
}
