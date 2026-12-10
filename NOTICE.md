# Source and license attribution

Our additions are MIT licensed (see LICENSE). Existing third-party copyright
notices and licenses continue to apply; our license does not replace them.

- Application, plugin SDK, common utilities, native bridges and verifier base:
  TLSNotary's `tlsn-extension`, commit
  `661a7334338ac43701aca74afab2e72490d8bde5`.
  Its README declares MIT OR Apache-2.0; npm package metadata declares MIT.
  The original declaration is retained in `LICENSES/tlsn-extension-declaration.md`.
- Vendored TLSNotary protocol engine: `tlsnotary/tlsn`, commit
  `47aee45b53e06648c1b2ad3689b367b8c923fdec`, MIT OR Apache-2.0.
  Its original README, manifests and source headers are retained. See
  `vendor/tlsn/UPSTREAM.json` and `vendor/tlsn/PATCHES.diff` for modifications.
  This fork is not an upstream TLSNotary release or an upstream endorsement.
- QuickJS: Fabrice Bellard and Charlie Gordon, MIT. The full copyright/license
  header remains in each applicable source file under
  `app/mobile/modules/quickjs-native/vendor/quickjs`. Its pinned commit and local
  rename patch are recorded in `QUICKJS_VERSION`.
- Registry dependencies retain their own licenses. npm integrity hashes and
  Cargo checksums/full Git revisions are recorded in the committed lockfiles.
  `npm ls --all` and `cargo metadata --locked` enumerate the resolved packages.

The upstream snapshots did not ship separate root LICENSE files at these
revisions. Their explicit README/package declarations and all supplied source
notices are preserved. Apache-2.0 text is included in LICENSES. MIT text is the
permission/disclaimer text in LICENSE and the original QuickJS headers; existing
rights holders are identified by their retained source notices and attribution
above, not reassigned to the author of this fork.

maimai, CHUNITHM, SEGA and Aime are third-party names. No game artwork, real game
responses, account identifiers, private proof evidence or recordings are included.
