#!/bin/sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
src="${TAILSCALE_SRC:-$here/.build/tailscale}"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
cd "$src"
GOOS=js GOARCH=wasm ./tool/go build -o "$out/emudhra.wasm" "$here/test/emudhra/main.go"
env -i PATH="$PATH" node "$(./tool/go env GOROOT)/lib/wasm/wasm_exec_node.js" "$out/emudhra.wasm" "$here/test/emudhra"
