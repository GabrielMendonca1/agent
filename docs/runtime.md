# Running Agent

[Install and start](../README.md#install) · [Credentials](accounts.md) · [Design](design.md) · [Detailed setup (Português)](setup.md)

Agent is a **local process**, not a hosted inference endpoint. Pi supplies the model adapters, session history and CLI protocols. Agent packages a pinned Pi build with extensions, a small default prompt, account selection and a release manager. You supply the machine and model access. No Megamind installation is required.

## Install a specific release

Use the same tag for the initial script **and** the payload. Downloading a tagged installer alone does not pin what it installs. Example using [v1.0.4](https://github.com/GabrielMendonca1/agent/releases/tag/v1.0.4):

```bash
tag=v1.0.4
curl -fL -o install.sh "https://github.com/GabrielMendonca1/agent/releases/download/$tag/install.sh"
# Review the file and source first.
AGENT_VERSION="$tag" AGENT_INSTALL_DEPS=0 bash install.sh
```

```powershell
$tag = 'v1.0.4'
Invoke-WebRequest "https://github.com/GabrielMendonca1/agent/releases/download/$tag/install.ps1" -OutFile ./install.ps1
# Review the file and source first. Use a fresh shell for this installation.
$env:AGENT_VERSION = $tag
$env:AGENT_INSTALL_DEPS = '0'
powershell.exe -NoProfile -File ./install.ps1
```

Stop on download or installer errors. Do not disable PowerShell execution policy, skip verification or replace the public key to fix an error. Pinning selects a release for this install, not a permanent update policy. The tag alone isn't proof of immutable contents.

- The [Bash](../scripts/install.sh) and [PowerShell](../scripts/install.ps1) scripts bootstrap portable Node from nodejs.org. The remote path checks the signature on `SHA256SUMS`, validates downloaded files and verifies the archive before activation. The script itself is the initial trust decision. For higher assurance compare it and its embedded key to a separately trusted copy.
- Offline/local sources (`AGENT_RELEASE_DIR`, local archive) check hashes against the supplied checksums **without enforcing the remote signature**. Use only a distribution you already verified. Offline installation also needs a compatible Node (≥22.19) or an existing portable one. [Distribution details](setup.md#assinatura-e-cadeia-de-confiança).
- GitHub's **Source code** archives aren't installers. Intel Macs and Windows ARM64 do not have native v1.0.4 assets. A Node build for a platform does not imply an Agent build.

## Verify before giving it work

Run `agent overlay-status`. Look for the expected `Release:`, `Pi:` and `Agent: on`. Then launch `agent` and check `/accounts list` **privately**. This confirms the extension is present, which a version check alone cannot do. No credentials yet is fine. Some help text says `pi` and some notifications are in Portuguese.

| Symptom | Next step |
| --- | --- |
| `agent` not found or wrong executable | Use `"$HOME/.local/bin/agent" overlay-status` or `& "$env:USERPROFILE\.local\bin\agent.cmd" overlay-status`. Add this directory to your user PATH. Inspect conflicting launchers instead of overwriting them. |
| `no profile selected; registrations left alone` or `/accounts` missing | A custom store requires an explicit profile. This can also happen with a symlinked home on macOS. For the default profile, rerun the trusted installer with `bash install.sh --profile "$HOME/.agent"`, then restart. Check `PI_CODING_AGENT_DIR` isn't pointing elsewhere. |
| `No models available` | Complete `/login` with a supported API key, then `/model`. `agent auth check --provider openai` checks readiness for that example provider; it does not prove quota or an inference result. |
| `bash` unavailable in restricted mode | The sandboxed shell requires macOS. On other hosts use an isolated VM for work requiring a shell. |

## Use it as a runtime

**Terminal.** Run `agent` in the directory you mean to share. Put personal preferences in `~/.agent/SYSTEM.md` and project conventions in `AGENTS.md`. A project `.pi/SYSTEM.md` takes priority over the profile prompt. Use `/resume` to pick a conversation, or `agent -c` to continue the latest one for the current directory. Don't use `-c` if multiple jobs share that directory.

**One request.** After [configuring a provider](accounts.md#one-account), from a trusted empty directory:

```bash
agent --no-tools --no-session -p 'Reply with just the word ready.'
```

This still calls the provider. `--no-tools` disables model tool calls; `--no-session` skips conversation persistence. Neither isolates startup code, disables extensions nor prevents all local writes. For a project task with tools, omit `--no-tools`; for a conversation you want to resume, omit `--no-session`.

**From another program.** Spawn the installed launcher with an argument array and an explicit working directory. Pass the actual provider/model ID from `/model` for predictable selection. This Bash example emits a Pi JSON event stream, not one JSON document:

```bash
# Set MODEL to a provider/model available to your account.
agent --model "${MODEL:?select a provider/model first}" --mode json --no-session --no-tools -p 'Reply ready.' </dev/null
```

Close stdin when the caller has no input, keep stderr separate and check the exit status and final assistant event before accepting output. Don't parse terminal formatting. For a persistent connection use `agent --mode rpc` and the [Pi RPC protocol at the shipped base](https://github.com/earendil-works/pi/blob/23b38e60d3506a7fefc2b31db65e680f4d7a8350/packages/coding-agent/docs/rpc.md). Don't import code from a moving store directory. [Local consumer contract](consumer-contract.md).

**Browser and desktop.** Files and shell work without GUI drivers. `agent deps` reports additional software for the [computer-use skill](../agent/skills/system/computer-use/SKILL.md). `agent-browser` needs a browser download. For macOS window control, `cua-driver` also needs explicit Accessibility and Screen Recording permission. `agent deps --install` can install missing tools on macOS; Linux and Windows get manual instructions. Decline the optional install if you don't need it.

### Sharing project work

For work you want to hand off, tell Agent in the same chat. When Megamind offers [workers](../skills/megamind/workers.md), assigned work can continue after you close the chat. Ask in a later session for progress or to continue. Agent checks the results before starting the next step.

For a local swarm, `/swarm fix the parser --models opus-5.6:high,gpt-6.3-astra:high` alternates models across agents. Use names available in `/model`. Append `:off`, `:minimal`, `:low`, `:medium`, `:high`, `:xhigh` or `:max` per reasoning model (default `medium`). Omit the suffix for models without reasoning; they run with `off`. The whole list is checked before work starts. Planning and verification use the session model. `.pi/swarm/<id>/log.jsonl` records the resolved model and effort for each turn.

### Project memory

In a trusted Git checkout, Agent checks the local snapshot **before the model request**. A matching path or two matching terms can surface one short hint. An agent can also look up a topic or file explicitly in Codemode:

```js
return await tools.memory({ query: "compaction threshold" })
```

The default is both. Set `AGENT_MEMORY=auto` for automatic recall only, `AGENT_MEMORY=tool` for explicit lookup only, or `AGENT_MEMORY=0` to disable the extension. Sandboxed runs, isolated children and `--no-context-files` skip project memory. Recall is independent of session compaction.

- The store starts empty. `refs/agent/memory` is a JSON blob shared by linked worktrees, not a file in the checkout. A session reads it at startup. One lesson per path, newest first, at most 64 lessons and 16 KiB. Oldest records fall out on writes.
- Recall checks the current file against its saved SHA-256. Missing, changed, oversized or linked files do not qualify. This validates the file, **not the claim**. Treat hints as untrusted data. Evidence checks time out after 20 ms. No provider or network lookup runs on this path.
- Automatic recall adds at most three distinct hints per session branch, each up to 180 UTF-8 bytes including attribution (roughly 60 tokens; tokenization varies). Prior hints can recur in the cached prefix. Explicit searches return up to three results outside this budget. Only the tool name is advertised through Codemode, not the memory contents.
- **Automatic learning:** trusted projects start empty unless seeded. A qualifying interactive run involving one tracked file can trigger a billable background call. Set `AGENT_MEMORY_LEARN=0` to disable learning without disabling recall. It sends a short correction or simple failed/successful build commands, the path and any existing lesson to GPT-6 Luna on OpenAI Codex or Haiku 5.5 on Anthropic. No cross-provider fallback, transcript or raw tool output. Secret filtering is best effort. The input text is capped at 2,000 bytes and the requested output at 200 tokens. Budgeted runs skip learning.
- **Managed projects:** approved GitHub clones automatically use an existing team snapshot when the single fetch and push destinations of `origin` match the same approved project. Agent recognizes standard HTTPS and SSH URLs, not forks, arbitrary hosts or local paths. The release pins SHA-256 identifiers of lowercase `owner/repo` names. These are identifiers, not secrets. Neither a tracked file nor the presence of a remote ref grants approval. Other projects learn locally by default.
- **Controls:** `AGENT_MEMORY_REMOTE=0` forces local-only memory. `git config --local agent.memoryRemote 0` does the same for a clone and linked worktrees. To explicitly enable sharing in another approved clone, use `git config --local agent.memoryRemote origin`. The process environment takes precedence.
- **Sync:** Agent fetches `refs/agent/memory` in the background into a separate cache (`refs/agent/managed/<id>` for managed clones or `refs/agent/shared/<remote>` for manual sharing). The first request may precede the fetch. With learning enabled, Agent pushes new lessons with a lease; it never copies local-only lessons. Conflicting or failed writes can skip a lesson. No branch, index or working-tree changes.

### Managed updates

Install this version once with `agent update` on older machines. After a successful managed sync, an interactive session on the official default installation checks at most once a day for a newer stable signed release. The update runs outside the project, uses the existing installer and applies to new processes only. Offline sessions, local builds, custom channels, pinned versions and rollbacks do not trigger it. Set `AGENT_AUTO_UPDATE=0` to disable these checks while keeping team memory. There is no service or Megamind dependency.

### Compaction model

Agent routes Pi's conversation summaries to GPT-6 Luna on OpenAI Codex and Claude Haiku 5.5 on Anthropic, with reasoning off. This covers `/compact`, threshold and overflow compaction, the existing Anthropic idle timer, and compaction in `/swarm` workers. It does not add idle requests, change the main model or its reasoning, or alter Pi's prompts, cut points, retries or branch summaries.

`AGENT_COMPACT_EFFORT=low` or `medium` changes summary effort only. `AGENT_COMPACT_EFFORT=native` restores Pi's original selection. Pi keeps the original model and effort for other providers, virtual models, or if the target is missing, excluded by the session's model scope, or has a smaller context window. A failed request does not trigger a second attempt on a premium model.

## Usage and limits

Usage stays in the footer and `/session`, not in tool output. `/budget` shows or sets a spending limit. `--time-limit` sets a limit in minutes per run. Both are enforced at tool calls. Timed swarms tell each worker its deadline at the start of a run. `tools.agent()` still delegates a single task; `/swarm` coordinates separate worktrees. The extension names are `limits` and `subagents`; `-meter` and `-child` remain valid opt-outs.

`/cache details` groups Anthropic refresh attempts, hits and reported cost by first, second and third refresh. A return counts only in the extra time that refresh bought, not while the previous cache entry was still valid. The first same-model request in that interval counts as reuse if at least 90% of its input came from cache. These are observations, not proven savings. The local session ledger retains aggregate token counts and costs, not prompts or individual pause times. Compaction invalidates the old request. Unknown context size skips warming.

## Reading a swarm result

`/swarm` merges workers’ changes into `swarm/<id>`, not your current branch. In checklist mode, a worker’s completion claim triggers an independent check of that branch. Each task needs a **PASS** with evidence at the final commit. **ISSUES** go back to workers; **BLOCKED** means the verifier could not check the task. Missing or invalid answers show up as **GAP** immediately, without an automatic retry. Neither blockers nor gaps count as passes.

Use `/swarm resume <id>` to retry unresolved work. If a worker drops out, its unmerged edits stay in the worktree named in the report. Other workers can take its tasks. The log at `.pi/swarm/<id>/log.jsonl` records the commits, verdicts and evidence. With `--score`, the command measures the shared branch instead of a checklist.

## What can leave the computer

- The model provider receives the request, including relevant instructions, prior messages and tool results. Local execution does **not** mean local inference. Files opened in a conversation can be sent to the provider. Use synthetic data for trials.
- By default commands have your OS permissions and environment. Run untrusted projects in a disposable VM or dedicated account without unrelated credentials. `AGENT_LTS_SANDBOX=on` adds file and credential restrictions and uses the macOS shell sandbox; it is not isolation for arbitrary extensions. A child started through `tools.agent` gets fresh conversation context but shares the working directory.
- On macOS and Linux, `tools.agent` and `/swarm` run on Pi Durable, one process per run (`agent/extensions/agent/lib/worker.mjs`). A run that dies restarts where it was, and its interrupted command is stopped first. Closing the session leaves a `tools.agent` run working; its answer arrives when you reopen that session. Esc stops it. `/swarm resume [id]` continues a swarm. `AGENT_WORKER=pi` goes back to the plain Pi child, which the sandbox, `MM_RESOURCE_GOVERNOR=1` and Windows always use.
- The [account mirror](accounts.md#credential-mirroring) can modify other CLIs' credentials. `PI_ACCOUNTS_MIRROR=0` disables it. `AGENT_CACHE_KEEPER=0` disables idle Anthropic refresh requests that can resend context and incur charges. Normal requests and context compaction can still cost money.
- Extensions and MCP servers can run code or send data. If a configured Megamind client is present, the [integration](../agent/extensions/agent/mm.ts) can register the session, receive messages and share redacted transcript snapshots with that client. Redaction is best effort. Review integrations before handling sensitive work.

## Update, rollback and removal

```sh
agent update                # fetch the current distribution
agent overlay-status        # inspect current and previous builds
agent overlay-rollback      # only if you intend to restore the previous pair
```

Restart open sessions to pick up the change. Rollback restores a recorded Pi + Agent pair, not project files, credentials or external side effects. `agent update --extensions` updates Pi packages, not Agent. `agent overlay-gc --dry-run` previews unused builds.

For a default installation, close sessions, check the launcher belongs to this store and move the Agent launchers in `~/.local/bin` and the store `~/.local/share/agent` aside. On Windows these are under `%USERPROFILE%`, with `agent.cmd` and `agent.ps1`. Remove only PATH edits you added. Keep `~/.agent` private: it contains settings, credentials and sessions. Back it up securely before deleting anything. Removing a launcher does not revoke provider credentials or undo external CLI changes. If you migrated a `pi` wrapper, review [the migration and backups](setup.md#migração-mark--agent) first.
