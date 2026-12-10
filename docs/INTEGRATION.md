# Application integration

The standalone verifier preserves the existing Saltqueue wire contract.
The queue frontend/backend and challenge catalog/durable projection stay in
DavidScann/saltqueue; the verifier/client build needs none of that checkout.
`demo/protocol.mjs` is a minimal independent reference consumer and is not a
production authenticated/durable queue backend.

An authenticated server issues a 30-minute HMAC ticket binding its user, exact
challenge, nonce/context, recipe version and exact callback URL:
`<origin>/api/challenge/tlsn/callback/<session UUID>`.
Ticket encoding is base64url(JSON) + `.` + hex HMAC-SHA256 of
`"saltqueue:tlsn:ticket:v1\n" + JSON`. Never put the signing key in the browser.
Open `<verifier>/challenge#ticket=...`; fragments keep tickets out of ordinary
request paths/referrers. Do not add ticket values to analytics or access logs.

The client privately finds its highest eligible available recent play, then
proves account and record over MPC-TLS with the same complete Cookie header and
private per-ticket blinder. The server authenticates the exact hidden header
position, all other request bytes, source certificate/host, response framing,
Friend Code, exact chart, source date and score bounds. A caller cannot upload
pre-accepted proof parts. Proxy proof mode is rejected in challenge mode.

The result callback is `{payload: <JSON string>, signature: <hex HMAC>}` using
`"saltqueue:tlsn:result:v1\n" + payload`. Authenticate before parsing/trusting it.
Recheck session context/expiry/version/proof IDs/chart/month/account ownership.
Compare raw score inside the same durable transaction that updates the best.
Return HTTP 409 `{"error":"score_not_improved"}` for equal/lower scores;
leave best/link/audit score unchanged and invalidate the ticket. Already accepted
callbacks remain idempotent. Return 5xx/429/408 only for temporary failures so the
verifier can retry delivery; permanent 4xx results are terminal.

Production verifier configuration:

- `TLSN_REQUIRE_CHALLENGE=true`, `TLSN_SHARED_SECRET` (at least 32 random bytes).
- `SALTQUEUE_ORIGIN` and `TLSN_PUBLIC_URL`: exact HTTPS origins, no paths.
- `TLSN_CHALLENGE_DIR`: absolute private durable path, writable by UID 10001.
- `TLSN_BROWSER_ENABLED=true`, `TLSN_BROWSER_DIR=/app/browser` for browser use.
- HTTPS/WSS reverse proxy, WebSocket upgrades, COOP/COEP/CSP intact, suitable proof
  request timeouts (at least 180 seconds), compressed static WASM transfer.
- Private state retention and backup policy. No public directory listing or
  receipt download endpoint. Keep the signing secret out of images/build arguments.

The verifier limits concurrent MPC sessions, proof attempts, ciphertext transfer,
connection lifetime and per-ticket relay connections. The scanner fetches at most
50 distinct candidate details, then restores the winning request for stateful
portals. Available-list selection is client-side convenience; source authenticity
and improvement enforcement remain server-side.


## Companion installation

The browser's companion link opens `/companion#ticket=…`. This page preserves the
challenge ticket locally, offers an explicit installed-app launch, and shows
configured installation destinations. It does not guess whether an app is
installed or send challenge tickets to a download host. Install the app, return
to the same tab, and press Open; an expired ticket needs a fresh maiqueue launch.

Set `TLSN_ANDROID_DOWNLOAD_URL` to an exact HTTPS release APK and
`TLSN_ANDROID_SHA256` to that artifact's SHA-256. Both are required to show a
Download button. Set `TLSN_IOS_INSTALL_URL` only to an actual App Store or
TestFlight listing. Unconfigured platforms clearly say they are not released.
No App Clip is claimed: it needs a separate Apple target, compliant networking,
size verification, signing, review and an App Store Connect experience.
