#!/bin/sh
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
if [ -z "${HEADSCALE:-}" ] || [ -z "${TAILSCALED:-}" ] || [ -z "${TAILSCALE:-}" ]; then
  if [ "$(uname -sm)" != "Linux x86_64" ]; then
    echo "local-tailnet: set HEADSCALE, TAILSCALED and TAILSCALE, or run on Linux x86_64" >&2
    exit 1
  fi
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  trap 'exit 1' INT TERM HUP
  curl -fsSL --retry 3 --max-time 300 -o "$dir/headscale" https://github.com/juanfont/headscale/releases/download/v0.29.4/headscale_0.29.4_linux_amd64
  curl -fsSL --retry 3 --max-time 300 -o "$dir/tailscale.tgz" https://pkgs.tailscale.com/stable/tailscale_1.104.7_amd64.tgz
  (cd "$dir" && sha256sum -c -) <<'SUMS'
212ed0a884c0d3541e094c4bebbe94397df6f4e01bd3d7f059c520cb55e0d757  headscale
e56693ff74a64f2591b7e819c280635a100aae1ddfb0ef058fcd052b7cd8d16c  tailscale.tgz
SUMS
  chmod +x "$dir/headscale"
  tar -xzf "$dir/tailscale.tgz" -C "$dir" --strip-components=1
  HEADSCALE=$dir/headscale TAILSCALED=$dir/tailscaled TAILSCALE=$dir/tailscale
  export HEADSCALE TAILSCALED TAILSCALE
fi
node "$here/test/local-tailnet.mjs"
node "$here/test/cli.mjs"
node "$here/test/serve.mjs"
node "$here/test/control.mjs"
