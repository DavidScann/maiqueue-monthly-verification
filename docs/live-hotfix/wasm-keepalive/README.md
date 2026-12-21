# Reproduce the private HTTPS keep-alive browser module

This release uses the browser prover from Git commit `0700c1c5aa5923ab40aec22d3b76b62fc664e27f` with the [source changes](sources.patch) in this directory. Its `vendor/tlsn` tree is `1357c09c71f79685e282160229ffb74aa817117b`. Use a full Git clone. The script exports the pinned sources into a new directory and leaves the checkout’s Rust sources untouched. The native service has its own build and release.

## Verify the source without compiling

Run from the repository root with Bash, Git, tar, patch and sha256sum. This applies the source patch with zero fuzz and checks all 14 changed files against [their hashes](sources.sha256). It uses a temporary directory and does not require the Rust toolchain.

```sh
bash docs/live-hotfix/wasm-keepalive/reproduce.sh --check-sources
```

## Build the module

Use Linux, Clang, Node 26.13.1, npm 12.2.3, wasm-pack 0.15.1 and Rust nightly-2026-11-26 with rust-src and the wasm32-unknown-unknown target. The repository lockfile supplies Binaryen 132.0.0 and esbuild 0.27.7. Use a fresh output path. The directory remains available for inspection after the build.

```sh
npm ci
rustup toolchain install nightly-2026-11-26 --component rust-src --target wasm32-unknown-unknown
cargo install wasm-pack --locked --version 0.15.1
output="$(mktemp -d)/build"
bash docs/live-hotfix/wasm-keepalive/reproduce.sh "$output"
```

Use the generated `packages/browser/.wasm-manifest.json` and `packages/browser/public/` in that output directory together with the matching browser release. The release worker calls the new `PrivateHttps` API. Mixing the loader or manifest across releases breaks initialization.

The script checks the loader, each of the 16 parts, compressed variants and the complete decoded module. To repeat that check independently, run the following command.

```sh
node docs/live-hotfix/wasm-keepalive/verify.mjs "$output/packages/browser"
```

Expected package `cb7b69087a5bce56`, SHA-256 `6e6bd0cd9e96f62ba80a2c0ca8aec2c6ce5a75fd4a0ff1aa50d14d5155650d95`.
