# Audit map

Start with the active browser entry, not an upstream demo:

1. `packages/browser/src/main.ts`: credentials sent through worker RPC, password
   input clearing, inert HTML parsing, automatic selection, consent, signed-result
   status and worker lifetime. No telemetry or credential storage API.
2. `packages/browser/src/prover.worker.ts`: allowed login submission, worker-local
   CookieJar, private TLS relay and three MPC requests. All proofs use one canonical
   private Cookie header and one per-ticket random blinder.
3. `vendor/tlsn/crates/wasm/src/private_http.rs`: certificate-validated ordinary TLS
   inside WASM; hostname/header checks and bounded response. No trust-root override.
4. `packages/browser/src/policy.ts`: host/redirect policy and authenticated framing
   disclosure. `auto-record.ts`: exact chart/month/score filtering and highest
   available selection, including restoring a stateful detail request.
5. `servers/verifier/src/browser.rs`: signed-ticket destination allowlist and
   bounded ciphertext relay; no plaintext HTTP parser for relayed login traffic.
6. `servers/verifier/src/challenge.rs`: ticket/result HMAC separation, exact request
   binding, blinded cookie equality, source field policy and durable callback.
7. `servers/verifier/src/main.rs` and `verifier.rs`: challenge-mode MPC gate,
   authenticated transcript acceptance and optional private receipts.
8. `demo/protocol.mjs` and production Saltqueue ChallengeService: independent
   callback validation, immutable account ownership, atomic strict improvement.
9. `app/mobile/components/tlsn/PluginWebView.tsx`, `PluginScreen.tsx`, native bindings
   and `packages/tlsn-mobile/src/binding.rs`: native device cookie boundary,
   automatic scanner and private proof ranges. Native WebView storage differs
   from browser memory-only cookies; see PRIVACY.md.

Tests use synthetic data and public upstream fixtures. The real-account capture,
recordings, tickets, callbacks and proof receipts are excluded from this repo.
`npm run audit:source` checks the exact tracked/unignored publication file set for
common credential/artifact patterns. That bounded scanner supplements review;
it is not a general secret-detection/security proof. Do not add real account data
to tests, issues, screenshots or CI logs.
