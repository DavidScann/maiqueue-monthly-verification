# Reproducing and comparing builds

1. Check out an exact Git commit and inspect NOTICE.md and UPSTREAM.json.
2. Use the pinned Node/npm/Rust/nightly/wasm-pack versions from README. Run
   `npm ci --ignore-scripts` and Cargo builds with `--locked`. WASM's script
   requires wasm-pack 0.15.1 and disables optional wasm-opt processing so an
   implicitly downloaded optimizer cannot change the output.
3. `npm run build:deps && npm test && npm run typecheck && npm run test:verifier`.
4. `bash scripts/reproduce-web.sh` produces two complete web builds and compares
   sorted per-file SHA-256 hashes under gitignored `artifacts/`. The final WASM
   crate is cleaned between builds so the comparison recompiles and links it.
5. `node scripts/checksums.mjs` prints the final browser artifact manifest. Compare
   it with a separately built, reviewed commit and with the exact served files.

The Dockerfile builds WASM and verifier from source, then packages the page in a
non-root container. Every base image is pinned by digest. npm dependencies use
integrity hashes; Cargo Git dependencies resolve to full revisions in lockfiles.
No generated WASM/native binary from the prototype is checked in.

The WASM build remaps checkout, Cargo and Rustup paths to canonical prefixes;
otherwise compiler location/panic strings embed machine-specific directories.
The canonical container supplies Debian Clang; a native host using another
Clang version can still produce different compiled C code. Use the pinned
container when comparing across machines.

This is source/build reproducibility, not a promise that every container layer or
native APK is bit-identical across every host. Debian package installation,
platform/system libraries, archive/signing timestamps, Android tooling, native
signing keys and CPU architecture can affect those outputs. CI verifies repeated
browser asset hashes in one controlled build environment; independent cross-host
reproduction is a further check. The release manifest identifies the exact source
commit and tool versions. A checksum file from the same host does not itself prove
that host is trustworthy.

`vendor/tlsn/PATCHES.diff` can be applied to the stated upstream commit, and
`vendor/tlsn/UPSTREAM.json` records before/after SHA-256 hashes for modified/new
files. Modifications cover transport capacity/shutdown, diagnostic errors,
blinded-cookie proof binding, private HTTPS WASM, and WASM bindings/dependencies.
