#!/usr/bin/env bash
set -euo pipefail

AGENTS_DIR="$HOME/Library/LaunchAgents"
HUB_PLIST="$AGENTS_DIR/com.tellme.hub.plist"
BAR_PLIST="$AGENTS_DIR/com.tellme.bar.plist"
RUNTIME_SUPPORT_DIR="$HOME/Library/Application Support/TellMe"
UID_NUM="$(id -u)"

launchctl bootout "gui/${UID_NUM}/com.tellme.bar" >/dev/null 2>&1 || true
if [[ -f "$BAR_PLIST" ]]; then
  launchctl bootout "gui/${UID_NUM}" "$BAR_PLIST" >/dev/null 2>&1 || true
  rm -f "$BAR_PLIST"
  echo "Removed $BAR_PLIST"
fi

launchctl bootout "gui/${UID_NUM}/com.tellme.hub" >/dev/null 2>&1 || true
if [[ -f "$HUB_PLIST" ]]; then
  launchctl bootout "gui/${UID_NUM}" "$HUB_PLIST" >/dev/null 2>&1 || true
  rm -f "$HUB_PLIST"
  echo "Removed $HUB_PLIST"
fi

if [[ -d "$RUNTIME_SUPPORT_DIR" ]]; then
  rm -rf "$RUNTIME_SUPPORT_DIR"
  echo "Removed $RUNTIME_SUPPORT_DIR"
fi

echo "TellMe LaunchAgents uninstalled."
