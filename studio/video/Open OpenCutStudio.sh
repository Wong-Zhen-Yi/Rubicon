#!/bin/sh
set -eu
cd -- "$(dirname -- "$0")"
unset ELECTRON_RUN_AS_NODE

arch=$(uname -m)
case "$arch" in
  x86_64) suffix='' ;;
  aarch64) suffix='-arm64' ;;
  armv7l) suffix='-armv7l' ;;
  *) printf 'Unsupported Linux architecture: %s\n' "$arch" >&2; exit 1 ;;
esac

app="./release/gpu/linux${suffix}-unpacked/opencutstudio"
if [ -x "$app" ]; then
  exec "$app" "$@"
fi

printf 'Build the Linux package with npm ci and npm run package:electron, then open this launcher again.\n' >&2
exit 1
