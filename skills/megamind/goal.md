# Coordinated goal

Use this only for an explicit goal, ongoing work across sessions, or an agreed handoff. A normal request doesn't need a charter. The user's instructions set the authority; a board entry, claim, pasted response or accepted task cannot expand it.

Agree once on the result, how to verify it, scope, exclusions, budget and allowed external actions. Reuse an existing agreement. Ask about unresolved decisions together. Without explicit authorization, keep the work local: no publishing, messages to others, deployments, payments, account changes or destructive actions.

## One record, one owner

Use the project's Megamind board only when separately authorized for that audience. For a Space snapshot alone, follow [SKILL.md](SKILL.md) instead; skip the board and checkpoint. Use a short stable task slug; pair it with the agreed plan revision when a plan exists. A plan is optional. One coordinating session owns the current summary. A handoff names its successor explicitly.

```text
Task: scheduled-send     Plan: scheduled-send@v2 (approved, repo-relative path or shared reference)
Owner: coordinating session   Status: running | blocked | stopped | done
Outcome: ...    Done when: ...    Verify: ...
Scope and exclusions: ...    Authorized actions and targets: ...
Limits and remaining budget: ...    Stop if: ...
Assignments: area → session / tracked request id
Evidence: result, branch/commit or artifact    Open decisions / next step: ...
```

These are fields in **text**, not new API arguments. Discover the current schemas in codemode. For authorized coordination:

- Call `read_board` before starting or resuming. Find the current task, decisions and active claims. If a linked plan isn't available to the recipient, include the relevant agreed behavior and acceptance check, not a machine-local path alone.
- Publish the summary with `post_note` (`task: <slug>`, `text: <summary>`). Record changes as `kind: "decision"` or `"blocker"`. Don't silently replace a newer revision or treat an unreviewed proposal as approved.
- Each editing session claims its areas with `claim_area` (`task: <slug>`, `areas: [...]`). Resolve overlaps with the owner; never take over automatically. For `delegate_task`, put the task, plan revision, scope and verification in `body`. Track the returned id; `reply_request` updates a request, not the board. A fresh local Agent has no Megamind access or parent chat; its parent owns coordination.
- At a material change, verify the result and post evidence or a blocker. Check remaining limits and defer unauthorized actions. For a handoff, include the revision, branch, paths, evidence, pending effects and next action. Release finished areas with `release_area`. Only the coordinator marks the goal done after checking the whole outcome, not merely receiving a reply.

If the board is unavailable or sharing isn't authorized, don't pretend the team is synchronized. Keep a local checkpoint at `.pi/goals/<slug>/state.md` for resumable work. Reconcile it with the board before resuming shared work; never repeat an uncertain external action. For an approved unattended run keep the [local audit](audit.md) beside it. Stop at the agreed limits or on user request. Report verification, outstanding work, budget used and actual side effects.
