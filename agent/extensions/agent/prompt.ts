import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { harnessPrompt } from "./lib/harness-prompt.mjs";
import { skillsLine } from "./lib/skills-line.mjs";

const HARNESS = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "lib", "harness-prompt.md"), "utf8").trim();

// What the model is told: the harness's eight lines, the user's own SYSTEM.md, and skill names.
// Code mode is switched on beside the four native tools; nothing else is declared.
export default function (pi: ExtensionAPI) {
	pi.on("session_start", () => {
		const active = pi.getActiveTools();
		const known = pi.getAllTools().some((tool: any) => (tool?.name ?? tool) === "codemode");
		if (known && !active.includes("codemode")) pi.setActiveTools([...active, "codemode"]);
	});
	pi.on("before_agent_start", (event: any) => {
		const systemPrompt = skillsLine(harnessPrompt(event.systemPrompt, HARNESS, event.systemPromptOptions?.customPrompt));
		if (systemPrompt !== event.systemPrompt) return { systemPrompt };
	});
}
