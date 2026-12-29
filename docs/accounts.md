# Accounts, budgets and interrupted work

**Agent v1.0.4 lets you choose which credential a request uses. It doesn't combine subscriptions, measure remaining provider quota or automatically switch identities on a limit.** An account name is a local label for a credential, not a separate workspace. The safest default is one approved key per project and a deliberate choice before sending context elsewhere.

## One account

Start with an API key issued for this use. Run `agent`, then `/login`, select the provider's API-key option and choose a model from that provider with `/model`. Alternatively, from your shell:

```sh
agent auth login openai --api-key
agent auth check --provider openai
```

`--api-key` selects the login method; do **not** put the key on the command line. In CI, inject an authorized provider variable such as `OPENAI_API_KEY` through a secret manager. An environment-only key is not a saved `auth.json` entry for `/accounts save`. Don't mix multiple credential sources in the same run. See [Pi's provider list](https://github.com/earendil-works/pi/blob/23b38e60d3506a7fefc2b31db65e680f4d7a8350/packages/coding-agent/docs/providers.md) for technical options, not authorization.

A provider appearing in `/login` is not permission to use subscription credentials in Agent. For Claude, use a Console API key or supported cloud provider, **not Claude.ai subscription login**. Read the [Anthropic restrictions](https://code.claude.com/docs/en/legal-and-compliance), [OpenAI Terms of Use](https://openai.com/policies/terms-of-use/) and [Services Agreement](https://openai.com/policies/services-agreement/) as applicable. Don't share logins or route around limits.

## Two named credentials

Example: two independently authorized OpenAI API projects. First disable [mirroring](#credential-mirroring) and start an **unpinned** session. Stop concurrent jobs using the same profile while changing its default. Don't do this in a conversation containing another project's data.

1. If the current credential is the one you want to keep, skip login. Otherwise use `/login openai` and finish API-key login. Save the current slot **before** signing in again:

   ```text
   /accounts save openai personal
   ```

2. Use `/login openai` with the second API key. Immediately save it under a different name, before sending a message or running `sync` or `use`:

   ```text
   /accounts save openai work
   /accounts list
   ```

3. `work` is now active. To set `personal` as the profile default for subsequent requests:

   ```text
   /accounts use openai personal
   ```

`save` replaces an existing label of the same name. `use` can affect other unpinned sessions using the same profile. It doesn't change `/model`, rewind a turn or clear history. Labels don't prove identity: two names can point at the same key or share an organization-wide limit. The filled dot in `list` denotes the profile default, **not** a process override. Never post that listing; it can include email addresses, account IDs or parts of tokens.

## Pin one process

Start a new session from the project directory. Choose an `openai` model; the setting only affects that provider.

```bash
PI_ACCOUNTS_MIRROR=0 PI_ACCOUNT_OPENAI=work agent
```

```powershell
# In a fresh PowerShell window; close it afterwards to clear the overrides.
$env:PI_ACCOUNTS_MIRROR = '0'
$env:PI_ACCOUNT_OPENAI = 'work'
agent.cmd
```

The variable is `PI_ACCOUNT_` plus the uppercase provider ID with punctuation changed to `_`. For example `openai` and `openai-codex` are distinct IDs. The value is the **label**, never a token. The [account selector](../overlay/pi-account-env.patch) resolves that provider's saved entry instead of the profile slot. Missing names and failed refreshes are errors, not a fallback to that slot. Log in without the pin. To change a pin, restart with a different value; don't use `/accounts use` to try to override it.

For separate histories, use separate profiles or OS accounts, not just different labels. Install with `--profile <absolute-path>` to register extensions there, set `PI_CODING_AGENT_DIR` to that directory when running, and set `AGENT_PROFILE` when updating it. Profiles do not isolate the filesystem or other CLIs. For different customers or trust boundaries, prefer isolated environments and start fresh conversations.

## If work stops

1. **Read the provider error.** A 429 can mean burst throttling or exhausted credit. For throttling, respect `Retry-After` and wait. For a spend cap, check billing or wait for the reset. For an authentication failure, repair that account. Don't infer a quota from the assistant's prose.
2. **Check what already happened.** Inspect the diff, job status or external receipt before retrying. A failed stream does not imply that a command, charge or deployment failed. Never blindly replay a side effect.
3. **Resume deliberately.** In the same directory use `agent -r` or `/resume` to select the saved conversation with the same authorized account. Ask: *“Check which steps completed. Report any uncertain side effects before continuing.”* If policy requires a new account or provider, decide first whether the **entire history** can go there. If not, start a new conversation with an approved summary. `--no-session` runs have no saved conversation to resume.

`/budget 5` sets a local USD estimate for the run. The [limits extension](../agent/extensions/agent/limits.ts) checks spending at tool calls, so a request can overshoot. It isn't a provider billing cap, an account balance or a reservation across concurrent runs. `/cache` reports cache activity, not remaining subscription quota. The provider is authoritative for charges and resets.

## Credential mirroring

In v1.0.4 the [mirror](../agent/extensions/agent/lib/account-mirror.ts) is **on by default**. To keep Agent's account operations from writing to other CLIs, set `PI_ACCOUNTS_MIRROR=0` before starting every Agent process. This does not undo earlier writes or disable normal provider authentication.

- For supported OAuth credentials, switching or refreshing an active account can update `~/.codex/auth.json`, Claude Code's macOS Keychain items or its credentials file on other platforms. `/accounts mirror [provider]` pushes the active credential. A mirror error does not necessarily mean the local switch failed.
- For Anthropic, failed or aborted turns do not trigger automatic mirroring. Agent won't push an expired credential or overwrite an unreadable Claude Code entry. If the destination has a different credential with an equal or later expiry, Agent leaves it alone unless you explicitly switch to another saved account with `/accounts use`. `invalid_grant` means the provider rejected renewal; reauthenticate in Agent with `/login anthropic`. You don't need to log out of Claude Code first.
- `/accounts sync` copies current slots into saved entries and, with mirroring on, may import newer external credentials and push back. The Claude import path assumes identity from freshness; don't rely on it to distinguish accounts. Don't sync after a new login until you have saved it under the correct name.
- `/accounts rename <provider> <old> <new>` and `/accounts remove <provider> <name>` manage local entries. With several accounts, removal requires an inactive name: `use` another first. Removing the only account of a provider also signs Agent out of it; `/accounts remove <provider>` without a name removes a login that was never saved. Neither touches Claude Code or the Codex CLI. `/logout` clears a provider slot, not the saved account collection. None of these revoke a key at the provider.

Treat the **whole profile** as sensitive, including `auth.json`, `accounts.json`, `accounts-mirror.json`, `accounts.rotations/`, model configuration and session files. The rotation journal is for **refresh-token recovery**, not rotating accounts on quota exhaustion. If a secret escapes, revoke it at the provider before cleaning up local copies.
