#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DIST_DIR="${REPO_ROOT}/dist"
APP_BUNDLE="${DIST_DIR}/TellMe.app"
DMG_PATH="${DIST_DIR}/TellMe-macOS.dmg"
INSTALL_TO_APPS="${1:-}"
APP_VERSION="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${REPO_ROOT}/package.json" | head -n 1)"
APP_VERSION="${APP_VERSION:-0.0.11}"
BUILD_DATE="$(date '+%Y-%m-%d %H:%M')"

mkdir -p "${DIST_DIR}"
rm -rf "${APP_BUNDLE}"
mkdir -p "${APP_BUNDLE}/Contents/MacOS" "${APP_BUNDLE}/Contents/Resources/hub"

echo "Compiling TellMe standalone macOS app (v${APP_VERSION})..."
swiftc -swift-version 6 -parse-as-library -O -warnings-as-errors \
  -framework AppKit \
  -framework WebKit \
  -framework UserNotifications \
  -framework ServiceManagement \
  "${SCRIPT_DIR}/TellMeBar.swift" \
  -o "${APP_BUNDLE}/Contents/MacOS/TellMe"

cat > "${APP_BUNDLE}/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>TellMe</string>
  <key>CFBundleExecutable</key>
  <string>TellMe</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.minggle.tellme</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>TellMe</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>${APP_VERSION}</string>
  <key>TellMeBuildDate</key>
  <string>${BUILD_DATE}</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
EOF

# Bundle Apple-style AppIcon and Hub runtime (src, public, adapters, package.json) inside Resources
if [[ -f "${SCRIPT_DIR}/AppIcon.icns" ]]; then
  cp "${SCRIPT_DIR}/AppIcon.icns" "${APP_BUNDLE}/Contents/Resources/AppIcon.icns"
fi
cp "${REPO_ROOT}/package.json" "${APP_BUNDLE}/Contents/Resources/hub/"
cp -R "${REPO_ROOT}/src" "${APP_BUNDLE}/Contents/Resources/hub/"
cp -R "${REPO_ROOT}/public" "${APP_BUNDLE}/Contents/Resources/hub/"
cp -R "${REPO_ROOT}/adapters" "${APP_BUNDLE}/Contents/Resources/hub/"

codesign --force --deep --sign - "${APP_BUNDLE}"
codesign --verify --deep --strict "${APP_BUNDLE}"
echo "Built and signed: ${APP_BUNDLE}"

if [[ "${INSTALL_TO_APPS}" == "--install" ]]; then
  rm -rf "/Applications/TellMe.app"
  cp -R "${APP_BUNDLE}" "/Applications/TellMe.app"
  echo "Installed to: /Applications/TellMe.app"
fi

# Package distributable DMG
rm -f "${DMG_PATH}"
STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tellme-dmg.XXXXXX")"
trap 'rm -rf "${STAGE_DIR}"' EXIT
cp -R "${APP_BUNDLE}" "${STAGE_DIR}/TellMe.app"
ln -s /Applications "${STAGE_DIR}/Applications"
hdiutil create -volname "TellMe" -srcfolder "${STAGE_DIR}" -ov -format UDZO "${DMG_PATH}" >/dev/null
echo "Packaged DMG: ${DMG_PATH}"
