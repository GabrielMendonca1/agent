// Why a run ended, read from its event stream (Pi `--mode json` or RPC). One word per cause,
// so the bench and the parent of a child can tell a finished answer from a run that was stopped.
//   done        the model ended its turn with an answer
//   budget      the meter refused tool calls because the USD budget was spent
//   time-limit  the meter refused tool calls because the time limit was over
//   length      the last response hit the output token limit
//   error       the provider failed after Pi's retries
//   aborted     the run was cancelled
//   incomplete  the stream ended without any of the above (process died or was killed)

// The meter's refusals. Their opening words are what the tracker matches.
export const budgetRefusal = (usd) => `Budget reached: the budget of $${usd.toFixed(2)} for this run is spent. Only the user can raise it.`;
export const timeRefusal = (minutes) => `Time limit reached: the limit of ${formatMinutes(minutes)} for this run is over. Only the user can raise it.`;
const LIMITS = [["budget", /^Budget reached: /], ["time-limit", /^Time limit reached: /]];

export function formatMinutes(minutes) {
	return minutes < 1 ? `${Math.round(minutes * 60)} s` : `${Number(minutes.toFixed(1))} min`;
}

const textOf = (message) => (Array.isArray(message?.content) ? message.content : [])
	.filter((block) => block?.type === "text").map((block) => block.text).join("\n");

/** One tracker per run (one prompt). Pi may restart the loop inside a run (retry, compaction); a limit stays. */
export function exitTracker() {
	let last, limit, ended = false;
	return {
		/** Feed every event of the run; only final messages and the end of the loop count. */
		record(event) {
			if (event?.type === "agent_start") ended = false;
			if (event?.type === "agent_end" || event?.type === "agent_settled") ended = true;
			if (event?.type !== "message_end") return;
			const message = event.message;
			if (message?.role === "assistant") last = message;
			if (message?.role === "toolResult" && !limit) {
				const text = textOf(message);
				limit = LIMITS.find(([, pattern]) => new RegExp(pattern).test(text))?.[0];
			}
		},
		/** @returns {"done"|"budget"|"time-limit"|"length"|"error"|"aborted"|"incomplete"} */
		reason() {
			if (limit) return limit;
			if (last?.stopReason === "length") return "length";
			if (last?.stopReason === "error") return "error";
			if (last?.stopReason === "aborted") return "aborted";
			if (ended && last?.stopReason === "stop") return "done";
			return "incomplete";
		},
	};
}
