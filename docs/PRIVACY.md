# Privacy boundaries and retained data

## Parties and plaintext

- **SEGA/Aime and the selected game** receive the normal TLS sign-in/request.
- **Browser client** receives typed credentials, game HTML and cookies. TLS
  sessions originate in its WASM worker; cookies live in a worker-local jar.
  Password input is cleared immediately after submission. The worker terminates
  after accepted delivery, cancellation or pagehide. No localStorage/IndexedDB
  credential store, analytics SDK or external script is used on this page.
- **Ciphertext relay** can see client IP, destination host, timing, volume and
  TLS metadata. It forwards encrypted TLS records. Certificate verification
  happens inside the client WASM; the relay is not a TLS termination proxy.
- **Proof verifier** sees authenticated public request bytes, response framing,
  Friend Code, current rating, selected chart/difficulty/type/score/time, and a blinded SHA-256
  equality commitment to the complete hidden Cookie header. Set-Cookie values
  remain hidden. Password submission uses ordinary private TLS, outside the
  account, rating and score proofs.
- **Callback consumer** receives a signed result containing the disclosed Friend
  Code and score. The production Saltqueue service applies a keyed HMAC to the Friend Code before
  saving the immutable account association. Achievement percentage ranks first;
  authenticated DX score breaks maimai ties. Results that improve neither are rejected.
- **Native companion** uses a WebView and OS cookie storage for game sign-in.
  The WebView and platform control native cookie retention. Do not claim no device cookie persistence
  for the native app. Native login can load the game/provider's own resources.

## Same-tab recovery

After approval, a managed browser with recovery enabled seals the cookie jar,
selected detail URL, expiry, reauthentication count and random blinder with
AES-GCM and a fresh IV. The key derives from the launch ticket in the URL
fragment. The page stores one ciphertext and expiry in `sessionStorage`.
Neither the password, form fields, ticket nor game HTML go in this checkpoint.
It stays in memory if storage is blocked. No checkpoint is uploaded.

The browser clears the checkpoint on completion, cancellation, a newer tab's
sign-in claim or detected expiry. A suspended or closed page cannot run a
cleanup timer. On return, expired checkpoints are discarded. Browsers can
restore tabs or copy their initial storage when duplicating a tab. Anyone with
both the ticket and the ciphertext could decrypt the jar. Treat the device,
same-origin code, extensions and browser profile as trusted. Use the clear
login button on a shared device.

## Managed verification

Cloudflare serves the browser and relays encrypted game traffic. The gateway
also handles launch tickets, status responses and proof connections. Sign-in HTML
uses `no-store, no-transform` and a same-origin script policy. Only versioned
public assets are cached long term. Avoid logging ticket bodies, WebSocket
messages, signed responses or the contents of game pages.

The Render service verifies each proof in memory. It sends the accepted
fields and the blinded session binding to Supabase over an authenticated channel.
It has a separate compute key. The application signing key stays with the
issuer and the Supabase function in this flow. Render runs without a persistent
challenge directory or transcript receipts.

The Supabase Edge Function checks the launch ticket, proof reservations, shared
binding and challenge policy. Private Postgres rows contain a session ID, ticket
digest, expiry, relay counts, reservations, accepted proof parts and callback
state. Parts can include the raw Friend Code, current rating and selected play.
The signed callback also contains the ticket context. The database does not
store the original bearer ticket, SEGA password, cookies or private blinder.
Status responses omit the Friend Code. Callback errors retain only the allowed
no-improvement reason.

Delivery retries stop at the signed expiry (30 or 60 minutes). A scheduled job runs
every minute to delete expired rows, including completed and abandoned attempts.
If the scheduler is delayed, expired rows can remain until a successful run.
This cleanup does not erase accepted scores, account links, infrastructure logs
or backups. See the [managed deployment guide](PRODUCTION-MANAGED.md) for checks.

### Failure reports

Managed failure reports use the signed ticket for authorization. The private
failure table stores session ID, game and bracket, a sequence number, time,
error and step codes, elapsed time, relay count, browser family and version,
network category, online status and build ID. The browser currently sends zero
for the relay count. The copyable timeline stays local. No password, cookie,
page body, ticket or raw exception is stored in the table. A scheduled job
removes rows older than 30 days. A two-hour grace period for late failure
reports does not extend relay, proof or callback authorization.

### Parser diagnostics

The managed browser reports a category when a field cannot be read. This can
happen while checking recent plays, before the player approves an upload. The
native verifier also reports failures when reading authenticated play fields.
Reports use the current signed ticket for authorization. Browser reports include
a sequence number. Native reports use the existing proof ID and compute signature.
Replay markers expire with the verification row.

The private diagnostics table holds hourly counts grouped by the challenge game,
tier, chart type, processing stage, field, issue and a coarse page-format hint.
The last report time is rounded to the minute. These counts exclude identifiers,
tickets, page content, credentials, cookies, song names, scores, ratings, Friend
Codes and play times. An hourly job removes buckets after 30 days. Scheduler
delays and backup retention can extend that period. Reporting is best effort
and never supplies evidence for a score or changes eligibility.

## Standalone storage

`TLSN_CHALLENGE_DIR` contains attempt/relay counters, accepted account/rating/record parts,
blinded commitments, and authenticated callback envelopes. These include the
raw Friend Code, current rating and selected score fields, plus a signed ticket/user context.
They exclude plaintext passwords, plaintext cookies and the private blinder.
Pending callbacks survive restarts. A 409 `score_not_improved` becomes a terminal
rejection; arbitrary callback response bodies are not stored.

Optional `TLSN_RECEIPT_DIR` writes authenticated partial-transcript receipts.
Leave it unset unless required for a private audit. File permissions are 0600,
state-directory permissions 0700 on Unix. The container runs as UID 10001.
The challenge state directory has an automatic 72-hour retention window with
hourly cleanup; restart preserves recent pending callbacks. Operators must
separately restrict optional receipt files, logs and backups and define their
retention policy. Automatic challenge cleanup does not delete those artifacts.

## What this does not establish

Open source does not force a host to serve reviewed JavaScript. A malicious page
publisher, browser extension or compromised OS could read or transmit what the
user types. Builds/checksums and self-hosting make inspection possible; compare
served assets against a reviewed build before making a deployment-specific claim.
TLSNotary's protocol security and the source site's account model are dependencies.
The verifier/callback signing key remains trusted for challenge acceptance.

A suitable public statement is: **“Our intended verification protocol keeps your
SEGA password and session cookies on your device and sends them only to SEGA/game
servers over TLS. Our relay/verifier receives ciphertext and the game fields you
approve. You can inspect and build the client yourself.”** Do not replace this
with an unconditional statement that the page operator can never see credentials.

Rating eligibility discloses the current player rating from the game home
page or, for explicitly authorized maimai tickets, from the play detail page. The verifier keeps it with the signed callback result; the queue checks it
and stores only the monthly EXPERT qualification marker with an accepted EXPERT
score, rather than publishing the rating on the leaderboard.

The Saltqueue Worker derives the stored account identifier using HMAC-SHA256
with domain separation and its private app secret. Rotating that secret requires
an explicit account-link migration.
