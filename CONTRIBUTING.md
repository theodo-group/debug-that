# Contributing to dbg

Thank you for your interest in contributing! This guide will help you get started.

## Development Setup

### Prerequisites

- [Bun](https://bun.sh) (latest)
- [Node.js](https://nodejs.org) 20+ (for integration tests)
- Git

### Getting Started

```bash
git clone https://github.com/theodo-group/dbg.git
cd dbg
bun install
```

### Commands

```bash
bun run dev          # Run in development
bun test             # Run all tests
bun run lint         # Lint with Biome
bun run format       # Auto-fix lint/format issues
bun run typecheck    # TypeScript type checking
bun run build        # Bundle dist/main.js, which Bun runs
bun run build:binaries  # The bundle, a standalone binary per platform, the npm packages under npm/
bun run test:binary  # Install this machine's binary as npm would, run it without Bun
```

## How dbg is published

`npm install -g debug-that` works without Bun: `debug-that` holds a `sh` launcher (`bin/dbg`) and lists one package per platform (`debug-that-darwin-arm64`, `debug-that-darwin-x64`, `debug-that-linux-x64`, `debug-that-linux-arm64`) as optional dependencies, each holding the binary `bun build --compile` makes for it. The launcher starts the installed one, or the bundle with Bun when there is none.

`build.ts` generates all five packages under `npm/` (git-ignored), and `.github/workflows/publish-cli.yml` publishes them from there on a `v<version>` tag, then creates the GitHub release with that version's section of `CHANGELOG.md` as its notes. The root `package.json` is not what gets published: it does not list the platform packages, so that `bun install` in a checkout does not download them.

## Project Structure

```
src/
  cli/          # CLI argument parsing, command routing
  daemon/       # Background daemon, Unix socket server
  cdp/          # Chrome DevTools Protocol WebSocket client
  dap/          # Debug Adapter Protocol client (LLDB, etc.)
  refs/         # @ref system (mapping short refs to V8 IDs)
  formatter/    # Output formatting (variables, source, stack traces)
  commands/     # Command implementations (break, step, eval, etc.)
  protocol/     # CLI-to-daemon JSON protocol types
  sourcemap/    # Source map resolution
tests/
  unit/         # Unit tests
  integration/  # Integration tests (node/, bun/, lldb/, shared/)
  fixtures/     # Test fixture scripts
```

## Making Changes

1. **Fork** the repository and create a branch from `main`
2. **Read** the existing code before modifying — understand the patterns
3. **Write tests** for new functionality (unit and/or integration)
4. **Run the full test suite** before submitting: `bun test`
5. **Lint** your code: `bun run lint`

## Code Style

- **TypeScript strict mode** — no `any` unless absolutely necessary
- **Biome** handles formatting and linting (tabs, double quotes, semicolons)
- **Colors only for a human at a terminal** — on there, off through a pipe, in `--json` and for an AI agent, whose output stays plain and compact. Commands read `ctx.global.color`; they do not decide
- **Compact output** — one entity per line where possible
- **Error messages** should suggest the next valid command
- Use **Bun APIs** over Node.js equivalents (WebSocket, Bun.serve, etc.)

## The Architecture Diagram

The README's diagram is drawn with [neodraw](https://github.com/theodo-group/neodraw). Edit `docs/architecture.neodraw`, then redraw the image:

```bash
neodraw check docs/architecture.neodraw
neodraw export docs/architecture.neodraw --png -o docs/architecture.png
```

## Adding a New Command

1. Create `src/commands/<name>.ts`
2. Define it with `defineCommand({ name, description, category, positional, flags, handler })`
3. Import it in `src/commands/index.ts`
4. Handle the daemon request in `src/daemon/entry.ts`
5. Give it `notes` (examples, what its one-line description cannot say): they show in `dbg <name> --help`. `dbg --help` lists the command from its definition; that help is all an agent reads, so keep it true

## Pull Requests

- Keep PRs focused — one feature or fix per PR
- Write a clear description of what changed and why
- Ensure CI passes (lint, typecheck, tests)
- Link related issues

## Reporting Issues

- Use GitHub Issues
- Include the output of `dbg --version`
- Include reproduction steps and expected vs actual behavior
- Include relevant debug logs (`dbg logs`)

## License

By contributing, you agree that your contributions will be licensed under the MIT License.
