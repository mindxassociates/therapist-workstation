#!/bin/bash
set -e
cd "$(dirname "$0")"
echo "=== Therapist Workstation - macOS build ==="
if ! command -v go >/dev/null 2>&1; then
  echo "[ERROR] Go is not installed yet. Install it once from https://go.dev/dl/ and run this script again."
  exit 1
fi
if ! command -v wails >/dev/null 2>&1; then
  echo "Installing the Wails build tool (first run only)..."
  go install github.com/wailsapp/wails/v2/cmd/wails@v2.17.2
  export PATH="$PATH:$HOME/go/bin"
fi
wails build
mkdir -p release
cp -R "build/bin/Therapist Workstation.app" release/
echo "Done: release/Therapist Workstation.app"
