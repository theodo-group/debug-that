# debug-that

A debugger CLI for AI agents, and for the humans working with them. Your agent sets breakpoints and reads variables instead of adding print statements; you follow, and step in, from your editor.

<p align="center">
  <img src="docs/demo.gif" alt="An agent debugging with dbg" />
</p>

## Install

```bash
npm install -g debug-that
dbg install               # optional: adds the extension to VS Code (Cursor and Windsurf: soon)
```

Then tell your agent: *"use `dbg` to find why the total is wrong"*. It reads `dbg --help` and goes on from there; nothing is installed into the agent.

The package is `debug-that`; the command it installs is `dbg` (`debug-that` runs the same thing). `dbg` on npm is another project.

## Debug together, in your editor

<p align="center">
  <img src="docs/demo-editor.gif" alt="Claude Code sets breakpoints inside SQLite's C code with dbg; the developer steps through them in VS Code and finds the bug" />
</p>

*An id comes back wrong from SQLite. Claude rebuilds the driver with debug symbols and breaks inside SQLite's C code; you step in VS Code, see the value read as a double, and say what to fix. ([How it was recorded](demo/sqlite-native/RECORDING.md))*

With the extension, an editor window open on your project joins the agent's debug session by itself. You see the line it is paused on, its variables and its breakpoints; your own breakpoints and steps are the agent's to see. One session, one program, four hands.

A **Follow agent** switch in the status bar turns this off; `dbg ide attach` lets the agent bring your editor in when it is off. More in the [extension's README](vscode-extension/README.md).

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

## Runtimes

Node.js (and tsx), Bun, Python, Java, C / C++ / Rust / Swift through LLDB, and Chrome pages (attach, beta). Planned: Firefox, Deno, Go.

## Architecture

<p align="center">
  <img src="docs/architecture.png" alt="The agent runs the dbg CLI and the human uses an editor; both talk to one daemon per session, which debugs the program through CDP or a debug adapter" />
</p>

Each `dbg` command talks to a daemon that holds the session; the editor talks to the same daemon over the Debug Adapter Protocol. The diagram is drawn with [neodraw](https://github.com/theodo-group/neodraw) from [`docs/architecture.neodraw`](docs/architecture.neodraw): `neodraw export docs/architecture.neodraw --png -o docs/architecture.png` redraws it.

## More

- [The editor extension](vscode-extension/README.md): following, launching from the editor, settings
- [What dbg puts in the debugged process](docs/in-the-debugged-process.md)
- [Contributing](CONTRIBUTING.md) and [changelog](CHANGELOG.md)

Inspired by Vercel's [agent-browser](https://github.com/vercel-labs/agent-browser): the same `@ref` idea, applied to debugging.
