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
- **Megamind:** not ported. The agent reaches it through `mm mcp` (28 tools, registered as an MCP server) plus a small extension that delivers incoming items into a live session, which waits for the product repo's contract. The owner is running the product work in `~/Projects/megamind` from the brief at `/tmp/megamind-lts-brief.md` (local sessions anywhere, labels and routing, Skills over MCP, per-agent access to company systems).
- **Skills:** environment skills move to the hubs. Which of the others ship is decided later with the owner. Dreaming is shelved.
- **Release:** merge into `main`, tag as the LTS version and publish for everybody without asking again. The owner gave full authority; no step needs his approval.
- **Tests:** no more benchmark batches (they cost about $81). A single cheap request to confirm a build loads is fine.

## How a release reaches machines

`agent update` downloads from GitHub releases. Publishing is `gh workflow run agent-dist.yml --ref <branch> -f tag=vX.Y.Z -f publish=true`. The setup registers every extension found in `agent/extensions/brain-live/` and `agent/extensions/agent/`, so the shipped set is whatever those two trees contain. Before publishing, `scripts/test-install-artifact.mjs`, `test-agent-runtime.mjs` and `test-prepare-promote.mjs` must pass.

## What the measurements said

On `claude-fable-5-2` the new and old harness are equal in outcome and within run-to-run noise in cost; on `claude-haiku-5-5` the new one was 71% cheaper on two tasks. Removing the project files, leaving only `bash`, or forcing code mode made no measurable difference. One run of the same task varied from $3.83 to $5.66.

## State (10/12, end of the first session)

- Done: the shipped trees contain only the LTS set. `agent/extensions/agent/`: `prompt.ts` (harness prompt, skill names, code mode on), `meter.ts`, `boundary.ts`, `mm.ts` (registers `mm mcp`), `accounts.ts`, `tui/`, `whimsical.ts`. `agent/extensions/brain-live/`: `cache-keeper.ts` with idle compaction off unless `AGENT_IDLE_COMPACT=1` and tool-clear cut out. The old Megamind extension, the subagent machinery, the role prompts and about 28,000 lines are deleted. Checks and core modules of removed features are deleted.
- Gate: 15 of 26 checks green, including the release pipeline ones (`agent-distribution`, `agent-runtime`, `agent-resources`, the `overlay-*` set, `cache-keeper`, `cache-e2e`, `lts`).
- Not released. Do not publish until the list below is green and the TUI has been seen running.

## Red checks, and what each needs

All eleven still assert the old harness. None has been read closely yet.

| Check | First failure | Likely work |
|---|---|---|
| `agent-setup` | expects `brain-live/subagent/index.ts` in the bundle | update the expected bundle list |
| `agent-extensions` | old Megamind registration | `scripts/lib/extensions.mjs` still copies and registers `extensions/megamind`; remove that path and its test, or reduce both |
| `agent-startup` | expects the `subagent` tool at startup | assert the five LTS tools and no others |
| `agent-installed` | expects the autonomy block in the first request | assert the harness prompt instead; this test uses `scripts/lib/fake-anthropic.mjs`, so it verifies a real install with no model cost and is the best end-to-end proof |
| `agent-headless` | expects `project-prompt` and `subagent` | expect `agent/prompt`, `agent/meter`, `agent/boundary`, `agent/mm` (the library is already changed) |
| `agent-tui` | loads `brain-live/shell-runtime.ts` | the test's extension list; then check whether the TUI itself still expects removed extensions |
| `agent-theme-mode` | waits for the plan widget | the TUI still has plan-widget code paths; remove them or the expectation |
| `agent-editor-chrome` | imports `brain-live/plan.ts` | same as above |
| `agent-skills`, `agent-skill-policy`, `agent-skill-picker` | skill lists and the automatic marker | `handoff` is gone and nothing is auto-loaded by code; update lists, and decide with the owner which skills ship |

Other loose ends: `core/policy.mjs` is referenced only by `test-agent-tui.mjs`; `docs/setup.md` and `README.md` still describe the old harness; a test profile from the first build remains at `~/.agent-lts`; the inbound Megamind extension is not written.
