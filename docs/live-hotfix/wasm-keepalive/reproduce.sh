#!/usr/bin/env bash
# Reproduce the browser-only module in an empty directory, independent of
# other vendor, prover and packaging changes on the current branch.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO="$(cd "$HERE/../../.." && pwd -P)"
PIN=0700c1c5aa5923ab40aec22d3b76b62fc664e27f
TREE=1357c09c71f79685e282160229ffb74aa817117b
if [[ $# != 1 || -z "$1" ]]; then
  echo 'Usage: bash reproduce.sh --check-sources | NEW_OUTPUT_DIR' >&2
  exit 2
fi
if [[ "$(git -C "$REPO" rev-parse "$PIN:vendor/tlsn")" != "$TREE" ]]; then
  echo "The pinned TLSN tree is missing. Fetch the full Git history through $PIN." >&2
  exit 1
fi
if [[ $1 == --check-sources ]]; then
  OUT="$(mktemp -d)"
  trap 'rm -rf -- "$OUT"' EXIT
else
  mkdir -- "$1"
  OUT="$(cd -- "$1" && pwd -P)"
fi
cd "$OUT"
git -C "$REPO" archive "$PIN" LICENSE LICENSES/Apache-2.0.txt NOTICE.md packages/browser/copy-wasm.mjs | tar -xf -
mkdir -p vendor/tlsn
git -C "$REPO" archive "$TREE" | tar -xf - -C vendor/tlsn
patch -p1 -F0 --batch < "$HERE/sources.patch"
sha256sum --check "$HERE/sources.sha256"
if [[ $1 == --check-sources ]]; then exit 0; fi
if [[ "$(node --version)" != v26.13.1 || ! -d "$REPO/node_modules/binaryen" ]]; then
  echo 'Prepare the repository with Node 26.13.1 and npm ci before building.' >&2
  exit 1
fi
ln -s "$REPO/node_modules" node_modules
BUILD_DIR="$OUT/.wasm-build"
mkdir "$BUILD_DIR"
mv vendor "$BUILD_DIR/"
cd "$BUILD_DIR/vendor/tlsn/crates/wasm"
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
  "--remap-path-prefix=$BUILD_DIR=/source"
)
printf -v wasm_encoded_flags '%s\037' "${wasm_flags[@]}"
export CARGO_ENCODED_RUSTFLAGS="${wasm_encoded_flags%$'\037'}"
wasm-pack build --profile wasm --target web --no-opt . --locked --no-default-features --features browser-prover
cd "$OUT"
node packages/browser/copy-wasm.mjs
node "$HERE/verify.mjs" packages/browser
