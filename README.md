# Agent

**A terminal runtime for giving a model a computer and a goal.** Built on [Pi](https://github.com/earendil-works/pi). You set the outcome, the standards and the limits. The model chooses how to get there.

[Português](README.pt-BR.md) · [Releases](https://github.com/GabrielMendonca1/agent/releases) · [Runtime guide](docs/runtime.md) · [Accounts](docs/accounts.md) · [Contributing](CONTRIBUTING.md)

For example, give Agent a project directory and ask:

> Find out why the export is missing the last row. Reproduce it with synthetic data. Show me the smallest fix and how you verified it. Don't commit or contact production.

Agent can read and edit files, run commands and inspect the result. Its five direct tools are `read`, `write`, `edit`, `bash` and `codemode`. The last one lets the model discover and combine other tools in JavaScript. No prescribed planning loop, team of agents or hosted Agent account required.

## Install

macOS **Apple silicon**, Linux **x64 / arm64**, or Windows **x64**. The installer fetches portable Node 24 and a prebuilt release. No clone, npm, GitHub token or existing Node installation needed. Model access is separate.

**Trust the source before running the installer.** The initial script comes over HTTPS. It checks the Node download against a pinned hash and verifies the signed release checksums with an embedded Ed25519 key. That signature cannot protect a replaced installer. [Pin a version or inspect the trust chain](docs/runtime.md#install-a-specific-release).

### macOS or Linux

Use Bash, curl, `shasum` or `sha256sum`, and tar (with xz support on Linux). Run in an empty directory, as your normal user.

```sh
curl -fL -o install.sh https://github.com/GabrielMendonca1/agent/releases/latest/download/install.sh
# Inspect install.sh before continuing.
bash install.sh
export PATH="$HOME/.local/bin:$PATH"
agent overlay-status
```

### Windows x64

Install Git for Windows for Git Bash. In PowerShell, from an empty directory:

```powershell
Invoke-WebRequest https://github.com/GabrielMendonca1/agent/releases/latest/download/install.ps1 -OutFile ./install.ps1
# Inspect install.ps1 before continuing.
powershell.exe -NoProfile -File ./install.ps1
$env:Path = "$env:USERPROFILE\.local\bin;$env:Path"
agent.cmd overlay-status
```

Stop if the download or install fails. Check `Release:` for the Agent version; `agent --version` reports Pi. PATH changes above last for this shell only. Use `agent.cmd` in place of `agent` on Windows.

## First session

**Commands run as you, with your files and credentials, by default.** Start in a trusted, disposable directory. A prompt is not an access control. [Permissions, storage and integrations](docs/runtime.md#what-can-leave-the-computer).

For a first run, turn off two defaults: mirroring credentials to other CLIs and potentially billable Anthropic cache warming. These settings last for this shell, not future terminals.

```sh
# Bash
export PI_ACCOUNTS_MIRROR=0 AGENT_CACHE_KEEPER=0
```

```powershell
# PowerShell
$env:PI_ACCOUNTS_MIRROR = '0'; $env:AGENT_CACHE_KEEPER = '0'
```

1. Run `agent`. Enter `/login` and choose a provider and **API key** authorized for third-party use. Enter the key in the login prompt, never in chat. [Provider options](docs/accounts.md#one-account).
2. Use `/model` to choose a model on that provider. Try `Which directory are we in? Check with pwd. Don't change anything.` This sends a billable request to your provider.
3. Use `/resume` to return to a saved conversation. Use `/accounts` for named credentials. Account selection is explicit; Agent does **not** pool quotas or switch accounts automatically when a limit is reached.

## Go further

- [Run from scripts, use a browser, update or roll back](docs/runtime.md)
- [Separate work and personal accounts, pin a process, recover after a limit](docs/accounts.md)
- [Why the harness should shrink as models improve](docs/design.md) · [Read the actual prompt](agent/extensions/agent/lib/harness-prompt.md)
- [Operations reference (Português)](docs/setup.md) · [Pi patches](overlay/README.md) · [Launch research](docs/research/2026-12-14-public-runtime.md)

[Security](SECURITY.md) · [MIT](LICENSE) · [Third-party notices](NOTICE) · [Skill credits](agent/skills/CREDITS.md)
