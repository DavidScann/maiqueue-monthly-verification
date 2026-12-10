#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
npm run build:browser
mkdir -p artifacts
node scripts/checksums.mjs > artifacts/browser-first.sha256
# Force a fresh final WASM compilation/link instead of reusing the first binary.
RUSTUP_TOOLCHAIN=nightly-2026-11-26 cargo clean --manifest-path vendor/tlsn/Cargo.toml --profile wasm --target wasm32-unknown-unknown -p tlsn-wasm
npm run build:browser
node scripts/checksums.mjs > artifacts/browser-second.sha256
cmp artifacts/browser-first.sha256 artifacts/browser-second.sha256
printf '%s\n' 'Browser artifact hashes match across two builds.'
