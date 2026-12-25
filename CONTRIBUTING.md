# Contributing to Mi

Thanks for your interest in contributing to Mi! Bug reports, documentation fixes, harness improvements, and pull requests are welcome.

## Prerequisites

- [Bun](https://bun.sh) `1.4.4+`
- `git` and `tar`
- Optional: [Zig](https://ziglang.org) `0.17.1+` to compile the native `mi` thin client during `bun run build` (without Zig, the build falls back to a standalone Bun executable)

## Development setup

```bash
git clone https://github.com/getmi-dev/mi.git
cd mi
bun run setup
```

`bun run setup` installs workspace dependencies and fetches the pinned tree-sitter grammars into `.cache/grammars/`.

### Common commands

```bash
bun run dev                               # run Mi from source
bun run --cwd packages/tui dev:fixture    # run the TUI against fake data (no harness needed)
bun run check                             # typecheck and run unit tests across all packages
bun run docs                              # build the static docs site into docs/dist
bun run docs:dev                          # serve docs locally with live reload (http://localhost:4321)
bun run build                             # build a release tarball into dist/
```

For architecture notes, driver protocols, and live harness smoke scripts (`packages/core/scripts/`), see [docs/pages/development.md](docs/pages/development.md).

## Repository layout

| Path | Role |
|---|---|
| `packages/core` | Sessions, harness drivers, permission rules, snapshots, handoff, and `mi host` |
| `packages/bridge` | OpenCode API facade connecting the TUI to the host |
| `packages/tui` | Terminal UI, forked from OpenCode's TUI (see `packages/tui/UPSTREAM.md`) |
| `packages/cli` | The `mi` CLI entrypoint, native Zig thin client, and shared UI daemon |
| `docs` | Static documentation site ([getmi.dev](https://getmi.dev)) |
| `scripts` | Setup, grammar pinning, release build, and local install scripts |

## Making changes

1. Keep pull requests focused on one clear change.
2. Respect Mi's core invariants in [docs/pages/privacy.md](docs/pages/privacy.md):
   - No telemetry, runtime downloads, or background auto-updates.
   - No system-prompt injection or vendor credential proxying.
   - No standing permission approvals (`once` / `reject` only).
3. Add or update unit tests for behavioral changes.
4. Run `bun run check` before opening a PR. If you edit docs or themes, also verify `bun run docs`.
5. If you modify `packages/tui/src/parsers-config.ts`, update the pinned grammar lockfile with `bun scripts/grammars.ts --update`.

## Reporting issues

Open an issue on [GitHub Issues](https://github.com/getmi-dev/mi/issues) with your Mi version (`mi --version`), OS/architecture, terminal emulator, harness name (if relevant), and reproduction steps.

For security vulnerabilities, please follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

## License

By contributing to Mi, you agree that your contributions will be licensed under the [MIT License](LICENSE).
