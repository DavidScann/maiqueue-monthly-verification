# MaiQueue companion source

The root README.md contains the pinned native build instructions. This Expo
application is derived from the upstream TLSNotary mobile app, with only the
maimai/CHUNITHM plugins exposed. Its bundle identifiers and project ownership
are independent of TLSNotary's store/EAS project.

Challenge launch validates the signed ticket with the verifier, then the WebView
sign-in runs on-device. The shared scanner automatically chooses the highest
eligible available recent play. Manual proof/disclosure approval remains. Both
proofs must authenticate the same complete private cookie header. The result
screen waits for the signed callback consumer to accept the score, and reports
`score_not_improved` explicitly for equal/lower scores.

The browser worker's memory-only cookie claim does not apply to native WebView
storage. Read ../../docs/PRIVACY.md. Native debugging is local and must not be used
to export private game responses or cookies. Generated native binaries and
signing keys must not be committed. iOS source requires macOS/Xcode and has not
been validated on a physical iPhone. A JavaScript bundle export alone does not
establish that a new APK or iOS build works on a device.
