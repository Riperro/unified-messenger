#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Gets the Android project ready for Gradle:
#   - the app core and screens, zipped into the APK's assets
#   - the WhatsApp / Google Messages helper, built for Android (arm64)
#   - Node for Android (nodejs-mobile), from its npm package
# Needs Node 20+, npm and Go. Run from anywhere; app/ must have "npm ci" done.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
A="$ROOT/android/app"
NODE_MOBILE="${NODE_MOBILE:-18.20.4}"

echo "== screens"
(cd "$ROOT/app" && npm run build:ui)

echo "== app core"
STAGE="$(mktemp -d)"
P="$STAGE/nodejs-project"
mkdir -p "$P/ui"
cp -r "$ROOT/app/core" "$P/core"
rm -f "$P/core/cli.mjs"
cp -r "$ROOT/app/ui/dist" "$P/ui/dist"
cp "$ROOT/app/package.json" "$ROOT/app/package-lock.json" "$P/"
(cd "$P" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error)
mkdir -p "$A/src/main/assets"
rm -f "$A/src/main/assets/nodejs-project.zip"
(cd "$STAGE" && zip -qr -X "$A/src/main/assets/nodejs-project.zip" nodejs-project)
cp "$ROOT/app/electron/gm-botguard.js" "$A/src/main/assets/gm-botguard.js"
rm -rf "$STAGE"

echo "== helper (arm64)"
mkdir -p "$A/src/main/jniLibs/arm64-v8a"
(cd "$ROOT/bridge" && GOOS=android GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o "$A/src/main/jniLibs/arm64-v8a/libumbridge.so" .)

echo "== Node for Android $NODE_MOBILE"
if [ ! -f "$A/libnode/bin/arm64-v8a/libnode.so" ]; then
  T="$(mktemp -d)"
  (cd "$T" && npm pack "nodejs-mobile-react-native@$NODE_MOBILE" --silent >/dev/null)
  tar -xzf "$T"/nodejs-mobile-react-native-*.tgz -C "$T" package/android/libnode/include package/android/libnode/bin/arm64-v8a
  mkdir -p "$A/libnode"
  cp -r "$T/package/android/libnode/include" "$A/libnode/"
  mkdir -p "$A/libnode/bin"
  cp -r "$T/package/android/libnode/bin/arm64-v8a" "$A/libnode/bin/"
  rm -rf "$T"
fi
echo "ready: cd android && gradle assembleRelease"
