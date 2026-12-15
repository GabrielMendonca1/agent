import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isAutomaticSkill } from "../../core/skill-categories.mjs";
import { harnessPrompt } from "./lib/harness-prompt.mjs";
import { skillsLine } from "./lib/skills-line.mjs";

export default function (pi: ExtensionAPI) {
	if (process.env.AGENT_CHILD === "1") {
		// A fresh Agent gets the profile, never Pi's project-specific override or extra sections.
		const file = join(getAgentDir(), "SYSTEM.md");
		const systemPrompt = harnessPrompt(existsSync(file) ? readFileSync(file, "utf8").replace(/^\uFEFF/, "") : "");
		pi.on("before_agent_start", () => ({ systemPrompt }));
		return;
	}

	let checks = false;
	pi.on("session_start", (_event, ctx) => {
		checks = existsSync(join(ctx.cwd, ".pi", "checks.json"));
		const active = pi.getActiveTools();
		if (!active.includes("codemode") && pi.getAllTools().some(tool => tool.name === "codemode")) {
			pi.setActiveTools([...active, "codemode"]);
		}
	});
	pi.on("before_agent_start", ({ systemPromptOptions: options }) => {
		options.customPrompt = harnessPrompt(options.customPrompt);
		// Curate only this prompt. Pi keeps the full catalog for manual /skill: commands.
		if (options.selectedTools.some(name => name === "read" || name === "bash")) {
			const visible = options.skills.filter(({ name, sourceInfo, disableModelInvocation }) =>
				isAutomaticSkill(name) || (!disableModelInvocation && sourceInfo?.source === "auto" && sourceInfo.scope === "user"),
			);
			options.sections.skill_paths = skillsLine(visible);
		}
		options.skills = [];
		if (checks && options.selectedTools.includes("bash")) options.sections.checks = "Run `agent checks gate` for .pi/checks.json. It compares failures with the base commit.";
	});
}
