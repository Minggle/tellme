#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$SCRIPT_DIR/TellMeBar.app"
CONTENTS_DIR="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"

rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"

cp "$SCRIPT_DIR/Info.plist" "$CONTENTS_DIR/Info.plist"
printf 'APPL????' > "$CONTENTS_DIR/PkgInfo"

swiftc \
  -swift-version 6 \
  -parse-as-library \
  -O \
  -warnings-as-errors \
  -framework AppKit \
  -framework WebKit \
  -framework UserNotifications \
  -framework ServiceManagement \
  "$SCRIPT_DIR/TellMeBar.swift" \
  -o "$MACOS_DIR/TellMeBar"

codesign --force --deep --sign - "$APP_DIR"

echo "Built and signed: $APP_DIR"
