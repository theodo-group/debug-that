#!/bin/sh
# Installs debug-that the way a user without Bun gets it, and runs it.
#
#   sh scripts/smoke-binary.sh            builds this machine's binary first
#   sh scripts/smoke-binary.sh --no-build uses the packages already under npm/
#
# Packs npm/debug-that and npm/<os>-<arch> (see build.ts), installs the
# tarballs with npm into a temporary prefix, then runs dbg through its
# launcher on a PATH that has node but no bun: --version, --help, and a
# session on a Node.js program. Then the launcher's ways out when the binary
# is not installed: the bundle when bun is there, an error when it is not.
#
# Needs bun (to build), npm and node. Uses the dbg session "binsmoke".
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

case $(uname -s) in Darwin) os=darwin ;; *) os=linux ;; esac
case $(uname -m) in arm64 | aarch64) arch=arm64 ;; *) arch=x64 ;; esac
platform=$os-$arch
version=$(node -p "require('./package.json').version")
session=binsmoke

if [ "${1:-}" != "--no-build" ]; then
	bun run build.ts --binaries=host
fi

tmp=$(mktemp -d)
bunless=
cleanup() {
	if [ -n "$bunless" ]; then
		env PATH="$bunless" dbg --session $session stop >/dev/null 2>&1 || true
	fi
	rm -rf "$tmp"
}
trap cleanup EXIT

step() { printf '\n== %s\n' "$*"; }
fail() {
	printf 'FAILED: %s\n' "$*" >&2
	exit 1
}
# expect <text> <PATH> <command...>: the command, found on that PATH, succeeds and prints <text>
expect() {
	text=$1
	path=$2
	shift 2
	echo "\$ $*"
	out=$(env PATH="$path" "$@" 2>&1) || fail "$* exited $?: $out"
	echo "$out"
	case $out in *"$text"*) ;; *) fail "expected \"$text\" in the output of: $*" ;; esac
}

step "Pack"
mkdir "$tmp/tarballs"
(cd npm/debug-that && npm pack --silent --pack-destination "$tmp/tarballs" >/dev/null)
(cd "npm/$platform" && npm pack --silent --pack-destination "$tmp/tarballs" >/dev/null)
main_tgz=$tmp/tarballs/debug-that-$version.tgz
platform_tgz=$tmp/tarballs/debug-that-$platform-$version.tgz
for file in "npm/$platform/bin/dbg" "$main_tgz" "$platform_tgz"; do
	echo "$(basename "$file")  $(($(wc -c <"$file") / 1024)) KB"
done

# A PATH for dbg with node, without bun
mkdir "$tmp/node-only" "$tmp/node-and-bun"
ln -s "$(command -v node)" "$tmp/node-only/node"
ln -s "$(command -v node)" "$tmp/node-and-bun/node"
ln -s "$(command -v bun)" "$tmp/node-and-bun/bun"
system=/usr/bin:/bin

# The platform package comes from its tarball. Once this version is published,
# npm also installs the registry's copy inside debug-that, --omit=optional or
# not: it goes, so that what runs is the binary built here.
step "Install debug-that and debug-that-$platform with npm"
npm install --global --prefix "$tmp/full" --omit=optional --no-audit --no-fund --loglevel=error \
	"$main_tgz" "$platform_tgz"
rm -rf "$tmp/full/lib/node_modules/debug-that/node_modules"
bunless=$tmp/full/bin:$tmp/node-only:$system
if env PATH="$bunless" sh -c 'command -v bun' >/dev/null 2>&1; then
	fail "bun is still on the PATH meant to have none: $bunless"
fi
ls -l "$tmp/full/bin"

step "The binary, without bun on the PATH"
expect "dbg $version" "$bunless" dbg --version
expect "dbg $version" "$bunless" debug-that --version
# Exits 1, as dbg without a command does
echo "\$ dbg --help"
help=$(env PATH="$bunless" dbg --help 2>&1) || true
echo "$help" | head -n 3
case $help in *"Usage: dbg"*launch*) ;; *) fail "dbg --help does not list the commands" ;; esac

step "A session, without bun on the PATH"
expect "Paused" "$bunless" dbg --session $session launch --brk node tests/fixtures/js/simple-app.js
expect "simple-app.js" "$bunless" dbg --session $session state
expect "stopped" "$bunless" dbg --session $session stop

step "The binary nested in debug-that/node_modules"
mkdir -p "$tmp/nested/debug-that/node_modules/debug-that-$platform" "$tmp/nested/bin"
tar xzf "$main_tgz" -C "$tmp/nested/debug-that" --strip-components 1
tar xzf "$platform_tgz" -C "$tmp/nested/debug-that/node_modules/debug-that-$platform" --strip-components 1
ln -s ../debug-that/bin/dbg "$tmp/nested/bin/dbg"
expect "dbg $version" "$tmp/nested/bin:$tmp/node-only:$system" dbg --version

step "No binary installed, bun on the PATH: the bundle"
npm install --global --prefix "$tmp/bundle" --omit=optional --no-audit --no-fund --loglevel=error "$main_tgz"
rm -rf "$tmp/bundle/lib/node_modules/debug-that/node_modules"
if [ -n "$(find "$tmp/bundle/lib/node_modules" -name "debug-that-$platform" -print -quit)" ]; then
	fail "debug-that-$platform got installed, this would not test the fallback"
fi
expect "dbg $version" "$tmp/bundle/bin:$tmp/node-and-bun:$system" dbg --version

step "No binary installed, no bun: an error that says what to do"
echo "\$ dbg --version"
status=0
out=$(env PATH="$tmp/bundle/bin:$tmp/node-only:$system" dbg --version 2>&1) || status=$?
echo "$out"
[ "$status" -eq 1 ] || fail "expected exit code 1, got $status"
case $out in *"debug-that-$platform"*"install Bun"*) ;; *) fail "the error names neither the package nor Bun" ;; esac

printf '\nOK: debug-that %s runs from its %s binary without Bun\n' "$version" "$platform"
