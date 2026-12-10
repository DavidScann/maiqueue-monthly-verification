#!/usr/bin/env bash
set -euo pipefail
BROWSER_PACKAGE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$BROWSER_PACKAGE_DIR/../../vendor/tlsn/crates/wasm"
# This dated nightly plus the vendored lockfile defines the tested WASM build.
export RUSTUP_TOOLCHAIN="${SALTQUEUE_WASM_TOOLCHAIN:-nightly-2026-11-26}"
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}"
if ! command -v wasm-pack >/dev/null 2>&1; then
  export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:$PATH"
fi
test "$(wasm-pack --version)" = "wasm-pack 0.15.1" || { echo "Install wasm-pack 0.15.1" >&2; exit 1; }
wasm-pack build --profile wasm --target web --no-opt . --locked
