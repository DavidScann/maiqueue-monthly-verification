# maiqueue monthly verification

The score verifier for [maiqueue](https://maiqueue.saltcute.moe). It uses
[TLSNotary](https://tlsnotary.org) to check monthly challenge scores against
maimai DX NET and CHUNITHM-NET.

After you sign in to SEGA, it finds your highest eligible score in the available
recent plays. You approve the result, then your browser proves the account, current rating, and
score came from the game site. maiqueue saves the score if it beats your previous
best. For maimai, DX score breaks ties in achievement percentage. A result that
doesn’t improve either returns `score_not_improved` and leaves your best alone.

Verification runs in your browser using WebAssembly, with SEGA ID and password
sign-in. No app or extension is required. Social login is unsupported for now.
The native companion is experimental. Production verification runs through
the [managed gateway](docs/PRODUCTION-MANAGED.md), a native proof service
and a Supabase Edge Function.

## Privacy

Your browser sends your login to SEGA over TLS. The relay forwards encrypted
traffic and does not receive your password or session cookies in plaintext.
The proofs use a blinded commitment to the same Cookie header to link the
account, rating, and score.

The verifier receives your Friend Code, current rating, and the approved song, chart, score and
play time. Production keeps proof parts and delivery records in a private Supabase
schema. A minute job removes them after the signed ticket expires. maiqueue
uses a keyed HMAC of the Friend Code for the permanent account link. The browser
keeps the game session in memory and, when recovery is enabled, saves an encrypted checkpoint in this tab’s sessionStorage until the ticket expires or you clear it. The experimental app uses the platform's
WebView cookie store.

You still have to trust the page you load with what you type. You can inspect
this code and host your own build, but a public repository doesn't establish
which code another server is serving. [Privacy details](docs/PRIVACY.md) and
[the code audit guide](docs/AUDIT.md) explain where the data goes.

## Build from source

On Linux, use Node 26.13.1 and npm 12.2.3. Rustup reads the native Rust version
(1.100.1) from `rust-toolchain.toml`. The WASM build uses nightly-2026-11-26 and
wasm-pack 0.15.1.

On Debian, install `build-essential pkg-config libssl-dev clang lld`, then run:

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

The repository includes the patched TLSNotary source and dependency lockfiles.
Builds and tests don't need a Saltqueue checkout or real account credentials.
The certificate keys in the vendored tests are public upstream fixtures.

To build the browser page and verifier in Docker:

```sh
docker build -t maiqueue-monthly-verification:local .
```

The Dockerfile builds everything from source and pins its base images by digest.
`bash scripts/reproduce-web.sh` builds the browser twice, recompiles the final
WASM crate between runs, and compares the file hashes. Different host compilers
can still produce different WASM binaries. Use the container for a consistent
build environment; see [build reproduction](docs/REPRODUCIBILITY.md).

## Run the local demo

The demo issues challenge tickets and accepts verifier callbacks without a
maiqueue backend or database. Scores stay in memory and disappear when it stops.

1. Edit `demo/challenges.json` to a song, difficulty, chart type and month you
   have played. The examples use December 2026. Challenge months use Vietnam
   time; times shown on the game sites are interpreted as Japan time.
2. From the repository root, set these variables and start the demo:

   ```sh
   export TLSN_SHARED_SECRET="$(openssl rand -hex 32)"
   export SALTQUEUE_ORIGIN=http://127.0.0.1:8880
   export TLSN_PUBLIC_URL=http://127.0.0.1:7048
   npm run demo
   ```

3. In a second terminal at the repository root, set the same three variables,
   including the same generated secret. Then start the verifier:

   ```sh
   export TLSN_REQUIRE_CHALLENGE=true TLSN_BROWSER_ENABLED=true PORT=7048
   export TLSN_BROWSER_DIR="$PWD/packages/browser/dist"
   export TLSN_CHALLENGE_DIR="$PWD/state/challenges"
   cd servers/verifier
   ../target/release/tlsn-verifier-server
   ```

4. Open `http://127.0.0.1:8880`, choose a game, and follow the verification link.
   Sign in and approve the result it finds. Return to the demo to check your saved
   score. Submitting the same score again should report that it doesn't beat your
   best.

The demo listens on loopback. For a Linux container setup, set the variables in
`.env` and run `docker compose up --build`; the container uses host networking
to reach the demo callback.

For production, the ticket issuer needs user authentication and durable score
storage. See the [managed deployment](docs/PRODUCTION-MANAGED.md) for the live
configuration and [integration](docs/INTEGRATION.md) for standalone hosting.
Keep the local demo issuer off the public internet.

## Android companion

The experimental signed APK is available from the
[preview release](https://github.com/DavidScann/maiqueue-monthly-verification/releases/tag/v0.1.0-android-preview.1).
The release includes its checksum and signing certificate fingerprint. The
verification screens no longer offer it as a fallback. The published APK also
predates the required maimai DX-score disclosure; rebuild before development use.

To build it yourself, install JDK 17, Android SDK 36 and NDK 27.1.12297006:

```sh
npm run build:deps
export ANDROID_HOME=/path/to/Android/Sdk
export ANDROID_NDK_HOME="$ANDROID_HOME/ndk/27.1.12297006"
cargo install cargo-ndk --version 4.1.2 --locked
rustup target add --toolchain 1.100.1 aarch64-linux-android
bash app/mobile/build.sh android
cd app/mobile/android
./gradlew assembleRelease
```

The build generates the native library and Kotlin bindings from source. Expo's
release build uses a development signing key by default. Use
`scripts/sign-android.sh` with your own private keystore for distribution; keep
the key outside Git. [Distribution notes](docs/DISTRIBUTION.md) cover signing,
the install page and the proposed Apple version. Building the included iOS
source requires macOS and Xcode.

## Tested so far

Before the managed rollout, the browser completed real account and score proofs for both games.
Automatic selection found OV3RCLOCK MASTER/DX at 99.7376% and Tachy∅n MASTER
at 1,007,428. A repeated maimai submission was rejected without changing the
saved best. The private account evidence is excluded from this repository.

The Android preview installed and launched on a Xiaomi running Android 16.
Earlier native builds completed proofs for both games; this preview APK has not
completed a fresh on-device proof run. The managed release still needs a real
player score check on a physical iPhone.

Browser sign-in currently supports the SEGA ID/password form. Social login and
interactive CAPTCHA/MFA are not supported. The experimental companion has a
WebView, but social provider compatibility still needs testing; it is not a
supported alternative.
Keep the browser tab in the foreground while proving.

The scanner checks up to 50 matching entries in the available recent-play list.
It can't account for records the game site no longer makes available. TLSNotary
proves the chosen result came from the site; it doesn't prove that the account
has no higher score elsewhere in its history.

The project has not had an independent security audit. See
[security](SECURITY.md) and [dependency advisories](docs/DEPENDENCIES.md) before
deploying it.

## Repository layout

| Path | Contents |
| --- | --- |
| `packages/browser` | Verification page and WASM worker |
| `packages/plugins/src/auto-record.ts` | Best-play selection shared by both clients |
| `servers/verifier` | Native MPC verification and optional standalone hosting |
| `gateway` | Cloudflare Worker, encrypted relay and browser assets |
| `supabase` | Edge policy, temporary verification state and callback delivery |
| `packages/tlsn-mobile` | Rust prover and Swift/Kotlin bindings |
| `app/mobile` | Expo companion |
| `vendor/tlsn` | Patched TLSNotary source, upstream hashes and diff |
| `demo` | Local ticket issuer and callback consumer |

## License

Our code is [MIT licensed](LICENSE). Upstream code keeps its original licenses;
see [NOTICE.md](NOTICE.md), [UPSTREAM.json](UPSTREAM.json) and the source headers.
This is a fork of TLSNotary's application code, maintained separately from the
upstream project.
