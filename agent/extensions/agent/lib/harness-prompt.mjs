// The harness prompt takes the place of Pi's default text. A SYSTEM.md the user wrote is their own
// instruction and follows it untouched.
const PI_DEFAULT = "You are a coding assistant running inside pi";
const PI_DEFAULT_END = "</docs>";

export function harnessPrompt(systemPrompt, harness, customPrompt) {
	if (systemPrompt.startsWith(harness)) return systemPrompt;
	if (customPrompt && systemPrompt.startsWith(customPrompt)) return harness + "\n\n" + systemPrompt;
	const end = systemPrompt.indexOf(PI_DEFAULT_END);
	if (systemPrompt.startsWith(PI_DEFAULT) && end > 0) return harness + systemPrompt.slice(end + PI_DEFAULT_END.length);
	return harness + "\n\n" + systemPrompt;
}
