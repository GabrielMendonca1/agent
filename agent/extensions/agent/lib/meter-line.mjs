// One status line per turn: facts only, no advice.
const short = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(Math.round(n)));

export function meterLine({ turn, context, input, cached, output, cost, minutes, budget, timeLimit }) {
	const parts = [
		`turn ${turn}`,
		`context ${context == null ? "?" : short(context)} tokens`,
		`total in ${short(input)} (cached ${short(cached)}) out ${short(output)}`,
		`$${cost.toFixed(2)}`,
		`${Math.round(minutes)} min elapsed`,
	];
	if (budget != null) parts.push(`budget $${Math.max(0, budget - cost).toFixed(2)} left`);
	if (timeLimit != null) parts.push(`time limit ${Math.max(0, Math.round(timeLimit - minutes))} min left`);
	return `[harness] ${parts.join(" | ")}`;
}

export function addUsage(total, usage) {
	if (!usage) return total;
	const read = usage.cacheRead ?? 0;
	total.input += (usage.input ?? 0) + read + (usage.cacheWrite ?? 0);
	total.cached += read;
	total.output += usage.output ?? 0;
	total.cost += usage.cost?.total ?? 0;
	return total;
}
