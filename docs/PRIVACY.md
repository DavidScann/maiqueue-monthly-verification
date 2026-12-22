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
- **MPC verifier** sees authenticated public request bytes, response framing,
  Friend Code, current rating, selected chart/difficulty/type/score/time, and a blinded SHA-256
  equality commitment to the complete hidden Cookie header. Set-Cookie values
  remain hidden. Password submission uses ordinary private TLS, outside the
  three account/rating/score proof transcripts.
- **Callback consumer** receives a signed result containing the disclosed Friend
  Code and score. The production Saltqueue service applies a keyed HMAC to the Friend Code before
  saving the immutable account association. Achievement percentage ranks first;
  authenticated DX score breaks maimai ties. Results that improve neither are rejected.
- **Native companion** uses a WebView and OS cookie storage for game sign-in.
  The WebView and platform control native cookie retention. Native login can load the game/provider's own resources.

## Social sign-in

The browser worker starts the X, Facebook or LINE sign-in in its own SEGA session
and shows the provider's link. The player signs in on the provider's site in a
separate tab, so the verifier never receives the provider password or cookies.
SEGA's callback page opens in that tab without the worker's session. The player
copies its address back. The page reads the clipboard only when the player taps
**paste and continue**. The page passes it to the worker, which sends the
one-time code to SEGA over the same private TLS as a password. The address is
cleared from the field and is not stored, logged or included in failure reports.

Anyone holding an unused callback address could sign in to that player's game
account. SEGA sends no per-attempt `state` for LINE or Facebook, so the verifier
cannot tell whose sign-in an address came from. Players should only paste an
address they opened themselves and never share one.

## Managed verification

### Same-tab recovery

After selecting a play, the managed verifier can save one encrypted entry in
this tab's session storage. It contains the selected game's cookies, play
selector and displayed summary. It excludes the password, login-host cookies,
proof secrets and game pages. The worker uses AES-GCM with a key derived from
the current signed ticket and checks the ticket expiry. Anyone with both the
ticket and the stored entry, including code running on this origin, could read
it. Keep verification links private.

A reload consumes the entry, checks the game session, rating and selected play
again and asks for approval. A rescan, cancellation, superseding verification
or completion of the proofs clears the entry. A timer also clears it at ticket
expiry while the page is running. Suspended or restored tabs may retain the
encrypted bytes longer. Expired tickets cannot resume. Use **clear login and
leave** on shared devices. A lost game session can require signing in again.

### Managed services

Cloudflare serves the browser and forwards encrypted game connections to the Render relay. The gateway
also handles launch tickets, status responses and proof connections. Sign-in HTML
uses `no-store, no-transform` and a same-origin script policy. Only versioned
public assets are cached long term. Avoid logging ticket bodies, WebSocket
messages, signed responses or the contents of game pages.

The Render service verifies each MPC-TLS proof in memory. It sends the accepted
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

Delivery retries stop at the end of the 30-minute ticket. A scheduled job runs
every minute to delete expired rows, including completed and abandoned attempts.
If the scheduler is delayed, expired rows can remain until a successful run.
This cleanup does not erase accepted scores, account links, infrastructure logs
or backups. See the [managed deployment guide](PRODUCTION-MANAGED.md) for checks.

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

Rating eligibility also discloses the current player rating from the game home
page. The verifier keeps it with the signed callback result; the queue checks it
and stores only the monthly EXPERT qualification marker with an accepted EXPERT
score, rather than publishing the rating on the leaderboard.

The Saltqueue Worker derives the stored account identifier using HMAC-SHA256
with domain separation and its private app secret. Rotating that secret requires
an explicit account-link migration.
