# Contributing

Use the pinned tools and lockfiles. Keep changes to game field/disclosure policy
small and include synthetic regression tests for malformed, mismatched, private
and unavailable data. Never submit real game responses or accounts.

Before a PR:

```sh
npm ci --ignore-scripts
npm run build:deps
npm test
npm run typecheck
npm run test:verifier
npm run audit:source
```

For browser/WASM changes also run `bash scripts/reproduce-web.sh`. Native changes
need a suitable Android/macOS build and explicit disclosure of which device and
platform were tested. Never commit signing keys, local config, proof evidence or
generated binaries. Preserve upstream notices; changes to vendored TLSNotary must
update its patch/hash manifest. Contributions are MIT for our code; upstream
files retain the license requirements described in NOTICE.md.
