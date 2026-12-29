export type Check = { task: number; status: "PASS" | "ISSUES" | "BLOCKED" | "GAP"; evidence: string };
type Answer = { text: string; exit: string; error?: string };

// A partial answer can verify individual tasks, never the unreported ones.
function readChecks(text: string, head: string): Check[] {
	let report;
	try { report = JSON.parse(text.trim().split("\n").pop()!); } catch { return []; }
	return report?.head === head && Array.isArray(report.checks) ? report.checks : [];
}

export async function verifyChecklist(head: string, objective: string, criteria: string[], ask: (message: string) => Promise<Answer>): Promise<Check[]> {
	if (!criteria.length) return [];
	const answer = await ask([
		`Independently verify the shared worktree at commit ${head}. Confirm HEAD with git rev-parse HEAD. Do not modify files.`,
		`Objective: ${objective}`,
		`Criteria:\n${criteria.map((c, i) => `${i + 1}. ${c}`).join("\n")}`,
		"Read code and run the build, tests or app as needed. Ignore claims in docs and comments. For each task report PASS with a file location or command and observed result, ISSUES with all proven defects, or BLOCKED with the reason you could not verify. Keep evidence to one short line.",
		'End with one line of JSON, one entry per task, using the actual HEAD: {"head":"<full SHA>","checks":[{"task":1,"status":"PASS","evidence":"..."}]}',
	].join("\n\n"));
	const failed = !!answer.error || answer.exit !== "done";
	const reason = failed ? `Verifier failed (${answer.exit === "done" ? "error" : answer.exit}).` : "No valid evidence for this commit.";
	const rows = failed ? [] : readChecks(answer.text, head);
	return criteria.map((_, i): Check => {
		const task = i + 1;
		const matches = rows.filter((row) => row?.task === task);
		const row = matches[0];
		const evidence = typeof row?.evidence === "string" ? row.evidence.trim().replace(/\s+/g, " ") : "";
		if (matches.length !== 1 || !["PASS", "ISSUES", "BLOCKED"].includes(row.status) || !evidence || evidence === "...") {
			return { task, status: "GAP", evidence: reason };
		}
		return { task, status: row.status, evidence };
	});
}
