const CORE_ERROR_MESSAGES = new Map([
  ["not_found", "not_found: Not found."],
  ["conflict", "conflict: The request conflicts with the current record."],
  ["forbidden", "forbidden: This session is not allowed to perform that action."],
  ["rate_limited", "rate_limited: Too many requests. Wait before retrying."],
  ["unauthenticated", "unauthenticated: Check this session's Megamind enrollment."],
  ["invalid_request", "invalid_request: Check the tool arguments."],
]);
const GENERIC_CORE_ERROR = "Megamind request failed.";

export function coreErrorMessage(code: string | undefined): string {
  if (!code) return GENERIC_CORE_ERROR;
  if (code.startsWith("upstream_")) return "Megamind could not complete the request because an upstream service failed.";
  return CORE_ERROR_MESSAGES.get(code) ?? GENERIC_CORE_ERROR;
}

