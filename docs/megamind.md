# Megamind Agent protocol

> Historical protocol. For Agent LTS, see [the current integration](setup.md#o-que-vem-no-agent-lts) and [the mm client](../agent/extensions/agent/mm.ts).

## Enrollment and profile selection

The app writes `~/.config/megamind/active.json` and one file per enrolled company under `~/.config/megamind/accounts/<account>/companies/<slug>.json`. Agent loads only the active account's files, using their `mcp_url`, `events_url`, and absolute `token_file`. With no explicit selection it chooses the first enrolled slug in sorted order. An empty enrollment, `{ "personal": true }`, or `{ "signed_out": true }` leaves Agent personal-only, without contacting a hub.

Set `MEGAMIND_CONFIG` to select an enrolled slug or its config path; `ARCA_MEGAMIND_CONFIG` is a fallback alias. `none` disables hub access for the session. `personal` opens an unpinned pane that can still use enrollments when an account is active. Tools with a `company` parameter accept any enrolled slug.

Only when `active.json` is absent does Agent use legacy desktop configs (`~/.config/arca-projects/config.json`, then `~/.config/omni-megamind/config.json`, or the legacy `OMNI_MEGAMIND_CONFIG` override). Explicit legacy/custom paths also work only without the marker. An unreadable marker does not re-enable legacy access.

## Company ops skills

For a company pane, resource discovery fetches the authenticated `GET <api_prefix>/ops` route (the sibling of the configured MCP URL). Agent builds `<slug>-ops` from the VM IDs and hub manual for the session. It is available without a local skill installation and directs operators to use `vm_exec`, not direct SSH. Personal panes do not load an ops skill. A failed or unavailable `/ops` route does not interrupt startup.

In a company pane, invoking `/skill:<slug>-ops` uses the hub version even if a same-named local file exists. Pi still lists the local file first in its skill catalog on a name collision; remove that obsolete file if you want the catalog to point to the generated file too. Agent never rewrites user-owned skills.

## Effect activity (pending hub support)

Agent records recognized deploy, publish, release, production-data and delete tool calls after a tool result. Records contain the attested requester or local-user attribution, turn origin, session and delivery references when known, tool, classified program/effect and tool error flag. Static classification is best-effort, not proof that an external effect completed. Command arguments, paths, prompt text and tool output are not recorded. It does not run commands or query Git remotes to classify an event, and it never changes whether a tool can run.

Until a writer is available, files stay in `pending-effect-activity-v1` under the Megamind cache (`~/.cache/arca-projects` or `ARCA_MEGAMIND_CACHE`). The queue is bound to the enrollment, endpoint and credential; switching accounts or rotating a credential does not forward old entries into a new binding. Agent retries after recorded effects, on startup and periodically while a company pane is open.

The **provisional opt-in** is an MCP `tools/list` entry named `activity` with `inputSchema.properties.v7.properties.kind.const` set to `agent_effect_v1`. Agent sends the record as `{v7: record}` through the existing gateway. The writer must deduplicate by `event_id` and acknowledge with the same `event_id`; otherwise the record stays queued. Agent does not write to the read-only `activity_list` tool or the broker-only `/broker/activity` route.

## Hub protocol

Pi opts into v7 on an eligible-routing hub. The Agent stages inbox batches locally before acknowledgment and only runs committed deliveries; resuming the same Pi session replays outstanding receipts. Use typed reply references from the delivery header; legacy hubs keep their existing tool wire and personal panes remain send-only without hidden sessions.

`human_prompt` captures verbatim text and images from Pi `input` events with source `interactive` or `rpc` (never `extension`), per session through `agent_settled`; the model can only select the captured Parts with `include_user_request`.

For cross-room work, the local operator may register additional absolute roots in `MEGAMIND_WORKTREES` (a JSON object keyed by company slug, each containing an array of paths). Agent verifies Git remotes locally and refuses ambiguous bindings; paths are not sent to the hub.

**Tool gate: off since v0.6.5.** `blockTool` in `extensions/megamind/trust.ts` returns `undefined`, so Megamind-originated turns never block tools (Gabriel's decision, 2026-12-01). Delivery headers still label origin (`owner`, `member`, `[data]`), and items attested from the owner's own account (another of their sessions or their Claude Duet) carry owner authority (`deliveryTrust`, v0.6.5). The D2 intent and worktree authorization rules do not run.

**Residual.** This guard is not a sandbox. It does not trace arbitrary programs, unknown shells, dynamic aliases or shell code, indirect workflow actions, or operating-system effects. It cannot guarantee that paths, remote refs, or service configuration stay unchanged between inspection and execution.
