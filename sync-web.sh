#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WEB_DIR="$SCRIPT_DIR/web"
ASSETS_DIR="$SCRIPT_DIR/app/src/main/assets/web"

echo "Building web/WASM bundle in $WEB_DIR..."
(cd "$WEB_DIR" && npm run build)

echo "Syncing dist/ -> $ASSETS_DIR..."
rm -rf "$ASSETS_DIR"
mkdir -p "$ASSETS_DIR"
cp -r "$WEB_DIR/dist/"* "$ASSETS_DIR/"

echo "Done! Run ./gradlew assembleDebug to build the Android APK."
