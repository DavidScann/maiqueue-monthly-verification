# Monthly challenge verifier

Use the repository-root README.md, Dockerfile and docs/INTEGRATION.md. The old
upstream demo webhook configuration is deliberately not part of deployment.
`config.yaml` and `config-challenge.yaml` both disable generic webhooks.

Build at root:

```sh
cargo build --locked --release --manifest-path servers/Cargo.toml --bin tlsn-verifier-server
```

The process reads `config.yaml` from its working directory; run it from
`servers/verifier`, or use the root Docker image, which supplies `/app/config.yaml`.
Set the shared secret, required challenge mode, exact public/consumer origins and
absolute private state/browser paths as documented before starting. Browser mode
is opt-in for a native process and enabled by the root container configuration.
No secret is embedded in this source or image.
