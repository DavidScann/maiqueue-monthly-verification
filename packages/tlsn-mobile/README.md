# Native TLSNotary prover

Rust MPC-TLS prover and UniFFI bindings for the MaiQueue companion. Both native
and browser clients use the committed `../../vendor/tlsn` source. No upstream
branch is fetched at build time. The native Rust toolchain and dependency lock
are committed.

From the repository root, follow README.md for native prerequisites and run
`bash app/mobile/build.sh android` (or `ios` on macOS). `build-android.sh` and
`build-ios.sh` must be run from this package directory if invoked directly.
They regenerate Kotlin/Swift bindings and copy built libraries into the Expo
module. Those generated files and signing material remain ignored by Git.

`cargo test --locked --manifest-path packages/tlsn-mobile/Cargo.toml binding::tests`
from root checks complete-cookie hiding, ambiguous headers and ticket-scoped
private blinders. These are synthetic tests, not device validation.
