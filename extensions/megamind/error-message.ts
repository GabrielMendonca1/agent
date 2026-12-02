const CORE_ERROR_MESSAGES = new Map([
  ["not_found", "not_found: Not found."],
  ["conflict", "conflict: The request conflicts with the current record."],
  ["forbidden", "forbidden: This session is not allowed to perform that action."],
  ["rate_limited", "rate_limited: Too many requests. Wait before retrying."],
  ["unauthenticated", "unauthenticated: Check this session's Megamind enrollment."],
  ["invalid_request", "invalid_request: Check the tool arguments."],
]);
const GENERIC_CORE_ERROR = "Megamind request failed.";

// Hub prose stays out of the model; a fixed reason in detail maps to local text.
const INVALID_REASONS = new Map([
  ["self_address", "invalid_request: A message cannot go to your own handle. Address one of your sessions by id (see megamind_who) or open a request."],
  ["session_required", "invalid_request: This call needs a Megamind session; wait for the Mainframe registration."],
]);

export function coreErrorMessage(code: string | undefined, detail?: unknown): string {
  if (!code) return GENERIC_CORE_ERROR;
  const reason = code === "invalid_request" && detail && typeof detail === "object" ? (detail as { reason?: unknown }).reason : undefined;
  if (typeof reason === "string" && INVALID_REASONS.has(reason)) return INVALID_REASONS.get(reason)!;
  if (code.startsWith("upstream_")) return "Megamind could not complete the request because an upstream service failed.";
  return CORE_ERROR_MESSAGES.get(code) ?? GENERIC_CORE_ERROR;
}

