#!/usr/bin/env bash
# Rebuilds web/vendor/three.js and web/vendor/draco/ from a pinned three.js release, for the 3D model viewer.
# Run it after changing scripts/three/entry.js or THREE_VERSION. Needs Node and npm; the app itself needs neither
# at runtime, and nothing is loaded from the internet by the viewer.
set -euo pipefail
THREE_VERSION=0.187.0
ESBUILD_VERSION=0.25.12
here="$(cd "$(dirname "$0")" && pwd)"
web="$here/../../web/vendor"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

cd "$work"
npm init -y >/dev/null
npm install --silent --no-audit --no-fund "three@$THREE_VERSION" "esbuild@$ESBUILD_VERSION"
cp "$here/entry.js" entry.js
npx esbuild entry.js --bundle --format=esm --minify --legal-comments=eof --outfile="$web/three.js"
mkdir -p "$web/draco"
cp node_modules/three/examples/jsm/libs/draco/draco_wasm_wrapper.js node_modules/three/examples/jsm/libs/draco/draco_decoder.wasm "$web/draco/"
cp node_modules/three/LICENSE "$web/three.LICENSE.txt"
echo "three.js $THREE_VERSION bundled into web/vendor/three.js"
