import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { skillsLine } from "../lib/skills-line.mjs";

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", (event: any) => {
		const systemPrompt = skillsLine(event.systemPrompt);
		if (systemPrompt !== event.systemPrompt) return { systemPrompt };
	});
}
