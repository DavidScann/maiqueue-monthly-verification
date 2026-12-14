# Application integration

The standalone verifier preserves the existing Saltqueue wire contract.
The queue frontend/backend and challenge catalog/durable projection stay in
DavidScann/saltqueue; the verifier/client build needs none of that checkout.
`demo/protocol.mjs` is a minimal independent reference consumer and is not a
production authenticated/durable queue backend.

An authenticated server issues a 30-minute or 60-minute HMAC ticket binding its user, exact
challenge, nonce/context, recipe version and exact callback URL:
`<origin>/api/challenge/tlsn/callback/<session UUID>`.
Ticket encoding is base64url(JSON) + `.` + hex HMAC-SHA256 of
`"saltqueue:tlsn:ticket:v1\n" + JSON`. Never put the signing key in the browser.
Open `<verifier>/challenge#ticket=...`; fragments keep tickets out of ordinary
request paths/referrers. Do not add ticket values to analytics or access logs.

The client privately finds its highest eligible available recent play, then
proves account, current rating, and record using the same complete Cookie header and
private per-ticket blinder. The server authenticates the exact hidden header
position, all other request bytes, source certificate/host, response framing,
Friend Code, exact chart, source date and score bounds. A caller cannot upload
pre-accepted proof parts. Standalone challenges require MPC. Managed Proxy-TLS requires explicit authorization at compute and Edge.

The result callback is `{payload: <JSON string>, signature: <hex HMAC>}` using
`"saltqueue:tlsn:result:v1\n" + payload`. Authenticate before parsing/trusting it.
Recheck session context/expiry/version/proof IDs/chart/month/account ownership.
Compare raw score inside the same durable transaction that updates the best.
For maimai, compare the authenticated `play.dxScore` integer string only when
achievement percentages tie. Store it as a number beside the raw achievement.
Return HTTP 409 `{"error":"score_not_improved"}` when neither value improves;
leave best/link/audit score unchanged and invalidate the ticket. Already accepted
callbacks remain idempotent. Return 5xx/429/408 only for temporary failures so the
verifier can retry delivery; permanent 4xx results are terminal.

Production uses the [managed gateway and Supabase](PRODUCTION-MANAGED.md).
For a standalone verifier, configure the following settings.

- `TLSN_REQUIRE_CHALLENGE=true`, `TLSN_SHARED_SECRET` (at least 32 random bytes).
- `SALTQUEUE_ORIGIN` and `TLSN_PUBLIC_URL`: exact HTTPS origins, no paths.
- `TLSN_CHALLENGE_DIR`: absolute private durable path, writable by UID 10001.
- `TLSN_BROWSER_ENABLED=true`, `TLSN_BROWSER_DIR=/app/browser` for browser use.
- HTTPS/WSS reverse proxy with WebSocket upgrades, COOP/COEP/CSP intact and
  compressed static Wasm transfer. Allow each authenticated proof socket to
  stay open for the 30-minute proof window plus time to deliver the result.
- Private state retention and backup policy. No public directory listing or
  receipt download endpoint. Keep the signing secret out of images/build arguments.

The verifier limits concurrent MPC sessions, proof attempts, ciphertext transfer,
connection lifetime and per-ticket relay connections. The scanner fetches at most
50 distinct candidate details, then restores the winning request for stateful
portals. Available-list selection is client-side convenience; source authenticity
and improvement enforcement remain server-side.

