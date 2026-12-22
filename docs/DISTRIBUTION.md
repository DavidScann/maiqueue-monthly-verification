# Companion distribution

The supported player flow is browser verification with SEGA ID and password
or a linked social account. The experimental companion is not offered in the
verification screens. The native code and distribution route remain available for development.

Android's signed APK can be hosted as a GitHub Release asset. The `/companion`
page keeps the challenge in the original tab, offers an installed-app launch,
and displays a configured HTTPS download with a SHA-256 checksum. After installing,
the player returns to that tab and taps Open. No challenge ticket is sent to the
release download host. Tickets are short-lived; a long installation needs a new
challenge launch.

The Android preview has its own package ID, `moe.saltcute.maiqueue.verification`,
and a dedicated release certificate, rather than the upstream development key.
Build with the root README, then sign with `scripts/sign-android.sh`, setting
`MAIQUEUE_SIGNING_STORE` and `MAIQUEUE_SIGNING_PASSWORD_FILE` to private files
outside Git. The PKCS12 store uses alias `maiqueue-android` and the same store/key
password. Back up this key and password privately: future APK updates must use
this key. Build and signing are separate so no secret enters Gradle, source,
browser assets or container images. A signature establishes update identity,
not an independent security audit.

The first preview APK is ARM64 only. Installation/launch on a physical Xiaomi
is checked; the monthly proof flow is validated separately in browser and in
earlier native builds. A live production verifier is still required to submit
production scores. GitHub distribution does not activate maiqueue's feature.

## Apple

There is no released iOS companion or App Clip. App Clips are a plausible later
route for verification without a full installation. They require a dedicated
App Clip target that is included in a full app, signed and submitted through
App Store Connect, plus a configured invocation experience. An IPA download
cannot replace this distribution process.

The current Rust native prover opens TCP sockets through Tokio. Apple excludes
POSIX/low-level socket APIs from App Clips; the prover's network I/O must be
adapted to URLSession or Apple's Network framework first. Measure the complete
App Clip binary against Apple's applicable size limit, then test login, both
proofs, resource limits and invocation on real iPhones. A small SwiftUI client
sharing the Rust prover is the proposed approach; the existing Expo app is not
an App Clip just by adding an invocation URL.

For a full native app, use TestFlight while testing and the App Store after
review. `TLSN_IOS_INSTALL_URL` accepts the actual TestFlight/App Store listing;
until one is configured, the install page says the Apple version is unreleased.
Safari/browser verification still needs physical iPhone validation.

Sources checked:
- https://developer.apple.com/documentation/appclip
- https://developer.apple.com/documentation/appclip/choosing-the-right-functionality-for-your-app-clip
- https://developer.apple.com/documentation/appclip/distributing-your-app-clip

The Expo SDK 54 prebuild helper is launched through `scripts/expo-tar-compat.cjs`.
It adapts Expo's former writable-stream extraction call to the pinned patched
tar API, so prebuild does not require downgrading the archive parser. The Android
Rust build script also respects `CARGO_TARGET_DIR` when locating generated libs.
