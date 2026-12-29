export function addUsage(total, usage) {
	if (!usage) return total;
	const read = usage.cacheRead ?? 0;
	total.input += (usage.input ?? 0) + read + (usage.cacheWrite ?? 0);
	total.cached += read;
	total.output += usage.output ?? 0;
	total.cost += usage.cost?.total ?? 0;
	return total;
}
