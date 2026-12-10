# Security and disclosure

This is an experimental integration built on TLSNotary alpha source. It has not
received an independent security audit. Successful local proofs/regression tests
are useful evidence of behaviour and do not establish the absence of bugs.

Do not disclose credentials, cookies, tickets, raw Friend Codes, receipts or other
personal data in public issues. Use GitHub's private vulnerability reporting for
this repository when available; otherwise contact the maintainer privately before
posting exploit details. No production signing key is included in this source.

Run `npm audit` and review Cargo dependencies before deployment. Browser/runtime,
WASM, verifier and native build-tool dependencies have different exposure. The
native Expo ecosystem is inherited and pinned for compatibility; an audit warning
is not waived by this project's MIT license or reproducible build checks. Exact
remaining advisories from extraction are recorded in docs/DEPENDENCIES.md.

Production should serve an inspected build over HTTPS with strict origins, keep
callback secrets/state private, enforce authenticated user/session policy and
quota limits, and avoid logging ticket fragments, credentials or game responses.
See docs/PRIVACY.md for the actual disclosure and retention boundary.
