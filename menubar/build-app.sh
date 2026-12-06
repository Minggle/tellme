#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DIST_DIR="${REPO_ROOT}/dist"
APP_BUNDLE="${DIST_DIR}/TellMe.app"
DMG_PATH="${DIST_DIR}/TellMe-macOS.dmg"
INSTALL_TO_APPS="${1:-}"

mkdir -p "${DIST_DIR}"
rm -rf "${APP_BUNDLE}"
mkdir -p "${APP_BUNDLE}/Contents/MacOS" "${APP_BUNDLE}/Contents/Resources/hub"

echo "Compiling TellMe standalone macOS app..."
swiftc -parse-as-library -O \
  -framework AppKit \
  -framework WebKit \
  -framework UserNotifications \
  "${SCRIPT_DIR}/TellMeBar.swift" \
  -o "${APP_BUNDLE}/Contents/MacOS/TellMe"

cat > "${APP_BUNDLE}/Contents/Info.plist" <<'EOF'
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
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
EOF

# Bundle Apple-style AppIcon and Hub runtime (src, public, package.json) inside Resources
if [[ -f "${SCRIPT_DIR}/AppIcon.icns" ]]; then
  cp "${SCRIPT_DIR}/AppIcon.icns" "${APP_BUNDLE}/Contents/Resources/AppIcon.icns"
fi
cp "${REPO_ROOT}/package.json" "${APP_BUNDLE}/Contents/Resources/hub/"
cp -R "${REPO_ROOT}/src" "${APP_BUNDLE}/Contents/Resources/hub/"
cp -R "${REPO_ROOT}/public" "${APP_BUNDLE}/Contents/Resources/hub/"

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
