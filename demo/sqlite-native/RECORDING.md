# Recording the GIF: from TypeScript into SQLite's C code

`app.ts` stores a 64-bit id with better-sqlite3 and reads back another number. Claude starts the app under LLDB and breaks inside SQLite's C code, in the function that reads the column; the editor opens `sqlite3.c` there. You step, see the value read as a `double`, and tell Claude to fix it.

`./setup.sh` once installs better-sqlite3 (prebuilt, no symbols). Claude compiles the debug build during the take, which is what makes the C source show. Node, not Bun: macOS does not let LLDB into Bun's binary.

## Setup

1. Left, a terminal (dark, opaque, 17 pt) in `demo/sqlite-native`: `claude --model opus --effort low --allowedTools 'Bash(dbg *)' 'Bash(npx *)' 'Edit'`
2. Right, `code demo/sqlite-native` with `app.ts` open and its terminal panel showing.

## Take

| Beat | You | Claude | Editor |
| --- | --- | --- | --- |
| 0 | `npm run app` in the VS Code terminal | | stored `…993n`, retrieved `…992` |
| 1 | Click Claude, type: `id comes back wrong, I dunno how to setup a debugger in native code. Help me set up a breakpoint inside sqlite native code so I can observe what's wrong` | Rebuilds better-sqlite3 with debug symbols, launches under LLDB, breaks on `sqlite3_bind_int64`, `sqlite3_column_int64`, `sqlite3_column_double`, lists what it ran | Opens `sqlite3.c`, paused in `sqlite3_bind_int64`: `iValue = …993` |
| 2 | Click Continue, then Step Over | | Paused in `sqlite3_column_double`: `val = …992` |
| 3 | Click Claude, type: `it goes in as an int64 but val reads as a double, it should be a BigInt. fix it` | `dbg stop`, adds `db.defaultSafeIntegers();`, relaunches with the two read breakpoints | Paused in `sqlite3_column_int64` |
| 4 | Click Continue, then `npm run app` | | stored and retrieved both `…993n` |

`./reset.sh` between takes: it removes the fix and the debug build, so Claude's rebuild is real. `docs/demo-editor.gif`, at the top of the README, is a cut of one take (37 s).
