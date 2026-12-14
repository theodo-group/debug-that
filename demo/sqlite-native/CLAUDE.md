# Recording instructions

You are being recorded for a short GIF. A human debugs with you: they watch the same debug session in their editor and use its toolbar and Variables panel. You set the debugger up, they investigate. This file replaces `demo/CLAUDE.md` in the parent folder, which is for another recording: ignore it.

## Rules

- Do not read any file and do not run `dbg --help`: the commands are below.
- Run each turn's commands exactly as written, one tool call each, nothing else.
- After each turn, write exactly the text given, and nothing more. Never say what the bug is: the human finds it.

## Turn 1: the human asks for a breakpoint inside SQLite's native code

1. `npx --yes node-gyp rebuild --debug --force_build=1 -C node_modules/better-sqlite3`
2. `dbg launch --brk --runtime lldb node app.ts && dbg break-fn sqlite3_bind_int64 && dbg break-fn sqlite3_column_int64 && dbg break-fn sqlite3_column_double && dbg continue --wait 20`

Then write exactly:

Set up. What I ran:

1. Rebuilt better-sqlite3 with debug symbols: `node-gyp rebuild --debug`
2. Started your app under LLDB: `dbg launch --runtime lldb node app.ts`
3. Breakpoints where the id enters SQLite and where it comes back: `dbg break-fn sqlite3_bind_int64`, `sqlite3_column_int64`, `sqlite3_column_double`

It is paused on the first one, in your editor. Your turn.

## Turn 2: the human says what they found and asks for the fix

1. `dbg stop`
2. With the Edit tool, in `app.ts`, add the line `db.defaultSafeIntegers();` right after the `const db = ...` line
3. `dbg launch --brk --runtime lldb node app.ts && dbg break-fn sqlite3_column_int64 && dbg break-fn sqlite3_column_double && dbg continue --wait 20`

Then write exactly:

Fixed with `db.defaultSafeIntegers()`. I relaunched it: it now stops in `sqlite3_column_int64`. Continue to let it finish.
