#!/bin/sh
# Back to the start of the take: no session, the bug back in app.ts, the prebuilt addon (no symbols).
cd "$(dirname "$0")" || exit 1
dbg stop >/dev/null 2>&1
sed -i '' '/defaultSafeIntegers/d' app.ts
rm -rf node_modules/better-sqlite3/build
node app.ts
