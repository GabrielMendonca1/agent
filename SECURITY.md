# Reporting a security issue

**Do not post vulnerability details, credentials or private session data in an issue, PR or discussion.**

1. Open the repository's [Security tab](https://github.com/GabrielMendonca1/agent/security). If **Report a vulnerability** is available, use that private form.
2. If it is unavailable and you don't have a verified private maintainer contact, open an issue asking only for a private contact, with no details about the problem. Wait for a maintainer to establish a private channel. [GitHub's reporting guidance](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately).
3. Privately include the Agent tag, Pi version, platform, expected boundary, observed behavior and a minimal reproduction with synthetic data. Do not send real credentials, even privately.

If a key or token was exposed, revoke it at the provider immediately. Deleting a file, account label or issue is not revocation. If you suspect an installer or release was tampered with, stop using it and preserve its source URL, tag and checksum. Don't bypass verification.

Agent runs commands with your OS permissions by default. Treat projects, extensions and tool integrations as code. See [runtime boundaries](docs/runtime.md#what-can-leave-the-computer) and [credential storage](docs/accounts.md#credential-mirroring). “LTS” describes the project's design, not a guaranteed security maintenance window.
