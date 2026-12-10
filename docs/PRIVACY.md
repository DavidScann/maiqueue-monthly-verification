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
  Friend Code, selected chart/difficulty/type/score/time, and a blinded SHA-256
  equality commitment to the complete hidden Cookie header. Set-Cookie values
  remain hidden. Password submission uses ordinary private TLS, outside the
  two account/score proof transcripts.
- **Callback consumer** receives a signed result containing the disclosed Friend
  Code and score. The production Saltqueue service hashes the Friend Code before
  saving the immutable account association. It rejects equal/lower scores.
- **Native companion** uses a WebView and OS cookie storage for game sign-in.
  Native cookie retention is controlled by that WebView/platform; it is not the
  browser worker's memory-only session. Do not claim no device cookie persistence
  for the native app. Native login can load the game/provider's own resources.

## What the verifier writes

`TLSN_CHALLENGE_DIR` contains attempt/relay counters, accepted account/record parts,
blinded commitments, and authenticated callback envelopes. These include the
raw Friend Code and selected score fields, plus a signed ticket/user context.
They exclude plaintext passwords, plaintext cookies and the private blinder.
Pending callbacks survive restarts. A 409 `score_not_improved` becomes a terminal
rejection; arbitrary callback response bodies are not stored.

Optional `TLSN_RECEIPT_DIR` writes authenticated partial-transcript receipts.
Leave it unset unless required for a private audit. File permissions are 0600,
state-directory permissions 0700 on Unix. The container runs as UID 10001.
Operators must restrict and back up state, choose a disclosed retention policy,
and delete expired parts/backups as appropriate. There is no automatic retention
period; restart does not erase the durable callback outbox.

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
