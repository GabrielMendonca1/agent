# Megamind Agent protocol

Pi opts into v7 on an eligible-routing hub. The Agent stages inbox batches locally before acknowledgment and only runs committed deliveries; resuming the same Pi session replays outstanding receipts. Use typed reply references from the delivery header; legacy hubs keep their existing tool wire and personal panes remain send-only without hidden sessions.

`human_prompt` captures verbatim text and images from Pi `input` events with source `interactive` or `rpc` (never `extension`), per session through `agent_settled`; the model can only select the captured Parts with `include_user_request`.

For cross-room work, the local operator may register additional absolute roots in `MEGAMIND_WORKTREES` (a JSON object keyed by `arca` / `omni`, each containing an array of paths). Agent verifies Git remotes locally and refuses ambiguous bindings; paths are not sent to the hub.

**Tool gate: off since v0.6.5.** `blockTool` in `extensions/megamind/trust.ts` returns `undefined`, so Megamind-originated turns never block tools (Gabriel's decision, 2026-12-01). Delivery headers still label origin (`owner`, `member`, `[data]`), and items attested from the owner's own account (another of their sessions or their Claude Duet) carry owner authority (`deliveryTrust`, v0.6.5). The D2/intent/worktree rules below the early return are kept only so the gate can be re-enabled; they do not run.

**Residual.** This guard is not a sandbox. It does not trace arbitrary programs, unknown shells, dynamic aliases or shell code, indirect workflow actions, or operating-system effects. It cannot guarantee that paths, remote refs, or service configuration stay unchanged between inspection and execution.
