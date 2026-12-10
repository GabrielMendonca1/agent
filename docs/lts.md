# Agent LTS: decisions and state

Working notes for whoever continues this branch (`lts`, worktree `~/Projects/agent-lts`). Decisions are the owner's (Gabriel), taken on 09-10/12/2026.

## Decisions

- **Pillars:** the harness is about the user. Vision (the outcome wanted), Taste (the user's standard, expressed in their own `SYSTEM.md`), Agency (what gets done without them), Judgement (the decisions that stay theirs).
- **Rule:** a component stays only if it carries something only the user can supply, or reports a fact the model cannot get. Anything that decides how to solve the task goes.
- **Kernel:** Pi, with `read`, `write`, `edit`, `bash` called directly and `codemode` beside them. Every other tool is reached inside code mode or is a program. No tool declarations up front.
- **Prompt:** the eight lines in the harness prompt, then the user's own `SYSTEM.md`, then the directory's `AGENTS.md` (injected once), then skill names only.
- **Boundary:** open by default, everywhere (own sessions, unattended runs, children, Megamind-started turns). The sandbox stays behind `AGENT_LTS_SANDBOX=on`.
- **Facts for the model:** one meter line per turn; `bash` default timeout 120 s; optional budget.
- **Gone:** subagent tool and roles, plan, todo, jobs, ask_user, loop guard, compaction and tool-clear (Pi's own limit is the backstop), tool-lexicon, code-mode policy, project-prompt, project-operator, vault, checkpoints, web, skim, per-model profiles, `/handoff` and `/next`.
- **Ported from the old harness:** cache keeper, accounts, TUI. Nothing else.
- **Megamind:** not ported. The agent reaches it through mm (its MCP endpoint inside code mode) plus a small extension that delivers incoming items into a live session. The product side (mm 0.3.0, hubs at 5ab7804, 10/12) added local starts in any folder, project-scoped routing of person items, labels built by mm, one delivery door for every client, Skills over MCP and device-bound SSH grants; contract in `~/Projects/megamind/docs/mm-context-mcp.md`, amendment 10.
- **Skills:** environment skills move to the hubs. Which of the others ship is decided later with the owner. Dreaming is shelved.
- **Release:** merge into `main`, tag as the LTS version and publish for everybody without asking again. The owner gave full authority; no step needs his approval.
- **Tests:** no more benchmark batches (they cost about $81). A single cheap request to confirm a build loads is fine.

## How a release reaches machines

`agent update` downloads from GitHub releases. Publishing is `gh workflow run agent-dist.yml --ref <branch> -f tag=vX.Y.Z -f publish=true`. The setup registers every extension found in `agent/extensions/brain-live/` and `agent/extensions/agent/`, so the shipped set is whatever those two trees contain. Before publishing, `scripts/test-install-artifact.mjs`, `test-agent-runtime.mjs` and `test-prepare-promote.mjs` must pass.

## What the measurements said

On `claude-fable-5-2` the new and old harness are equal in outcome and within run-to-run noise in cost; on `claude-haiku-5-5` the new one was 71% cheaper on two tasks. Removing the project files, leaving only `bash`, or forcing code mode made no measurable difference. One run of the same task varied from $3.83 to $5.66.

## State (10/12)

- Shipped trees: agent/extensions/agent/ (prompt.ts, meter.ts, boundary.ts, mm.ts, accounts.ts, tui/, whimsical.ts) and agent/extensions/brain-live/cache-keeper.ts. The old harness, the old Megamind extension and their checks are deleted.
- Megamind (mm.ts): the session opens itself in mm (hub presence by mm), mm's MCP endpoint is registered with exposure codemode, the session id goes in one prompt line. On mm >= 0.3 everything arrives through one long poll (`/v1/sessions/{id}/deliveries`), already labelled by mm, delivered as one [megamind] message and acknowledged after; notices for the person go to the UI, never the model; mm answers hub controls; the extension publishes a redacted transcript snapshot after each turn. On older mm it falls back to the local inbox long poll plus a 15 s hub read, labelled in lib/mm-items.mjs; remove the fallback once every machine runs mm 0.3. Verified live against mm 0.3.0 (local delivery, ack, snapshot).
- Which of the owner's sessions receives an item addressed to him is decided by the hub (product repo, brief item 2).
- agent checks (scripts/agent-checks.mjs): list, run, gate; the prompt names it when .pi/checks.json exists.
- Owner's choices: no /fast, no herdr, no /models panel, no /sessions; Pi's /model and /resume remain.
- The updater removes the old Megamind entry and its store copy on activation.

## Later

- Pi 1.7.0 (we pin 1.5.2). An external Terminal-Bench 4.1 study (GPT-6.2 Astra, 63 tasks x 5) found Pi with code mode 7.9% cheaper than Pi without it, through cached input; our own small test pointed the same way.
- Codemode "only" instead of "on" if real use shows many short direct turns.
- Skills over MCP from the hubs, the joint skills filter, MCP details.
