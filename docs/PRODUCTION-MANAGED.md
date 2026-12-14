# Managed monthly verification

As of December 13, 2026, the production entry point is `allnet-verify.saltcute.moe/challenge`. The main Saltqueue Worker issues a signed 30-minute ticket for recipe 1.1.0. The launcher reads the ticket from the URL fragment. Keep tickets out of logs and query strings.

## Responsibilities

| Component | Responsibility |
| --- | --- |
| Cloudflare Worker `maiqueue-verification` | Serves the browser, forwards ticket and status requests, relays encrypted game connections and proxies proof WebSockets. |
| Supabase Edge Function `monthly-challenge` | Authenticates tickets and compute messages, enforces attempt limits, checks the three parts and signs the Saltqueue callback. |
| Render `maiqueue-mpc` | Verifies MPC-TLS proofs against the authentic game sites. Runs a single proof at a time on the free Singapore service. |
| Supabase Postgres | Holds temporary verification state and delivery leases in `maiqueue_private`. The durable Saltqueue journal and account links have their own lifecycle. |

The hosted Edge proof trials ran out of CPU during setup. A valid ticket triggers a background warm-up of the native service. The browser can sign in and select a play during wake-up. After approval, it waits for readiness before consuming a proof attempt. A cold service can take longer to start than the observed 10 seconds. A busy verifier can require a retry. Active native proofs get up to 30 minutes, bounded by ticket expiry. Five minutes without incoming proof traffic ends the attempt.

The request budget registered by the browser is an upper bound for each proof. The verifier rejects a proof that exceeds it. A verified account, rating and record must share one blinded session binding. A fresh account proof admitted after partial progress may replace stale parts. Earlier admissions still count toward the five attempts per role. Retired IDs cannot replace a new attempt. Queued and completed results cannot restart. Saltqueue rechecks account ownership, eligibility, the challenge month and score improvement before accepting the callback.

## Optional managed features

