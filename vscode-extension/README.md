# debug-that for VS Code

**Debug the same program as your AI agent.**

[debug-that](https://github.com/theodo-group/debug-that) (`dbg`) is a debugger
CLI built for AI agents. This extension puts you in the same debug session:
the agent drives it with `dbg` commands, you drive it with VS Code's debugger,
and each of you sees what the other does.

- The agent sets a breakpoint (`dbg break src/app.ts:42 --condition "x > 3"`):
  it shows in your gutter, condition included.
- You set one in the editor: `dbg break-ls` lists it, and the program stops on it.
- You press Step Into: `dbg state` reports the new line. The agent runs `dbg continue`:
  your editor follows to the next stop.
- Every command the agent runs is echoed in the Debug Console (`[dbg] eval order.total`),
  so you can follow its reasoning as it debugs.

Works with everything debug-that debugs: Node.js, Bun, TypeScript through
source maps, Python (debugpy), C, C++, Rust and Swift (LLDB), and Java.

## Getting started

1. Install the CLI: `npm install -g debug-that` (or `bun add -g debug-that`).
   A CLI that predates this extension cannot share its session: VS Code says so,
   and `npm install -g debug-that@latest` fixes it.
2. Let your agent debug: `dbg launch --brk node src/app.js`.
3. That is all: a window open on the project joins the session by itself
   (**Follow agent**, on by default), and shows where the program is paused.

**Follow agent** has a switch in the status bar, shown while an agent debugs
in the window's folders. Off, the session waits in the status bar instead:
click **Agent: default**, run **debug-that: Debug with Agent…** from the
Command Palette, pick **Agent session "default"** in the Run and Debug view,
or let the agent bring the window in with `dbg ide attach`. A session you
disconnect from is left alone until it ends.

Attaching before the agent starts anything works too: VS Code waits for the
agent to launch a program in the session.

### Launching from VS Code

Start the program yourself and let the agent join with `dbg --session <name>`:

```jsonc
// .vscode/launch.json
{
  "type": "debug-that",
  "request": "launch",
  "name": "Launch with agent",
  "session": "default",
  "command": ["node", "${workspaceFolder}/src/index.js"],
  "stopOnEntry": true
}
```

### Attaching

```jsonc
{
  "type": "debug-that",
  "request": "attach",
  "name": "Debug with agent",
  "session": "default"  // the agent's dbg --session; "default" when it gives none
}
```

| Attribute | Request | Meaning |
| --- | --- | --- |
| `session` | both | The debug-that session, as the agent names it with `--session`. |
| `command` | launch | The program and its arguments, e.g. `["node", "app.js"]`. |
| `program`, `args`, `runtimeExecutable` | launch | Or a script, its arguments, and what runs it (default `node`). |
| `runtime` | both | The debug-that runtime when the command does not tell: `node`, `bun`, `python`, `lldb`, `java`. |
| `stopOnEntry` | launch | Pause on the first line (default `true`). |
| `waitForSession` | attach | Wait for the agent to start a program when none runs (default `true`). |
| `target` | attach | Attach the session to a program yourself: a running process (`pid:<n>`), a listening debug server (port, `host:port`), or an inspector's `ws://` URL. |

## Who owns what

- **Breakpoints** are one set: you can remove, disable or edit the agent's from
  the gutter as you would your own. The session records who set each: yours show
  to the agent as `(set in the IDE)` in `dbg break-ls`. Yours apply while VS Code
  is attached and leave the session when you detach; the agent's stay in its
  session, and leave your editor when you detach.
- **Stopping** an attached session detaches VS Code and leaves the program to
  the agent. Stopping a session VS Code launched ends the program.
- **The agent stopping** (`dbg stop`) or the program ending ends your debug session.
- **Restarting**, from either side (`dbg restart`, or Restart in VS Code), keeps your debug
  session and every breakpoint, yours and the agent's.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `debug-that.command` | (found) | The CLI used to start a session's daemon when none runs. Empty: `dbg` or `debug-that` from the `PATH`, the workspace's `node_modules`, or `~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin`. |
| `debug-that.args` | `[]` | Arguments before the CLI's own, e.g. `["run", "${workspaceFolder}/src/main.ts"]` with `bun` as the command, to run debug-that from its sources. |
| `debug-that.followAgent` | `true` | Join by itself an agent's debug session started in a folder this window has open. `dbg ide attach` joins either way. |
| `debug-that.statusBar` | `true` | Show the agent sessions this window is not debugging in the status bar. |

Joining a session the agent started needs no CLI at all: VS Code connects to
its daemon directly.

## How it works

The debug-that daemon, which the agent's `dbg` commands talk to, also speaks
the Debug Adapter Protocol on a Unix socket next to its own
(`<session>.dap.sock`; `dbg status --json` shows it). This extension connects
VS Code's debugger to that socket, so there is one session, one program, and
one set of breakpoints. VS Code reads values in a namespace of its own, so the
`@v1`/`@f0` refs the agent was just shown keep naming what they named.

Any DAP client can connect to the same socket; this extension adds what DAP
alone cannot carry, such as the conditions and log messages of the agent's
breakpoints.

## Limitations

- One editor per session at a time: a new one takes over from the last.
- One thread: multi-threaded programs (Java, native) show the thread the session stopped on.
- Disabling a breakpoint in VS Code disables it in the session on Node.js and
  Bun; the other runtimes cannot switch a breakpoint off, so there it is
  removed, and set again when you enable it.
- Hovers evaluate names and members only (`order.items[0]`): not every engine
  can refuse side effects, and a hover must not change the program.
- `dbg catch` does not change VS Code's exception checkboxes.
- Restarting from VS Code works for Node.js and Bun.

## Troubleshooting

**debug-that: Open Session Log…** opens the daemon's log, including every
message between VS Code and the bridge (`dbg logs --session <name>` shows it
too). The **debug-that** output channel shows how the extension connected.

## Development

```sh
cd vscode-extension
bun install
bun run build        # out/extension.js
bun run typecheck
bun run test         # scenarios in a real VS Code (the installed one, or a download)
bun run package      # debug-that.vsix
```

Open `vscode-extension` in VS Code and press F5 to run the extension on this repository.

A tag `vscode-v<version>` publishes the extension to the Visual Studio
Marketplace and Open VSX (`.github/workflows/publish-extension.yml`).
