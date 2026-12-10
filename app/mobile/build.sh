#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
platform="${1:-android}"
case "$platform" in android|ios) ;; *) echo 'usage: app/mobile/build.sh android|ios' >&2; exit 1;; esac
npm run build:deps
bash "app/mobile/modules/tlsn-native/build.sh" "$platform"
cd app/mobile
NODE_OPTIONS="${NODE_OPTIONS:-} --require=$PWD/../../scripts/expo-tar-compat.cjs" npx --no-install expo prebuild --platform "$platform" --clean
# Building/launching is separate; use the generated native project on your device.
