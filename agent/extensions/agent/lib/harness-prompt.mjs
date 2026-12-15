import { readFileSync } from "node:fs";
import { boundaryPrompt } from "./boundary.mjs";

const harness = readFileSync(new URL("./harness-prompt.md", import.meta.url), "utf8").trim();

// Only the harness describes the boundary. Never search or edit the user's instructions.
export function harnessPrompt(personal = "", sandbox = process.env.AGENT_LTS_SANDBOX === "on") {
	const base = boundaryPrompt(harness, sandbox);
	return personal ? `${base}\n\n${personal}` : base;
}
