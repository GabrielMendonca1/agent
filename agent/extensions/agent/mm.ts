import { execFileSync } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Megamind is reached through its own client: `mm mcp` serves every Megamind tool, and Pi keeps
// MCP tools inside code mode, so nothing is declared up front. No client installed, no server.
export default function (pi: ExtensionAPI) {
	try {
		execFileSync("mm", ["version"], { stdio: "ignore", timeout: 5000 });
	} catch {
		return;
	}
	(pi as any).registerMcpServer("megamind", {
		command: "mm",
		args: ["mcp", "--harness", "pi"],
		description: "Megamind: messages, tasks and sessions shared with people and their agents across your companies.",
	});
}
