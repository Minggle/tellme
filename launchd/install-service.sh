#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

find_node() {
  if [[ -n "${TELLME_NODE_PATH:-}" && -x "${TELLME_NODE_PATH}" ]]; then
    echo "${TELLME_NODE_PATH}"
    return 0
  fi

  local candidate=""
  if command -v node >/dev/null 2>&1; then
    candidate="$(command -v node)"
    if [[ -x "$candidate" ]]; then
      echo "$candidate"
      return 0
    fi
  fi

  for p in /opt/homebrew/bin/node /usr/local/bin/node; do
    if [[ -x "$p" ]]; then
      echo "$p"
      return 0
    fi
  done

  if [[ -d "$HOME/.nvm/versions/node" ]]; then
    local latest_nvm=""
    latest_nvm="$(ls -1d "$HOME/.nvm/versions/node"/*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
    if [[ -n "$latest_nvm" && -x "$latest_nvm" ]]; then
      echo "$latest_nvm"
      return 0
    fi
  fi

  return 1
}

NODE_BIN="$(find_node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "Error: Could not locate Node.js (>= 22). Set TELLME_NODE_PATH or add node to PATH." >&2
  exit 1
fi

NODE_DIR="$(dirname "$NODE_BIN")"
REPO_APP_BIN="$REPO_DIR/menubar/TellMeBar.app/Contents/MacOS/TellMeBar"

if [[ ! -x "$REPO_APP_BIN" ]]; then
  echo "TellMeBar.app not built yet; building now..."
  bash "$REPO_DIR/menubar/build.sh"
fi

AGENTS_DIR="$HOME/Library/LaunchAgents"
LOGS_DIR="$HOME/Library/Logs"
mkdir -p "$AGENTS_DIR" "$LOGS_DIR"

HUB_PLIST="$AGENTS_DIR/com.tellme.hub.plist"
BAR_PLIST="$AGENTS_DIR/com.tellme.bar.plist"
UID_NUM="$(id -u)"

# Stop existing services before updating runtime files or plists
launchctl bootout "gui/${UID_NUM}/com.tellme.bar" >/dev/null 2>&1 || true
launchctl bootout "gui/${UID_NUM}" "$BAR_PLIST" >/dev/null 2>&1 || true
launchctl bootout "gui/${UID_NUM}/com.tellme.hub" >/dev/null 2>&1 || true
launchctl bootout "gui/${UID_NUM}" "$HUB_PLIST" >/dev/null 2>&1 || true

RUNTIME_DIR="$REPO_DIR"
SYNCED_RUNTIME=0

# macOS TCC (Removable Volumes policy) blocks launchd-spawned node from reading /Volumes/* (hangs in uv_cwd/__getcwd).
# Sync runtime artifacts to internal disk under ~/Library/Application Support/TellMe/ when repo is on /Volumes/*.
if [[ "$REPO_DIR" == /Volumes/* ]]; then
  RUNTIME_DIR="$HOME/Library/Application Support/TellMe"
  SYNCED_RUNTIME=1
  echo "Detected external volume repo ($REPO_DIR); syncing runtime files to $RUNTIME_DIR ..."
  rm -rf "$RUNTIME_DIR/src" "$RUNTIME_DIR/public" "$RUNTIME_DIR/menubar/TellMeBar.app"
  mkdir -p "$RUNTIME_DIR/menubar"
  cp -a "$REPO_DIR/package.json" "$RUNTIME_DIR/package.json"
  cp -a "$REPO_DIR/src" "$RUNTIME_DIR/src"
  cp -a "$REPO_DIR/public" "$RUNTIME_DIR/public"
  cp -a "$REPO_DIR/menubar/TellMeBar.app" "$RUNTIME_DIR/menubar/TellMeBar.app"
fi

APP_BIN="$RUNTIME_DIR/menubar/TellMeBar.app/Contents/MacOS/TellMeBar"

xml_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  s="${s//\"/&quot;}"
  printf '%s' "$s"
}

NODE_ESC="$(xml_escape "$NODE_BIN")"
SERVER_ESC="$(xml_escape "$RUNTIME_DIR/src/server.mjs")"
RUNTIME_ESC="$(xml_escape "$RUNTIME_DIR")"
HOME_ESC="$(xml_escape "$HOME")"
PATH_ESC="$(xml_escape "$NODE_DIR:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")"
HUB_LOG_OUT="$(xml_escape "$LOGS_DIR/tellme-hub.log")"
HUB_LOG_ERR="$(xml_escape "$LOGS_DIR/tellme-hub.err.log")"
BAR_BIN_ESC="$(xml_escape "$APP_BIN")"
BAR_LOG_OUT="$(xml_escape "$LOGS_DIR/tellme-bar.log")"
BAR_LOG_ERR="$(xml_escape "$LOGS_DIR/tellme-bar.err.log")"

cat > "$HUB_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.tellme.hub</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_ESC}</string>
    <string>${SERVER_ESC}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${RUNTIME_ESC}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${HOME_ESC}</string>
    <key>PATH</key>
    <string>${PATH_ESC}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${HUB_LOG_OUT}</string>
  <key>StandardErrorPath</key>
  <string>${HUB_LOG_ERR}</string>
</dict>
</plist>
EOF

cat > "$BAR_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.tellme.bar</string>
  <key>ProgramArguments</key>
  <array>
    <string>${BAR_BIN_ESC}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${RUNTIME_ESC}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>${HOME_ESC}</string>
    <key>PATH</key>
    <string>${PATH_ESC}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${BAR_LOG_OUT}</string>
  <key>StandardErrorPath</key>
  <string>${BAR_LOG_ERR}</string>
</dict>
</plist>
EOF

launchctl bootstrap "gui/${UID_NUM}" "$HUB_PLIST"
launchctl bootstrap "gui/${UID_NUM}" "$BAR_PLIST"

echo "Installed and started LaunchAgents:"
echo "  - com.tellme.hub ($HUB_PLIST) -> node: $NODE_BIN"
echo "  - com.tellme.bar ($BAR_PLIST) -> app: $APP_BIN"
echo "Runtime directory: $RUNTIME_DIR"
echo "Logs: $LOGS_DIR/tellme-hub.log, $LOGS_DIR/tellme-bar.log"
if [[ "$SYNCED_RUNTIME" -eq 1 ]]; then
  echo "Note: Repo is on an external volume (/Volumes/*). After future 'git pull' updates, re-run 'bash launchd/install-service.sh' to sync and restart the background service."
fi
