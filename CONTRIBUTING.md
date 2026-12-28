# Contributing to Agent

Bug reports, clearer setup instructions and patches that remove unnecessary work are welcome. English or Portuguese is fine. For security concerns, use [the private reporting guidance](SECURITY.md), not a public reproduction.

## Where to start

- **First install:** try the [release instructions](README.md#install) from a clean OS account. Report the Agent tag from `agent overlay-status`, Pi version, OS/architecture, shell and the first failing step. Redact local paths and identities.
- **Harness changes:** read [the design](docs/design.md) and [actual prompt](agent/extensions/agent/lib/harness-prompt.md). Explain the missing user choice or observable fact. Could a program, skill or upstream Pi feature do it instead?
- **Runtime changes:** start in [extensions](agent/extensions/agent), [core](agent/core) or [distribution scripts](scripts). Pi changes are [ordered patches](overlay/manifest.json), not edits to an installed store. [Porting guide (Português)](overlay/README.md).

## Verify a checkout

Use Git, npm and Node 24 (minimum 22.19). There is no root `npm install`. From a trusted checkout:

```sh
node scripts/agent-checks.mjs list
node scripts/agent-checks.mjs gate
```

`gate` compares failing checks against the base. Use `--base <commit>` to specify it. Check for skipped checks: some require an installed Pi build. `node scripts/agent-checks.mjs run` requires all checks to pass and is the release standard. See [isolated candidate setup](docs/setup.md#produzir-e-verificar-sem-instalar-no-host). The installed `agent checks` may use a different runner version.

- Documentation-only changes: check links and examples and say what you actually verified. Don't publish, tag or sign a release to test instructions.
- [`.github/workflows/checks.yml`](.github/workflows/checks.yml) runs the same checks on every pull request, over the Pi that commit builds.
- A mistake the syntax tree can show belongs in [`scripts/static/rules.mjs`](scripts/static/rules.mjs) as a general rule with bad and good samples, both run every time. An intended exception carries `// static-ok: <rule> <reason>`. The same check types `agent/` against the Pi it ships with.
- Before trusting a new check, put the defect back and watch it fail for that reason. Checks may not depend on the machine: give every child its own `HOME`, `USERPROFILE` and profile.
- Keep the permanent checks in [`.pi/checks.json`](.pi/checks.json) and `scripts/test-*.mjs`. Do not leave standalone unit or end-to-end tests in the repository. Use disposable profiles, synthetic data and loopback providers. Don't sign in, migrate a real profile or change someone's installed runtime to run checks.
- Keep changes focused. Include relevant results, limitations and rollback considerations in the PR. Identify upstream licenses and attribution for third-party material. Never include auth files, account output, tokens, real transcripts or unredacted screenshots.
