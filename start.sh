#!/usr/bin/env sh
# Starts Rubicon on Linux (or macOS).
launcher=$0
while [ -L "$launcher" ]; do
  target=$(readlink "$launcher") || exit 1
  case "$target" in
    /*) launcher=$target ;;
    *) launcher=$(dirname "$launcher")/$target ;;
  esac
done
cd "$(dirname "$launcher")" || exit 1
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 24 ? 1 : 0)' >/dev/null 2>&1; then
  echo "Rubicon requires Node.js 24 or newer. Download it from https://nodejs.org." >&2
  exit 1
fi

if [ "${1-}" = open ] || [ "$(basename "$0")" = rubicon ]; then
  exec node src/detach.ts "$@"
fi
exec node src/main.ts "$@"
