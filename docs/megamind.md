# Megamind Agent protocol

Pi opts into v7 on an eligible-routing hub. The Agent stages inbox batches locally before acknowledgment and only runs committed deliveries; resuming the same Pi session replays outstanding receipts. Use typed reply references from the delivery header; legacy hubs keep their existing tool wire and personal panes remain send-only without hidden sessions.

`human_prompt` captures verbatim text and images from Pi `input` events with source `interactive` or `rpc` (never `extension`), per session through `agent_settled`; the model can only select the captured Parts with `include_user_request`.

For cross-room work, the local operator may register additional absolute roots in `MEGAMIND_WORKTREES` (a JSON object keyed by `arca` / `omni`, each containing an array of paths). Agent verifies Git remotes locally and refuses ambiguous bindings; paths are not sent to the hub.

The gate guards against model mistakes and untrusted content, not as a sandbox; it fails closed only for opacity in D2-class operations.

Explicit local intent for a D2 effect authorizes an opaque target; remote delegation requires every target to be verified.
For push path filters, a matching local diff is only a candidate: check the destination tip with a timed `ls-remote` before blocking. Absent or unreachable refs use the default-branch merge base; an unreachable match stays opaque.

**Residual.** This guard is not a sandbox. It does not trace arbitrary programs, unknown shells, dynamic aliases or shell code, indirect workflow actions, or operating-system effects. It cannot guarantee that paths, remote refs, or service configuration stay unchanged between inspection and execution.
