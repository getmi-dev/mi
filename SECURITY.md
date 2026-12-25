# Security Policy

## Supported Versions

Mi is currently in early alpha. Security fixes are applied to the latest release line:

| Version | Supported |
| --- | --- |
| `0.1.x` | Yes |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, pull requests, or discussions.**

Report suspected vulnerabilities privately via [GitHub Private Vulnerability Reporting](https://github.com/getmi-dev/mi/security/advisories/new).

To help us investigate quickly, please include:

- A description of the vulnerability and its potential impact.
- Affected Mi version (`mi --version`) or commit SHA, plus OS and architecture.
- Clear reproduction steps or a minimal proof of concept.
- Any relevant harness, configuration, or plugin details.

We aim to acknowledge reports within 72 hours and coordinate a fix and disclosure timeline with you.

## Scope

In-scope security boundaries in Mi include:

- Permission rule enforcement (user `deny` floor, `ask`/`allow` evaluation, and single-use `once`/`reject` gating).
- Loopback host IPC (`127.0.0.1` auth token) and shared UI daemon Unix socket permissions.
- Blind Secrets Vault isolation and output scrubbing.
- Scoped `sudo` shim and ephemeral `SUDO_ASKPASS` handling.
- SHA-256 hash-pinned project trust (`mi trust`) for repository plugins and tools.

Vulnerabilities inside third-party vendor harness CLIs or SDKs should be reported directly to the respective vendor.

For Mi's full privacy and security architecture, see [docs/pages/privacy.md](docs/pages/privacy.md).
