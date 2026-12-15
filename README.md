# debug-that

A debugger CLI for AI agents.

<p align="center">
  <img src="docs/demo.gif" alt="An agent debugging with dbg" />
</p>

## Quick start

1. Install it:

   ```bash
   npm install -g debug-that
   dbg install               # optional: adds the extension to VS Code, Cursor, Windsurf
   ```

2. Ask your agent, in your project: *"use `dbg` to find why the total is wrong"*.
   It reads `dbg --help` and goes on from there.

3. Have the project open in your editor, and watch it debug.

> The npm package is `debug-that`. The command is `dbg`: shorter, so fewer tokens (`debug-that` works too). `dbg` on npm is another project.

## Debug together, in your editor

<p align="center">
  <img src="docs/demo-editor.gif" alt="Claude Code sets breakpoints inside SQLite's C code with dbg; the developer steps through them in VS Code and finds the bug" />
</p>

With the extension, an editor window (VS Code, Cursor, Windsurf) open on your project joins the agent's debug session on its own.
Ask the agent to set up the debugger and put the breakpoints, then follow along: see the paused line, inspect variables, step yourself.

The **Follow agent** switch in the status bar turns this off. When it is off, `dbg ide attach` brings your editor into the session. More in the [extension's README](vscode-extension/README.md).

## What the agent does

```bash
$ dbg launch --brk tsx src/app.ts
Session "default" started (pid 70445)
Paused at ./src/app.ts:1:1

$ dbg break src/app.ts:19 && dbg continue
BP#1 set at src/app.ts:19
Paused at ./src/app.ts:19:21 (breakpoint)

Source:
   18|const greeting: string = greet(alice);
 > 19|const sum: number = add(2, 3);
   20|console.log(greeting);

Locals:
@v3  alice     Object { name: "Alice", age: 30 }
@v4  greeting  "Hello, Alice! Age: 30"

$ dbg props @v3
```

Every value and frame gets a short `@ref` to pass back, so output stays small. `dbg --help` has the whole guide and every command; `dbg <command> --help` has examples for one.

## Commands

Run `dbg --help` for the full list, or `dbg <command> --help` for one command.

| Group | Commands |
|---|---|
| Session | `launch`, `attach`, `restart`, `stop`, `status`, `sessions` |
| Execution | `continue`, `step`, `run-to`, `pause`, `restart-frame` |
| Inspection | `state`, `vars`, `eval`, `props`, `stack`, `source`, `search`, `scripts`, `console`, `exceptions` |
| Breakpoints | `break`, `break-fn`, `logpoint`, `catch`, `break-ls`, `break-rm`, `break-toggle`, `breakable` |
| Mutation | `set`, `set-return`, `hotpatch` |
| Stepping | `blackbox`, `blackbox-ls`, `blackbox-rm` |
| Source maps | `sourcemap` |
| Native code | `symbols`, `path-map`, `modules` |
| Editor | `ide`, `install`, `uninstall` |
| Diagnostics | `logs` |

A few of them:

```bash
dbg break src/api.ts:60 --condition "!user"      # stop only when it matters
dbg logpoint src/auth.ts:20 '"login:", username' # trace without pausing
dbg catch uncaught                               # stop where it throws
dbg attach 9229                                  # a running process: port or pid
dbg hotpatch src/utils.js                        # JS/TS: apply an edit without a restart
dbg symbols add ./build/app.dSYM                 # native: load debug symbols
```

## Supported Runtimes

| Runtime | Status | Notes |
|---|---|---|
| Node.js | ✅ | JavaScript and TypeScript (`tsx`) |
| Bun | ✅ | |
| Python | ✅ | through debugpy |
| Java | ✅ | `--runtime java` |
| C / C++ / Rust / Swift | ✅ | through LLDB, `--runtime lldb` |
| Chrome | 🚧 | beta: attach to a page, dbg does not start the browser |
| Firefox | 🚧 | planned |
| Deno | 🚧 | planned |
| Go | 🚧 | planned |

## Architecture

<p align="center">
  <img src="docs/architecture.png" alt="The agent runs the dbg CLI and the human uses an editor; both talk to one daemon per session, which debugs the program through CDP or a debug adapter" />
</p>

Each `dbg` command talks to a daemon that holds the session; the editor talks to the same daemon over the Debug Adapter Protocol.

## More

- [The editor extension](vscode-extension/README.md): following, launching from the editor, settings
- [What dbg puts in the debugged process](docs/in-the-debugged-process.md)
- [Contributing](CONTRIBUTING.md) and [changelog](CHANGELOG.md)