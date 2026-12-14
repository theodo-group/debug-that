# debug-that — Debugger CLI for AI Agents

## Project Overview
CLI debugger built with Bun, optimized for AI agent consumption.
Supports Node.js (CDP), Bun (JSC/WebKit), Chrome pages (CDP, attach only, beta), and native code via LLDB (DAP).

## Tech Stack
- **Runtime**: Bun
- **Language**: TypeScript
- **Linting/Formatting**: Biome
- **Testing**: bun:test
- **Validation**: Zod v4 (mini)
- **Dependencies**: Minimal — leverage Bun built-ins (WebSocket, test runner, file I/O)

## Project Structure
```
src/
  cli/          # CLI argument parsing, command routing, flag utilities
  session/      # Shared session abstractions
    session.ts    # Session interface + SessionCapabilities
    base-session.ts # BaseSession abstract class (shared state, refs, console)
    types.ts      # Shared types (PauseInfo, StateSnapshot, ConsoleMessage, etc.)
    factory.ts    # createSession() + isDapRuntime()
    events.ts     # SessionEvents: paused/resumed/ended/started/breakpointsChanged/console
  daemon/       # Background daemon process, Unix socket server
  bridge/       # The daemon's session over DAP for IDEs (<session>.dap.sock)
    server.ts     # DapBridge: socket, one IDE at a time, waiting for a session
    connection.ts # IdeConnection: DAP requests -> Session, Session events -> DAP events
    breakpoints.ts # BreakpointSync: one breakpoint set between IDE and session
    inspection.ts # PauseView: frames/scopes/variables in the IDE's own RefTable
    protocol.ts   # What bridge, CLI and extension agree on beyond DAP (incl. `dbg ide`); imported by both
    wire.ts       # DAP framing over a Bun socket
  cdp/          # Chrome DevTools Protocol (Node.js / Bun)
    session.ts    # CdpSession (extends BaseSession)
    session-*.ts  # CDP method modules (breakpoints, execution, inspection, etc.)
    dialect.ts    # InspectorDialect interface (what differs between V8 and JSC)
    dialects/     # V8Dialect (NodeDialect, ChromeDialect), BunDialect + openInspector() (socket + runtime probing)
    client.ts     # CdpClient WebSocket wrapper
  dap/          # Debug Adapter Protocol (LLDB, Python, etc.)
    session.ts    # DapSession (extends BaseSession)
    client.ts     # DapClient stdin/stdout wrapper
  ide/          # Editors dbg installs its extension into (`dbg install`)
    target.ts     # IdeTarget: one implementation per kind of editor
    vscode-family.ts # VS Code, Cursor, Windsurf...: same extension, another command line
    windows.ts    # The editor windows that are open, and asking one to join a session (`dbg ide`)
  refs/         # @ref system (mapping short refs to V8 IDs)
  formatter/    # Output formatting (variables, source, stack traces)
  commands/     # Command implementations (break, step, eval, etc.)
  protocol/     # CLI-to-daemon JSON protocol types
  sourcemap/    # Source map resolution
  util/         # Shared utilities (escapeRegex, etc.)
  constants.ts  # Centralized timeout/limit constants
tests/
  unit/         # Unit tests
  integration/  # Integration tests (node/, bun/, chrome/, lldb/, shared/)
    ide-bridge*.ts # Agent (dbg CLI) + IDE (DAP) scenarios, run per runtime
  ide-harness.ts # Agent and TestIde drivers for the bridge scenarios
  fixtures/     # Test fixture scripts
vscode-extension/ # VS Code extension (own package.json): connects VS Code to the bridge
```

## Commands
- `bun run dev` — run in development
- `bun test` — run all tests
- `bun run test:stress` — rerun the CDP suites on a CPU-starved machine (`--burners N`, `--background`, `--runs N`) to catch code that waits on time instead of protocol events
- `bun run build` — bundle `dist/main.js`, which Bun runs
- `bun run build:binaries` — the bundle, a standalone binary per platform, and the npm packages that get published under `npm/` (`bun run build.ts --binaries=host` for this machine's only)
- `bun run test:binary` — install those packages with npm in a temporary prefix and run dbg through `bin/dbg` on a PATH without bun
- `bun run lint` — lint with biome
- `bun run format` — format with biome
- `bun run typecheck` — type check source files
- `cd vscode-extension && bun run test` — extension scenarios in a real VS Code (`bun run package` builds the .vsix)

## Guidelines
- Use Bun APIs over Node.js equivalents (WebSocket, Bun.serve, Bun.$, etc.)
- Colors are for a human at a terminal: on there, off for a pipe or an AI agent (token efficiency). Commands read `ctx.global.color`, decided once by the parser (`shouldEnableColor()`, `runningUnderAgent()`)
- `dbg --help` is the only prompt an agent gets (no skill is shipped): the guide at its top (`src/cli/help.ts`) and each command's `notes` (`dbg <command> --help`) carry how to debug, so keep them true when a command changes
- Every error should suggest the next valid command
- Keep output compact — one entity per line where possible
- Use @refs for all inspectable entities in output
- Use `parseIntFlag()` from `src/cli/parse-flag.ts` for integer CLI flags (NaN-safe)
- Use `parseFileLine()` / `parseFileLineColumn()` from `src/cli/parse-target.ts` for file:line:column parsing
- Use `escapeRegex()` from `src/util/escape-regex.ts` for CDP urlRegex patterns
- Use `formatTimestamp()` from `src/formatter/timestamp.ts` for time display
- Import timeout/limit values from `src/constants.ts` — do not hardcode magic numbers
- Adding a command: create `src/commands/<name>.ts`, register in `src/main.ts`, handle in `src/daemon/entry.ts`, it appears in `dbg --help` from its definition (give it `notes` for `dbg <name> --help`)
- Session state changes an IDE should see go through `session.events` (pauses once the stack is readable, breakpoint changes via `notifyBreakpointsChanged()`); inspection for an IDE passes its own `refs` (`RefScope`) so the agent's @refs stay valid; who set a breakpoint is the session's to record (`owner`), not an observer's
