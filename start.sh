#!/usr/bin/env sh
set -eu
launcher=$0
while [ -L "$launcher" ]; do
  target=$(readlink "$launcher")
  case "$target" in
    /*) launcher=$target ;;
    *) launcher=$(dirname "$launcher")/$target ;;
  esac
done
cd "$(dirname "$launcher")"
case "${1-}" in
  open) shift; exec npm run desktop -- "$@" ;;
  serve) shift; exec npm start -- "$@" ;;
  --*) exec npm start -- "$@" ;;
  *) exec npm run desktop ;;
esac
