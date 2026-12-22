# Browser prover

This package builds the installation-free MaiQueue client. Run the pinned build
and local demo from the repository root; see ../../README.md. It uses the
vendored patched WASM source, not a registry-supplied TLSNotary binary.

The private worker owns TLS, login cookies and the per-ticket equality blinder.
After sign-in the shared `../plugins/src/auto-record.ts` scans matching available
recent records, validates exact chart/month fields, chooses the highest score,
and reopens its detail request before proving. The user approves disclosure
without manually selecting a play. A non-improving result is terminal and states
that the saved best is unchanged.

The test script runs synthetic policy/selection fixtures, including malformed
URLs, complete-cookie hiding, framing, mismatched chart/month, unavailable plays,
stateful detail selection and tied-score ordering. It requires no real credentials.

See ../../docs/PRIVACY.md for the website-publisher trust boundary and the separate
native WebView cookie-retention behaviour. Browser sign-in supports SEGA ID/password
and X, Facebook or LINE (see `src/social.ts`); SEGA CAPTCHA/MFA need the companion. Safari/iPhone is untested.