Authenticated proofs have a 30-minute deadline bounded by ticket expiry.
Five minutes without incoming proof data ends the attempt. The legacy control
socket gets a ping every 20 seconds during setup. These pings never reset the
proof timer. The browser retries only explicit busy refusals before admission,
waiting 2, 4, 8 and 16 seconds. An interrupted active MPC stream cannot resume.
Managed peers that negotiate `statusAckV1` close the control socket after registration. They verify the actual TLSN disclosures on the proof socket and confirm each role through the ticket status endpoint. A fresh attempt starts at the first missing role for the same binding.
After all required confirmations the browser releases the proof worker and retries
only the result check if the network drops. See the [browser measurements](REPRODUCIBILITY.md#browser-size-and-recovery)
for transfer sizes, test conditions and the remaining upload constraint.


The current maimai proof policy requires the DX-score source field. Rebuild
clients with the current handlers; the older Android preview release does not
disclose that field.

## Companion installation

The supported player flow uses browser verification with SEGA ID and password.
Social login is unsupported for now. The verification screens do not offer a
companion link or QR code.

For native development, `/companion#ticket=…` remains available. This page preserves the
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

## Verified rating eligibility (recipe 1.1.0)

The default submission requires three proofs for stable Friend Code, current
rating on the game’s own home page, and the selected score. All three must use
the same complete Cookie commitment and signed ticket. maimai’s numeric
`rating_block` and CHUNITHM’s `player_rating_num_block` digit image filenames
are authenticated; peak rating, browser-supplied values, missing fields and
ambiguous blocks are rejected. The signed result includes `play.rating` and
three distinct `proofIds`. Recipe 1.0.0 results cannot submit to the new Worker.

The managed two-proof variant requires a signed `recordRatingV1: true` on a
maimai ticket. The callback echoes that flag with exactly two distinct IDs in
account, record order. The record must authenticate both the current rating and
play. Reject a separate rating part. Old tickets, standalone clients, CHUNITHM
and the current Saltqueue consumer require three IDs. Enable issuance only when
the consumer checks the stored opt-in and signed result together. Confirm that
the detail block represents the signed-in player’s current rating before use.

MASTER is open at every current rating, including after a version rating reset.
EXPERT requires current rating below 15,200 (maimai) or 16.00 (CHUNITHM) for
the first accepted score. After a qualifying
EXPERT score has been accepted for a user/game/month, further EXPERT submissions
may continue above the cutoff through that month only. The Worker derives the
signed `expertContinuation` ticket flag from that exact challenge’s saved score,
never from a player request; it rechecks eligibility inside the score transaction.
The qualification marker is included in the same private journal as the score,
so it survives recovery and expires naturally with the monthly challenge ID.
A new month needs a new below-cutoff qualifying score. Rating is still proved
on every submission. The experimental native companion has not been updated
for this recipe and remains unsupported.

## Audit hardening

Relay registration has a separate 32-socket, 3-second pre-authentication limit;
the 8 active relay slots are acquired only after validating the signed ticket
and allowed game host. The managed gateway sets isolation, no-referrer,
nosniff and CSP headers on HTTP responses. Only versioned assets are reusable.
HTML uses `no-store, no-transform`. Launch scripts are external same-origin assets and
`script-src` has no `unsafe-inline`. The server sends no permissive CORS headers.

CHUNITHM play dates must be disclosed with their `play_datalist_date` wrapper;
a bare timestamp elsewhere cannot satisfy the proof. The scanner uses the same
wrapper, and unrelated timestamps do not make an eligible play ambiguous.
The maimai completion screen includes both achievement and DX score.

Worker account keys use HMAC-SHA256 over a domain-separated game/account value,
keyed by its private app secret. A production deployment with old SHA-256 links
needs a deliberate migration before changing schemes. Inspect deployed state
before assuming a disabled pre-launch installation has no old links. Secret
rotation also needs an account-link migration. No secret is stored in event
payloads.

Player launches share a 10/day and 50/month limit across games and tiers, in
addition to the global cap. Pending sessions resume without another charge.
Daily resets follow Vietnam time; counts are journaled with the reservation.
Managed verification rows expire with the ticket and are cleaned up every minute.
Standalone files expire after 72 hours with hourly cleanup. DO session and active
pointer cleanup uses bounded pages and persisted cursors, preserving newer
active pointers.

## SEGA availability

The browser checks each private response for maintenance redirect paths,
maintenance page headings (including HTTP 200 responses), and non-success HTTP
statuses. It reports transport failures as temporary unavailability without
claiming a planned maintenance schedule. These checks cover login, rating,
recent plays, detail selection and proof response handling. A recognized outage
stops the scan/proof with a retry-later message rather than asking the player to
replay the song or reporting an invalid rating. Ordinary maintenance news on a
normal page does not block verification. Authentication redirects during a proof
retain their expired-login message.

Availability checks only stop work: they never relax authenticated source,
account binding, rating, chart or month-window checks. No daily start/end times
are assumed, and public login availability does not prove signed-in game record
availability. A live public CHUNITHM response at 02:13 Vietnam time on
2026-12-12 returned HTTP 503 and `<h2 id="page_title">Under maintenance</h2>`;
the current checker recognized it and showed the intended maintenance message.
That page lists Vietnam maintenance as 02:00–05:00. This observation does not
establish maimai's schedule, and no schedule is used to disable verification.
