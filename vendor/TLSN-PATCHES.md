# Vendored protocol changes

Upstream `tlsnotary/tlsn` commit
`47aee45b53e06648c1b2ad3689b367b8c923fdec` (alpha.15).

The vendored source is in `tlsn/`. `UPSTREAM.json` records the SHA-256 hashes
before and after applying `PATCHES.diff`. A null upstream hash marks a new file.
Apply the patch with `patch -p1` from the root of the pinned upstream source.

- Multiplexer stream budget 512 → 4096 for real game transcripts.
- Underlying MPC peer error diagnostics and orderly verifier shutdown.
- The shared private blinder binds the complete hidden Cookie header across
  account, rating and score proofs.
- Sign-in and browsing use certificate-validated HTTPS inside browser WASM.
  The host allowlist checks the full authority of the URI passed to Hyper.
- The `browser-prover` build with default features disabled requires MPC and
  omits the verifier, generic reveal handlers, logging subscriber and BLAKE3
  circuits. It keeps the blinded SHA-256 reveal API and Rayon workers.
- The WASM build uses size optimization and losslessly packs the pinned MPZ
  circuits. The build compares every unpacked circuit byte for byte with its
  original serialization. Native builds use the upstream circuit data.
- The WASM I/O adapter accepts synchronous writes and waits for asynchronous
  writes to finish before writing again, flushing or closing the stream.
- The optional `CompactV2` setting preserves the existing wire values of
  `Bandwidth` and `Latency`. Both peers must agree on the setting. The browser
  checks the registration response and the versioned Wasm export first.
  `BoundedGhash` alone is a benchmark control that managed verification rejects.
- In this profile, the two GHASH tables cover the negotiated online byte
  limits, including TLS overhead. Each reserves one associated-data block and
  one length block, rounding up to an even number of powers. An oversized
  input fails before the table lookup. Deferred response authentication and
  the full received-byte limit are unchanged.
- The reduced PRF already makes its inner digest public to both peers.
  Each side expands that digest locally using only gates whose inputs are
  public. The circuit still processes every gate depending on the secret
  outer state. Tests compare the result with RustCrypto and the original MPZ
  circuit. This optimization changes preprocessing and needs protocol review.

Client and verifier build against the same source. Certificate checks, MPC-TLS
and authenticated transcript policy remain enabled. These patches are this fork's
responsibility and are not represented as an upstream audited release.
