# Agent LTS

A second Pi profile built from the ground up. The harness decides what the agent may do; the model decides how to work.

| The model sees | `SYSTEM.md` (ten lines), the user's `APPEND_SYSTEM.md`, the directory's `AGENTS.md`, skill names, one meter line per turn |
|---|---|
| Tools | `read`, `write`, `edit`, `bash`, `codemode`; every other tool is found inside `codemode` |
| The host enforces | a 120 s default timeout and an optional budget; with `AGENT_LTS_SANDBOX=on`, also a sandboxed `bash`, the same path rules on the file tools, and credentials closed until granted |

## Install and run

```bash
node lts/install.mjs            # creates ~/.agent-lts (copies files, links the provider login)
lts/bin/agent-lts               # interactive
lts/bin/agent-lts --budget 5 -p "task"   # unattended, with a spending limit
```

The user's own text goes in `~/.agent-lts/APPEND_SYSTEM.md`.

## Grants

By default the agent runs with the user's credentials and full access. `AGENT_LTS_SANDBOX=on` closes the boundary, and everything below applies only then.

Without a grant, the keychain, `~/.ssh`, cloud and `gh` credentials are unreachable, and writes land only in the project, its worktrees, `$AGENT_WORKTREES`, temp and package caches.

| Where | How |
|---|---|
| At start | `AGENT_GRANT=credentials,write:/abs/path lts/bin/agent-lts` |
| In a session | `/grant credentials`, `/grant write <path>`, `/revoke` |
| Budget | `--budget <usd>`, `AGENT_BUDGET_USD`, `/budget <usd>` |

Only macOS has a sandbox so far.

Verification: `node scripts/test-lts.mjs` (check `lts` in `.pi/checks.json`).
