# A smaller harness as models improve

The goal is to give a capable model a computer and enough context to use it on someone's behalf. The runtime should still work when today's best planning technique is obsolete. Here **LTS is a design direction**, not a promised patch window, provider compatibility guarantee or support SLA.

## The boundary

| Question | Who answers it? | What Agent provides |
| --- | --- | --- |
| What outcome matters? | The user | The task and conversations that can be resumed. |
| What counts as good work? | The user and project | Personal `SYSTEM.md` and local `AGENTS.md`, not a universal definition of taste. |
| What is allowed? | The person or organization responsible | Tool access, the selected credentials, OS permissions and explicit limits. A sentence in a prompt cannot enforce these. |
| What should happen next? | The model, within those limits | Current files, command results, available tools, elapsed time and cost. No mandatory planner or role sequence. |
| Which decisions remain mine? | The user | The ability to stop, review, withhold access and decide whether work can cross an account boundary. |

Consider “fix the missing row, don't touch production.” The model can choose between tracing the parser and reproducing a failing export. The harness doesn't need a CSV workflow. But a model cannot infer which billing account is authorized, whether an earlier deployment actually committed, or the user's tolerance for risk. The host must supply those facts or stop. If production access is unacceptable, remove the credentials before starting.

## One computer, five direct tools

“One computer” describes the environment, not the number of function schemas. `read`, `edit` and `write` give the model direct file operations; `bash` gives it programs already installed. `codemode` lets it discover and compose more tools without putting each integration in every request. For example, it can fetch records, filter them and return only the mismatches. A browser or desktop driver is an optional program, not a requirement for a terminal task.

Pi owns the model loop and session format. Agent substitutes a [short base prompt](../agent/extensions/agent/lib/harness-prompt.md), advertises skills by reference and enforces [limits](../agent/extensions/agent/limits.ts) without adding usage statistics to tool results. A [subagent](../agent/extensions/agent/subagents.ts) is an explicit request for another perspective with fresh context. It is not an isolated machine. Most work needs neither a subagent nor an MCP server.

## How to retire a feature

This is a proposed review rule for future releases, not an automatic optimizer:

1. **Name the missing capability.** Is it a user choice, a fact the model cannot observe, an enforceable permission, or a workaround for the current model? Give a workaround a deletion condition when adding it.
2. **Try the smallest alternative.** If Pi supplies the behavior, drop the patch. If an existing CLI can do it reliably, document the CLI. If it is specialized knowledge, make it a discoverable skill. Add a direct tool only when discovery or precision measurably fails.
3. **Test subtraction on real work.** Compare the same model, input, initial files, permissions and budget with and without the feature. Include a code change, a browser task, a resumed session and an interrupted side effect. Repeat on a smaller and a stronger model. Record verified completion, user corrections, time, input tokens and cost, including retries. A fake provider can verify the request shape, not solution quality.
4. **Keep hard constraints independent of intelligence.** Reject regressions in account isolation, permission enforcement, recoverability or side-effect safety even if the average score rises. If results are within run-to-run variation and the constraints hold, prefer the smaller design. Document migration and rollback before changing the public interface.

For instance, a native model may eventually navigate a desktop better than an app-specific driver. Compare observed task completion before retiring that driver. Keep permission checks and the ability to stop either way. Likewise, a provider-native capacity manager may replace a local scheduler; it cannot decide whether a customer's transcript may move to another tenant.

[Research and tradeoffs](research/2026-12-14-public-runtime.md) · [Original LTS notes (Português)](lts.md) · [Patch inventory](../overlay/manifest.json)
