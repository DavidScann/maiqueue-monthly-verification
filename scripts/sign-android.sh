#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
: "MAIQUEUE_SIGNING_STORE:?Set the private keystore path}"
: "MAIQUEUE_SIGNING_PASSWORD_FILE:?Set the private password file path}"
: "ANDROID_HOME:?Set ANDROID_HOME}"
MAIQUEUE_APK_INPUT="${1:-app/mobile/android/app/build/outputs/apk/release/app-release.apk}"
MAIQUEUE_APK_OUTPUT="${2:-artifacts/maiqueue-verification-android.apk}"
MAIQUEUE_BUILD_TOOLS="${MAIQUEUE_BUILD_TOOLS:-36.0.0}"
mkdir -p "$(dirname "$MAIQUEUE_APK_OUTPUT")"
"$ANDROID_HOME/build-tools/$MAIQUEUE_BUILD_TOOLS/apksigner" sign \
  --ks "$MAIQUEUE_SIGNING_STORE" --ks-key-alias maiqueue-android \
  --ks-pass "file:$MAIQUEUE_SIGNING_PASSWORD_FILE" \
  --out "$MAIQUEUE_APK_OUTPUT" "$MAIQUEUE_APK_INPUT"
"$ANDROID_HOME/build-tools/$MAIQUEUE_BUILD_TOOLS/apksigner" verify --verbose --print-certs "$MAIQUEUE_APK_OUTPUT"
sha256sum "$MAIQUEUE_APK_OUTPUT"
