#!/bin/sh
# Installs better-sqlite3 and compiles it, with the SQLite it bundles, as a debug build:
# the C and C++ sources then show in the debugger.
cd "$(dirname "$0")" || exit 1
npm install --ignore-scripts

