# Megamind Agent protocol

## Enrollment and profile selection

The app writes `~/.config/megamind/active.json` and one file per enrolled company under `~/.config/megamind/accounts/<account>/companies/<slug>.json`. Agent loads only the active account's files, using their `mcp_url`, `events_url`, and absolute `token_file`. With no explicit selection it chooses the first enrolled slug in sorted order. An empty enrollment, `{ "personal": true }`, or `{ "signed_out": true }` leaves Agent personal-only, without contacting a hub.

Set `MEGAMIND_CONFIG` to select an enrolled slug or its config path; `ARCA_MEGAMIND_CONFIG` is a fallback alias. `none` disables hub access for the session. `personal` opens an unpinned pane that can still use enrollments when an account is active. Tools with a `company` parameter accept any enrolled slug.

Only when `active.json` is absent does Agent use legacy desktop configs (`~/.config/arca-projects/config.json`, then `~/.config/omni-megamind/config.json`, or the legacy `OMNI_MEGAMIND_CONFIG` override). Explicit legacy/custom paths also work only without the marker. An unreadable marker does not re-enable legacy access.

## Hub protocol

Pi opts into v7 on an eligible-routing hub. The Agent stages inbox batches locally before acknowledgment and only runs committed deliveries; resuming the same Pi session replays outstanding receipts. Use typed reply references from the delivery header; legacy hubs keep their existing tool wire and personal panes remain send-only without hidden sessions.

`human_prompt` captures verbatim text and images from Pi `input` events with source `interactive` or `rpc` (never `extension`), per session through `agent_settled`; the model can only select the captured Parts with `include_user_request`.

For cross-room work, the local operator may register additional absolute roots in `MEGAMIND_WORKTREES` (a JSON object keyed by company slug, each containing an array of paths). Agent verifies Git remotes locally and refuses ambiguous bindings; paths are not sent to the hub.

**Tool gate: off since v0.6.5.** `blockTool` in `extensions/megamind/trust.ts` returns `undefined`, so Megamind-originated turns never block tools (Gabriel's decision, 2026-12-01). Delivery headers still label origin (`owner`, `member`, `[data]`), and items attested from the owner's own account (another of their sessions or their Claude Duet) carry owner authority (`deliveryTrust`, v0.6.5). The D2/intent/worktree rules below the early return are kept only so the gate can be re-enabled; they do not run.

**Residual.** This guard is not a sandbox. It does not trace arbitrary programs, unknown shells, dynamic aliases or shell code, indirect workflow actions, or operating-system effects. It cannot guarantee that paths, remote refs, or service configuration stay unchanged between inspection and execution.
