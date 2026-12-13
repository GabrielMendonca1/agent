import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { boundaryPrompt } from "./lib/boundary.mjs";
import { harnessPrompt } from "./lib/harness-prompt.mjs";
import { skillsLine } from "./lib/skills-line.mjs";

const HARNESS = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "lib", "harness-prompt.md"), "utf8").trim();

// What the model is told: the harness's eight lines, the user's own SYSTEM.md, and skill names.
// Code mode is switched on beside the four native tools; nothing else is declared.
export default function (pi: ExtensionAPI) {
	if (process.env.AGENT_CHILD === "1") {
		// Pi's normal discovery prefers the project's .pi/SYSTEM.md over the profile.
		const file = join(getAgentDir(), "SYSTEM.md");
		const personal = existsSync(file) ? readFileSync(file, "utf8").replace(/^\uFEFF/, "") : "";
		const harness = boundaryPrompt(HARNESS, process.env.AGENT_LTS_SANDBOX === "on");
		const systemPrompt = personal ? `${harness}\n\n${personal}` : harness;
		pi.on("before_agent_start", () => ({ systemPrompt }));
		return;
	}
	pi.on("session_start", () => {
		const active = pi.getActiveTools();
		const known = pi.getAllTools().some((tool: any) => (tool?.name ?? tool) === "codemode");
		if (known && !active.includes("codemode")) pi.setActiveTools([...active, "codemode"]);
	});
	// A project that declares checks gets one line saying how to run them.
	let checks = "";
	pi.on("session_start", (_event, ctx) => {
		checks = existsSync(join(ctx.cwd, ".pi", "checks.json"))
			? "This project declares its checks in .pi/checks.json; `agent checks gate` runs them and separates new failures from inherited ones."
			: "";
	});
	pi.on("before_agent_start", (event: any) => {
		let systemPrompt = skillsLine(harnessPrompt(event.systemPrompt, HARNESS, event.systemPromptOptions?.customPrompt));
		if (checks && !systemPrompt.includes(checks)) systemPrompt += "\n\n" + checks;
		if (systemPrompt !== event.systemPrompt) return { systemPrompt };
	});
}
