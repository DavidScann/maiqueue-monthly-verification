#!/usr/bin/env bash
# Reproduce the deployed browser independently of the experimental WIP prover.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
base=2ba63ec39e0d592f4758fb523c0d5188ce6cfd35
wasm_dir=$(realpath "${1:?Pass the directory containing the pinned .wasm-manifest.json and public tree}")
node docs/live-hotfix/wasm-keepalive/verify.mjs "$wasm_dir"
mkdir -p artifacts
stage=$(mktemp -d "$root/artifacts/build-managed.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
git archive "$base" package.json packages/browser packages/plugins/src servers/verifier/src/challenge.html servers/verifier/src/launcher.js | tar -xf - -C "$stage"
(
  cd "$stage"
  patch --batch -p1 -F0 < "$root/docs/live-hotfix/managed-browser.patch"
  cp -R "$wasm_dir/public" "$wasm_dir/.wasm-manifest.json" packages/browser/
  cd packages/browser
  "$root/node_modules/.bin/tsc" --noEmit
  "$root/node_modules/.bin/vitest" run
  "$root/node_modules/.bin/vite" build
)
node gateway/build.mjs --managed "$stage"
