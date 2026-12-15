#!/usr/bin/env bash
set -euo pipefail
BROWSER_PACKAGE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
VERIFICATION_REPO_DIR="$(cd "$BROWSER_PACKAGE_DIR/../.." && pwd -P)"
cd "$VERIFICATION_REPO_DIR/vendor/tlsn/crates/wasm"
export RUSTUP_TOOLCHAIN="${SALTQUEUE_WASM_TOOLCHAIN:-nightly-2026-11-26}"
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}"
if ! command -v wasm-pack >/dev/null 2>&1; then
  export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:$PATH"
fi
test "$(wasm-pack --version)" = "wasm-pack 0.15.1" || { echo "Install wasm-pack 0.15.1" >&2; exit 1; }
# Preserve the vendored target flags and normalize source paths in panic/location
# strings. CARGO_ENCODED_RUSTFLAGS replaces, rather than appends to, Cargo config.
wasm_flags=(
  '-Ctarget-feature=+atomics,+bulk-memory,+mutable-globals,+simd128'
  '-Clink-arg=--shared-memory'
  '-Clink-arg=--max-memory=4294967296'
  '-Clink-arg=--import-memory'
  '-Clink-arg=--export=__wasm_init_tls'
  '-Clink-arg=--export=__tls_size'
  '-Clink-arg=--export=__tls_align'
  '-Clink-arg=--export=__tls_base'
  '-Clink-arg=--export=__heap_base'
  '--cfg' 'getrandom_backend="wasm_js"'
  "--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"
  "--remap-path-prefix=${RUSTUP_HOME:-$HOME/.rustup}=/rustup"
  "--remap-path-prefix=$VERIFICATION_REPO_DIR=/source"
)
printf -v wasm_encoded_flags '%s\037' "${wasm_flags[@]}"
export CARGO_ENCODED_RUSTFLAGS="${wasm_encoded_flags%$'\037'}"
features=browser-prover
if [[ "${EXPERIMENTAL_MPC_V3:-0}" == 1 ]]; then
  features+=,experimental-mpc-v3
fi
wasm-pack build --profile wasm --target web --no-opt . --locked --no-default-features --features "$features"