Recovery works with either proof protocol. Edge advertises `resumeV1`. Only a
matching signed ticket and blinded cookie digest can retrieve accepted roles
while a verification is pending. After a reload the client reopens the play
privately, asks for approval again and rechecks the binding. A changed session
starts with a new account proof. A broken data connection costs the unfinished
role. No cryptographic state is restored. A queued callback needs only polling.
The five admissions per role and 1,024 relay connections apply across reloads.
The optional one-hour ticket requires issuer support and keeps its original
absolute expiry. See [the callback contract](INTEGRATION.md#verified-rating-eligibility-recipe-110).

### Proxy-TLS needs independent protocol review

Leave `PROXY_TLS` (gateway), `MAIQUEUE_PROXY_TLS` (Edge) and `TLSN_PROXY_TLS`
(compute) unset by default. The gateway controls discovery. Independent
enforcement happens at compute and on its signed Edge admission request.
The browser requires a matching registration acknowledgement and Wasm export.
Standalone challenges still require MPC. No external proxy route is needed.

With Proxy-TLS the browser holds the TLS 1.2 master secret. Compute opens the
TCP socket, observes encrypted traffic in both directions and checks the wire
certificate chain and signed exchange for the authorized game. TLSN checks the
Finished messages and received authentication tags, then verifies selective
disclosures and the blinded commitment. The native request, session, host,
chart, time, account and rating policies still apply. Sign-in stays outside
these proofs. The proxy sees sizes, timing, handshake metadata and approved
fields. It never needs the login, private cookie or full decrypted game page.

Unlike MPC, this requires trustworthy observation of the server connection.
The prover knows both traffic keys. A compromised route between compute and
the origin could undermine authenticity even with a valid signed handshake.
Pin a separately verified public IPv4 for each enabled game in
`TLSN_MAIMAI_IPV4` and `TLSN_CHUNITHM_IPV4`. The selected pin must still match
the game DNS answer. TCP uses that IP on port 443. A pin limits destination
selection but cannot establish route integrity. Review routing, any shared
origin infrastructure, and the vendored cryptography before enabling this
mode. Keep MPC if this additional assumption is unacceptable.

For deployments predating failure reports, check migration history for
`202612150001_verification_failures.sql` and inspect `verifications_relays_check`
before applying `202612150002_verification_relay_budget.sql`. Existing installs
may already have both changes. Keep the failure cleanup schedule and avoid
resetting active ticket counters.

## Deployment settings

- **Supabase** uses project `lpymspuqsvevyvjvhpfb`. Check migration history before making changes. On a fresh installation apply the verification schema, delivery, score diagnostics and diagnostics cleanup migrations in order, with pg_cron and pg_net available. The delivery SQL embeds the project function URL. Review that URL and the callback origin in `index.ts` before using a different environment.
- **Authentication** is enforced in the function. `supabase/config.toml` disables the platform JWT check for this function alone. The handler uses HMAC tickets, path-bound compute signatures and one-time scheduler tokens. Keep `MAIQUEUE_TLSN_V1` equal to the existing issuer key. Rotating it changes stored account identifiers and requires a migration. Use a separate 64-character lowercase hexadecimal key for `MAIQUEUE_COMPUTE_V1` and Render's `TLSN_COMPUTE_KEY`. Keep both keys out of browser code, source archives and build arguments. The compute key is trusted to attest verified parts. Protect it accordingly.
- **Render** builds `Dockerfile.compute` from branch `deploy/managed-compute-20261213` with automatic deployments off. Set `TLSN_EDGE_URL` to the Edge base URL from the gateway configuration. Keep compute-only mode, required challenges and one proof slot. Leave `TLSN_SHARED_SECRET`, `TLSN_RECEIPT_DIR` and local browser hosting unset.
- **Cloudflare** uses `gateway/wrangler.jsonc`. Run the Worker first on all assets. HTML must retain `no-store, no-transform` and the strict script policy. This prevents beacon injection without changing analytics for the rest of the zone. The workers.dev hostname shares the production Worker and upstreams. A deploy there can change production too.

## Release and verification

For a new build, follow the repository build instructions first. For a saved release, use its frozen `packages/browser/dist` and launcher inputs. The following commands run from the release root with Node, Miniflare, Wrangler 4, Deno, Python 3.10+ and Python Brotli 1.2+ available. The staging script replaces only the generated `gateway/dist` directory. Use a disposable copy of the archive for this check.

```sh
PREVIOUS_GATEWAY_DIST=/path/to/verified-prior-dist node gateway/build.mjs
node --test gateway/worker.test.mjs
deno test --no-config supabase/functions/monthly-challenge/policy_test.ts
python3 gateway/check_release.py https://allnet-verify.saltcute.moe gateway/dist --offline --require-cfasync
wrangler deploy --config gateway/wrangler.jsonc --dry-run
```

For the database integration test, `bash supabase/functions/monthly-challenge/test-service.sh` creates and removes its own database on the local `saltqueue_dev_db` container. It requires the Deno dependencies to be cached. Do not point it at a hosted database.

For an authorized rollout, check the live versions and pending deliveries first. Update the function, native service and gateway only where needed, maintaining compatible wire formats. The Supabase CLI 3.3 command is `supabase functions deploy monthly-challenge --remote=lpymspuqsvevyvjvhpfb --use-api --no-verify-jwt`. Confirm that the deployed function still authenticates tickets and compute messages, and that the scheduled delivery job can reach it. Choose the reviewed commit when manually deploying the Render service. Review the Wrangler dry run and use `wrangler deploy --config gateway/wrangler.jsonc` for a new gateway deployment. Bundling can change Worker bytes. To restore an exact existing version, select that version directly in Cloudflare.

After deployment run `python3 gateway/check_release.py https://allnet-verify.saltcute.moe gateway/dist --require-cfasync`. It checks public GET responses, headers, compressed assets, loader retries and the assembled Wasm. The gateway health endpoint alone cannot establish compute readiness. Check the active Edge version and the scheduled job separately. Test positive score callbacks locally with synthetic game pages and a mock consumer. Never submit a fabricated score to the live leaderboard.

## Delivery and monitoring

Edge leases a callback for 30 seconds and attempts delivery immediately after commit. A minute job retries due deliveries, up to five per wake-up. HTTP 408, 429, server failures and transport errors can retry. Other 4xx responses are terminal. The scheduler removes expired verification rows and spent or expired wake-up tokens. Inspect aggregate counts without selecting proof fields or payloads.

```sql
select count(*) filter (where state = 'queued') as queued,
       count(*) filter (where state = 'queued' and retry_at < now() - interval '2 minutes') as overdue,
       count(*) filter (where expires_at < now() - interval '2 minutes') as cleanup_late,
       (select active from cron.job where jobname = 'maiqueue-managed-delivery') as scheduler_active
from maiqueue_private.verifications;
```

## Reviewing ambiguous plays

Open the [Supabase diagnostics notebook](https://supabase.com/dashboard/project/lpymspuqsvevyvjvhpfb/explorer/notebook/27c1165e-c4ab-4121-993c-c202f53e8572) and run its tables. The first table shows CHUNITHM, the second shows maimai and the third lists recent hourly counts for both games. A database owner can also run [the review query](../supabase/score-diagnostics.sql) with its optional game filter. The private table has no public read endpoint. The scheduled job `maiqueue-score-diagnostics-cleanup` retains 720 hourly buckets.

Start with the latest recurring field and issue. The tier and chart type come from the signed challenge. Times describe when reports arrived. A `multiple` score means the parser found several matches for one field on a single page. A player can legitimately have many plays of a song. Page-format hints such as `badge` or `nested` help build synthetic fixtures but cannot reconstruct the source page.

| Stage | What to check |
| --- | --- |
| `scan` | The private play selector in `packages/plugins/src/auto-record.ts`, including skipped candidates |
| `preflight` | The browser’s field selectors on a candidate or the current rating page before upload |
| `proof` | The browser’s field selectors on the proof response |
| `native` | The signed compute report from the authenticated play parser in `servers/verifier/src/challenge.rs` |

Only the first scan or preflight failure per candidate is counted on each scan, including when CHUNITHM reopens the winner. A new scan can report a candidate again. Browser reports are untrusted and can be lost during disconnection or after a ticket expires. The Edge function accepts up to 192 distinct browser sequence numbers per active ticket and one signed report per admitted record proof. The page retries a failed delivery once using the same number. Never use these counts to decide an individual score. See [retained data](PRIVACY.md#parser-diagnostics).

## Rollback

The standalone origin and its dedicated connector have been offline since December 14, 2026. Keep the Worker route active during a managed rollback. A return to self-hosting requires explicitly [starting and validating both containers](PRODUCTION-TUNNEL.md#emergency-restoration-of-the-retained-containers) before changing the route.

1. Check the current Worker deployment and route owner. For a gateway regression, restore the last known good Worker version with its assets and check the public responses again. The December 13 release with the HTML privacy header is `f88eed2d-5cf2-4787-bc01-928b80fdbd33`.
2. For a full fallback, confirm the [standalone origin](PRODUCTION-TUNNEL.md) is healthy and the HTTP/2 tunnel and proxied CNAME are intact. Keep its volume and the existing issuer key. Check for in-flight proofs first. Pending parts are separate on the two systems, so affected players may have to restart verification. Allow queued callbacks to drain or expire.
3. Remove only the Worker route `allnet-verify.saltcute.moe/*` after confirming it still targets `maiqueue-verification`. The proxied CNAME will reach the tunnel. Check the standalone health response and browser assets. Keep the Supabase scheduler running for pending cleanup.
4. To return to managed hosting, validate gateway and compute readiness, then restore that exact route to the verified Worker. Repeat the release and delivery checks. No Legacy deployment, DNS rewrite or signing-key rotation is required.
