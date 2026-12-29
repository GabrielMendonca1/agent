import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir, stripFrontmatter, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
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

	// Pi expands only a `/skill:name` that opens the message. Expand every known skill mentioned
	// anywhere ("fix it, then run /skill:impeccable"), in the same block format Pi uses.
	pi.on("input", event => {
		if (!event.text.includes("/skill:") || (event.text.startsWith("/") && !event.text.startsWith("/skill:"))) return { action: "continue" };
		const skills = new Map(pi.getCommands().filter(c => c.source === "skill").map(c => [c.name.slice(6), c.sourceInfo.path]));
		const found: string[] = [];
		const rest = event.text.replace(/(^|\s)\/skill:([\w-]+)(?=\s|$|[,.;:!?)])/g, (all, space, name, offset) => {
			if (!skills.has(name)) return all;
			if (!found.includes(name)) found.push(name);
			return offset === 0 ? "" : `${space}${name}`; // keep the sentence readable: "then run impeccable"
		}).replace(/[ \t]{2,}/g, " ").trim();
		if (!found.length) return { action: "continue" };
		const blocks = found.map(name => {
			const path = skills.get(name)!;
			const body = stripFrontmatter(readFileSync(path, "utf8")).trim();
			return `<skill name="${name}" location="${path}">\nReferences are relative to ${dirname(path)}.\n\n${body}\n</skill>`;
		});
		return { action: "transform", text: [...blocks, rest].filter(Boolean).join("\n\n"), images: event.images };
	});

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
