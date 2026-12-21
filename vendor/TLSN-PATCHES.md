# Vendored protocol changes

Upstream `tlsnotary/tlsn` commit
`47aee45b53e06648c1b2ad3689b367b8c923fdec` (alpha.15).

The complete source is in tlsn/. UPSTREAM.json records the before/after hashes;
PATCHES.diff contains the exact changes from upstream. Local changes include:

- Multiplexer stream budget 512 → 4096 for real game transcripts.
- Underlying MPC peer error diagnostics and orderly verifier shutdown.
- Shared private-blinder reveal API for binding both complete hidden Cookie headers.
- Certificate-validated private HTTPS inside browser WASM for sign-in/browsing.
- WASM exported API and lockfile dependencies needed by those additions.
- Lossless compact circuit packing and reusable private HTTPS connections in the browser build.
- A 300 s MPC-TLS handshake clock-skew limit in the native follower.

Client and verifier build against the same source. Certificate checks, MPC-TLS
and authenticated transcript policy remain enabled. These patches are this fork's
responsibility and are not represented as an upstream audited release.
