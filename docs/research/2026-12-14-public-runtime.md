# Public runtime review · 14 December 2026

**Decision: keep GitHub Releases as the download channel. Hold broad promotion until credential behavior, provider compliance and redistribution notices are resolved.** The repository is already public and MIT-licensed. The hard part of launch is no longer compiling Pi on someone else's machine. It's ensuring they know which code is running, which identity pays and what the computer can expose.

Scope: [v1.0.4](https://github.com/GabrielMendonca1/agent/releases/tag/v1.0.4), [source `d207ec9`](https://github.com/GabrielMendonca1/agent/tree/d207ec9b1a2fe45fef70841771a43a129efa5753), Pi 1.9.0, public GitHub metadata and the primary sources below. Findings are a snapshot, not a certification. Recommendations are **not** shipped features.

## What a stranger can download

| Evidence | Result | Limits of the evidence |
| --- | --- | --- |
| Release inventory | Two installer scripts, a bootstrap module, `latest.json`, `SHA256SUMS`, its Ed25519 signature and four archives of about 28.7 MB each. | Additional Node download on a clean host. Source archives aren't runtime packages. |
| [Release CI run](https://github.com/GabrielMendonca1/agent/actions/runs/49157271906) | Built macOS arm64, Linux x64, Linux arm64 and Windows x64. Linux x64 and Windows x64 local-distribution smoke jobs passed. | These two jobs use staged assets and Node already available. They don't establish a working public download, registered extensions or real login on every platform. |
| Anonymous HTTPS install on macOS arm64 | Compared `install.sh` to the checkout. Empty physical HOME, system-only PATH, no Node or GitHub token supplied, optional dependencies and warm start disabled. `latest` installed v1.0.4 in **19.98 s**; `du -sh` on the store reported **374M** including portable Node. | One machine and network, timer around the installer only. Not a time-to-first-answer benchmark. |
| Installed launcher against a scripted loopback provider | `--version` printed **1.9.0**; `overlay-status` identified **v1.0.4**. Observed the Agent prompt and five direct tools. `--no-tools --no-session -p` returned the scripted text; JSON mode emitted parseable events. | No live provider, subscription, payment, desktop permissions or model-quality test. |
| Two synthetic API credentials | Installed accounts core saved two labels and switched the slot. Separate launcher probes sent key A by default, B with a process pin and **no request** for an absent label (exit 1). | This tests selection, not quota detection or an OAuth grant. |

**Reproduced an activation gap.** With a temporary macOS HOME spelled `/var/…` instead of its physical `/private/var/…`, the pinned installer reported `no profile selected; registrations left alone`. Status still said `Agent: on`; the actual request carried Pi's stock prompt. A separate physical-home install registered the extensions. Reinstalling the aliased home with an explicit `--profile "$HOME/.agent"` restored the Agent prompt and five tools. The [store comparison](../../scripts/agent-update.mjs) is a likely cause, not a proven fix. Preserve intentional isolation for custom stores; test aliases and real paths independently.

**Acceptance test for the next release:** install from the public HTTPS path in a new OS user on each target, with no system Node, provider secrets, pre-existing Pi profile or GitHub CLI required. Verify the release tag, profile registration, actual prompt, direct tools, missing-account failure, update from the prior tag and rollback. Separately have a consenting maintainer make one small paid API request. Record time to installer completion and to first successful answer separately. CI success alone isn't this test.

## Distribution choices

| Approach | What it buys | Recommendation |
| --- | --- | --- |
| Signed release + shell/PowerShell bootstrap | No build toolchain. One path for activation, updates and rollback. [Pi](https://github.com/earendil-works/pi/blob/1a6ac0bd5f435e21e35f1f9314ac24765664820d/packages/coding-agent/README.md) also offers an installer that can supply Node. | Lead with this. Keep an inspectable file path, pinned example and clear uninstall steps. Don't claim the initial download authenticates itself. |
| Homebrew / Windows package manager | Discovery and a familiar upgrade/remove flow. [Codex](https://github.com/openai/codex#installing-and-running-codex-cli) and [OpenCode](https://opencode.ai/docs/) illustrate multiple channels. | Add one only after repeated install friction. Decide who owns updates; don't let two updaters silently replace each other. Verify versions, hashes and uninstall behavior against the same release. |
| npm package or source checkout | Useful for Pi extension authors and source contributors. | Not the consumer entry point. This repo has no root npm package; installing stock Pi omits Agent. Don't advertise `npx agent`. |
| One executable or GUI | Could improve onboarding for non-terminal users. | Defer until measured demand. A new packaging pipeline still has to deliver the same platform dependencies, permissions, release verification and recovery. |

## What “keep working when quota runs out” should mean

The [account commands](../../agent/extensions/agent/lib/accounts-core.ts) manage named credentials. The [Pi patch](../../overlay/pi-account-env.patch) selects one per process and journals OAuth refresh-token changes. Neither is an ordered quota scheduler. Historic subagent plans are not the current runtime. The [limits extension](../../agent/extensions/agent/limits.ts) sees usage after requests; it cannot know a subscription's live balance or the spending of other clients.

**Provider constraints change the product.** [OpenAI consumer terms](https://openai.com/policies/terms-of-use/) prohibit circumventing rate limits; its [business agreement](https://openai.com/policies/services-agreement/) also addresses configuring services to avoid usage limits. [Anthropic's authentication guidance](https://code.claude.com/docs/en/legal-and-compliance) restricts third-party Claude.ai login and directs developers to API keys or supported clouds. Local possession of credentials is not approval to combine quotas. Review the applicable agreement for each integration. Market **resumable work with explicit accounts**, not unlimited inference.

### Proposed continuity policy, outside the model prompt

Start with the manual [recovery path](../accounts.md#if-work-stops). Later, if an organization has expressly authorized multiple capacity allocations for the **same data and billing boundary**, prefer a provider's native allocation mechanism. Otherwise keep a single pinned credential. Do not infer authorization from a successful login.

For a concrete example, suppose a team approves $15 from project A and then $10 from project B for the same workload under an agreement allowing both. The team wants ordered spending, not round-robin load balancing. Use a **local allocation** lower than the provider limits, reserve a maximum request cost before dispatch, reconcile actuals afterwards and stop before crossing the allocation. Use A while a request fits. Offer B only if separately authorized for the data, provider, model and spend, and the user approved the transition. A provider restriction stops this path. Two API keys on the same organization may have exactly the same provider limit. If price, balance, permission or outstanding charges are unknown, pause rather than guess. This would require new runtime work; `/budget` does not implement it.

| Event | Proposed host behavior | Why |
| --- | --- | --- |
| Transient throttle with retry guidance | Wait at least the provider interval; bound retries on the **same** account. | [OpenAI](https://developers.openai.com/api/docs/guides/error-codes) distinguishes rate and credit errors. [Anthropic](https://platform.claude.com/docs/en/api/rate-limits) documents multiple 429 causes. |
| Provider cap, ambiguous 429, invalid login or access denied | Pause and expose the reason or reset time if known. No automatic account substitution. | An HTTP status alone is not an authorization decision. |
| Local allocation spent before dispatch | Save progress; display the next approved allocation and data scope, or wait. A process pin always wins. | The user controls cost and disclosure. Never rewrite the profile default behind other sessions. |
| Stream breaks after a tool may have run | Record uncertainty, inspect the external outcome and ask when it cannot be established. | Replaying the whole turn can duplicate a payment or deployment. |

A future coordinator needs shared reservations across workers, including children and idle refreshes, plus a crash-recoverable record of completed effects. Log account **aliases**, reason, cost estimate and decision, never tokens or raw prompts. Test two workers racing for the last allocation, a crashed worker, a missing pin, rejected cross-tenant history, all allocations exhausted and a lost response after a write. Success means no silent identity change, no duplicate effects and a clear resume point. Keep this layer optional and separate from the five tools.

## Why remove rather than add orchestration?

[Building effective agents](https://www.anthropic.com/research/building-effective-agents) recommends starting with simple, composable patterns. [Context engineering](https://www.anthropic.com/research/effective-context-engineering-for-ai-agents) explains just-in-time retrieval. [Code execution with MCP](https://www.anthropic.com/research/code-execution-with-mcp) demonstrates discovering tools and filtering intermediate results in code. Those support the **hypothesis** behind skill references and `codemode`, not a performance claim for Agent. The [earlier local notes](https://github.com/GabrielMendonca1/agent/blob/v1.0.4/docs/lts.md) report substantial same-task variation and no clear win from forcing a single tool. Use the [removal review](../design.md#how-to-retire-a-feature) instead of publishing a savings percentage.

## GitHub launch checklist

Before recommending the binary broadly:

- [ ] Review or remove the [Claude Code identity patch](../../overlay/pi-black.patch), subscription login exposure and [suppressed extra-usage warning](../../scripts/lib/agent-resources.mjs). Obtain explicit permission where required. A README caveat is not a runtime fix.
- [ ] Make external credential writes opt-in; get explicit consent before paid idle traffic. Test a clean profile alongside already-signed-in CLIs. Review Megamind transcript behavior, third-party skills and the open-by-default execution boundary with a new user.
- [ ] Resolve the alias issue above and run the four-platform acceptance check. Include one English first-run path: the installer still says “private artifact”, help says `pi`, and some failures are in Portuguese.
- [ ] Verify the **distributed** license inventory, not just the source tree. On the inspected installation the bundle roots didn't include Agent's `LICENSE` and `NOTICE`; the installed Pi package root didn't show its [upstream MIT notice](https://github.com/earendil-works/pi/blob/1a6ac0bd5f435e21e35f1f9314ac24765664820d/LICENSE). Audit dependencies and [adapted skills](../../agent/skills/CREDITS.md) for required copyright and permission text. A link to a repository isn't a substitute for distributing required notices.
- [ ] Review published history, tracked plans and release contents for sensitive information. Enable GitHub secret scanning, push protection and [private vulnerability reporting](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately); these reported disabled at review time. Confirm the private route with a non-maintainer account.
- [ ] Protect release refs and signing approval. Keep untrusted PRs away from persistent runners and secrets. Document key recovery and a second trusted verification channel. v1.0.4 was mutable. Before enabling [immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases), stage all assets on a draft, validate, then publish once; don't rely on later uploads to a published tag.

After those decisions, proposed **About** text: “A terminal agent runtime built on Pi. Bring your model, choose your account and give it a computer.” Topics: `ai-agent`, `coding-agent`, `terminal`, `cli`, `pi`, `developer-tools`. Link Releases, pin a getting-started issue, and show a short recording of an actual task in a synthetic project. Release notes should identify Agent and Pi versions, architectures, behavior or credential changes, verification, known issues and rollback. Never include an account listing in a demo.
