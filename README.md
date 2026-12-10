# maiqueue monthly verification

Self-hosted TLSNotary verification of maimai DX NET and CHUNITHM-NET monthly
challenge scores. The browser runs TLS and MPC-TLS locally in WebAssembly;
Android has a native companion. No extension is required for the browser flow.

After SEGA sign-in, the client finds the highest eligible **currently available
recent play** for the exact chart and month. The player approves sharing that
result. Two proofs bind the account and score to the same private login cookie.
A signed callback reaches the challenge service, which accepts only a strict
improvement over the saved best. Equal/lower scores report `score_not_improved`.

## What the privacy claim means

**The relay and verifier do not receive your plaintext SEGA password or login
cookies in the intended protocol.** SEGA receives your sign-in over TLS. The
verifier receives the Friend Code and game fields you approve; the challenge
service receives these in a signed callback and stores a hash for account linking.
The verifier persists disclosed fields and pending/delivered callbacks for
recovery. This is not a system that stores no personal data.

A hosted web page can read what you type. Open source and reproducible builds
help people inspect/build the client; they do not prove that an operator serves
that code, nor protect against a malicious publisher, browser, extension or OS.
For that trust boundary, build and run your own client. Read
[the threat model](docs/PRIVACY.md) and [audit map](docs/AUDIT.md).

## Source map

| Path | Purpose |
| --- | --- |
| `packages/browser` | Browser page, private worker, cookie jar and WASM transport |
| `packages/plugins/src/auto-record.ts` | Shared automatic best-play selection |
| `servers/verifier` | MPC verifier, restricted ciphertext relay, ticket and callback policy |
| `packages/tlsn-mobile` | Native Rust prover with Swift/Kotlin bindings |
| `app/mobile` | Expo companion and WebView login/automatic record scanner |
| `vendor/tlsn` | Exact patched TLSNotary source; upstream commit, hashes and diff included |
| `demo` | Independent local ticket issuer/callback consumer, without Saltqueue or a database |

Our code is [MIT licensed](LICENSE). Upstream rights and licenses are preserved
in [NOTICE.md](NOTICE.md), [UPSTREAM.json](UPSTREAM.json) and source headers.
This fork is not an official TLSNotary release. Game names belong to their owners.

## Build from source (Linux)

Pinned tools: Node **26.13.1**, npm **12.2.3**, Rust **1.100.1**, WASM Rust
**nightly-2026-11-26**, wasm-pack **0.15.1**. Rustup reads the native toolchain
file automatically. Install a C toolchain, pkg-config and OpenSSL development
headers (`build-essential pkg-config libssl-dev clang lld` on Debian).

```sh
git clone https://github.com/DavidScann/maiqueue-monthly-verification.git
cd maiqueue-monthly-verification
npm ci --ignore-scripts
rustup toolchain install nightly-2026-11-26 --profile minimal --component rust-src --target wasm32-unknown-unknown
cargo install wasm-pack --version 0.15.1 --locked
npm run build:deps
npm test
npm run typecheck
npm run test:verifier
npm run build:browser
cargo build --locked --release --manifest-path servers/Cargo.toml --bin tlsn-verifier-server
```

All browser code, TLSNotary patches and lockfiles live here; no sibling Saltqueue
checkout, private package, downloaded WASM bundle or private key is needed to
build or run the synthetic tests. The vendored test certificate keys are public
upstream fixtures and are never deployment keys.

`bash scripts/reproduce-web.sh` builds twice and compares SHA-256 manifests.
See [reproduction details](docs/REPRODUCIBILITY.md) for the exact scope and limits.
A root [Dockerfile](Dockerfile) builds WASM, page and verifier from source; its base
images are pinned by digest. It needs no generated files from the host:

```sh
docker build -t maiqueue-monthly-verification:local .
```

## Run the local demo

1. Edit `demo/challenges.json` to an exact song, difficulty, chart type and current
   month you have played. The examples are December 2026 fixtures. Month boundaries
   use Vietnam time; game page times are interpreted as Japan time.
2. Generate a secret locally. Keep the same value in both terminals:

   ```sh
   export TLSN_SHARED_SECRET="$(openssl rand -hex 32)"
   export SALTQUEUE_ORIGIN=http://127.0.0.1:8880
   export TLSN_PUBLIC_URL=http://127.0.0.1:7048
   npm run demo
   ```

3. In another terminal, use those same environment values and start the verifier:

   ```sh
   export TLSN_REQUIRE_CHALLENGE=true TLSN_BROWSER_ENABLED=true PORT=7048
   export TLSN_BROWSER_DIR="$PWD/packages/browser/dist"
   export TLSN_CHALLENGE_DIR="$PWD/state/challenges"
   cd servers/verifier
   ../target/release/tlsn-verifier-server
   ```

4. Open `http://127.0.0.1:8880`, choose the game, open verification, and sign in.
   The client automatically finds the highest eligible available play. Approve
   the disclosure and check the accepted result back in the demo. A second
   submission of the same best must say it is not higher than your saved best.

The demo binds loopback, keeps scores in memory and never contacts a production
queue/database. Native non-container startup works on other platforms with the
appropriate toolchain. `docker compose up --build` is a **Linux host-network**
alternative after setting `.env`; its callback reaches the host's loopback demo.
Do not expose the demo issuer publicly. Production needs HTTPS/WSS, exact origins,
server-side user authentication, durable score/account storage, quotas, and private
persistent verifier state. See [integration](docs/INTEGRATION.md).

## Mobile companion

```sh
npm run build:deps
# Android prerequisites: JDK 17, SDK 36, NDK 27.1.12297006, cargo-ndk 4.1.2
export ANDROID_HOME=/path/to/Android/Sdk
export ANDROID_NDK_HOME="$ANDROID_HOME/ndk/27.1.12297006"
cargo install cargo-ndk --version 4.1.2 --locked
rustup target add --toolchain 1.100.1 aarch64-linux-android
bash app/mobile/build.sh android
cd app/mobile/android
./gradlew assembleRelease
```

The build regenerates native bindings/libraries from the vendored source. Expo
prebuild creates an unsigned/development-signing project; production signing is
your responsibility and keys must remain outside Git. The `tlsn-mobile://challenge`
launch scheme is retained for protocol compatibility. iOS source is included;
building needs macOS/Xcode. iPhone/Safari has not been runtime validated.

## Validation and limits

The original local implementation completed real account/score proofs for both
games. Automatic selection found OV3RCLOCK MASTER/DX **99.7376%** and Tachy∅n
MASTER/STD **1,007,428**, and a repeated maimai callback was rejected with the best
unchanged. Private account evidence is deliberately excluded from this repository.
These observations are not an independent security audit.

Browser login supports the SEGA ID/password form. Social login, interactive
CAPTCHA/MFA need the companion. Keep the tab foreground while proving. The
scanner considers up to 50 matching available recent entries; inaccessible or
older records are outside that claim. It proves one selected result, not a
cryptographic claim that the site has no higher hidden/historical result.

See [SECURITY.md](SECURITY.md) for disclosure and dependency audit details.
Installation, release signing and the proposed Apple route are described in
[distribution](docs/DISTRIBUTION.md).
