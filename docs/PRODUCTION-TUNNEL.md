# Standalone rollback origin on davids-server

The [managed Worker route](PRODUCTION-MANAGED.md) serves players. On December 14,
2026 the standalone verifier and its dedicated HTTP/2 connector were stopped on
`davids-server`. Both existing containers have automatic restarts disabled. The
proxied CNAME, tunnel configuration and state volume remain in place. The offline
volume contains expired attempt data. Its normal cleanup runs only while the
standalone verifier is running.

## Emergency restoration of the retained containers

For a routine rollback, restore a known good Worker version. If a return to
self-hosting is authorized, check that the saved release supports the current
browser, ticket policy and callback format. On `davids-server` run

```sh
cd "$HOME/services/maiqueue-verification"
docker start maiqueue-verification-verifier-1
docker start maiqueue-verification-cloudflared-1
docker compose --env-file .env -f compose.tunnel.yaml ps
```

Verify the origin on its private Docker network and confirm tunnel connectivity
in Cloudflare before following the managed rollback procedure. While the Worker
route is active, the public health response only tests the managed gateway.
Recreating containers with Compose restores the template's `unless-stopped` policy.

## Original deployment configuration

The production verifier origin is `https://allnet-verify.saltcute.moe`.
The app and callback origin remains `https://maiqueue.saltcute.moe`.
Run `compose.tunnel.yaml` as project `maiqueue-verification`. The verifier and
Cloudflare connector publish no host ports. Their dedicated bridge permits
outbound SEGA, callback and Cloudflare connections.

Create a remotely managed named tunnel with this ingress configuration:

```json
{"config":{"ingress":[{"hostname":"allnet-verify.saltcute.moe","service":"http://verifier:7048"},{"service":"http_status:404"}]}}
```

Point a proxied CNAME for the hostname at the tunnel UUID's
`cfargotunnel.com` address. Store its token and the retained Worker shared secret
in the deployment directory's `.env` with mode 0600. Start from
`.env.tunnel.example`; never commit real values. `TLSN_SHARED_SECRET` also peppers
account identifiers, so replacing it requires an account-link migration.

Build the source image locally and transfer it with `docker save` / `docker load`
over SSH. Use `--build-arg CARGO_BUILD_JOBS=1` on a busy build machine. Record the
final image ID and deploy it through an immutable release tag or image ID in
`VERIFIER_IMAGE`. The connector manifest is pinned to linux/amd64 in Compose.

```sh
docker compose --env-file .env -f compose.tunnel.yaml up -d --no-build
docker compose --env-file .env -f compose.tunnel.yaml ps
```

The named `verifier-state` volume holds private admission counters, proof parts
and callback retries. Preserve it during updates and restarts; `down -v` removes
it. The runtime runs as UID/GID 10001, uses a read-only root filesystem and has
a 1536 MiB memory limit. The default maximum is two active native proofs;
`TLSN_MAX_CONCURRENT_PROOFS` accepts only integers 1–4 and rejects invalid values
at startup. Authentication precedes proof admission, and a spawned proof keeps
its permit after the control socket disconnects.

Before activating the app feature, verify health and browser/WASM assets on the
permanent HTTPS origin, isolation/CSP headers, WSS and signed-ticket rejection
and admission. Check the private state volume survives a container restart.
Confirm the Supabase projection migration and the matching Worker secret, deploy
recipe 1.1.0 with `CHALLENGE_ENABLED=false`, then validate the callback path before
enabling. Earlier real iPhone maimai and CHUNITHM proofs used temporary HTTPS;
record a final phone check against the permanent origin separately.
