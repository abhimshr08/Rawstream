#!/usr/bin/env bash
# Start RawStream on a home machine.
# Usage: ./deploy/home/start.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

log() { printf '[rawstream] %s\n' "$*"; }

for bin in node npm ffmpeg ffprobe; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    log "missing required tool: $bin"
    log "macOS: brew install node ffmpeg   |   Debian/Ubuntu: sudo apt install nodejs npm ffmpeg"
    exit 1
  fi
done

if ! command -v yt-dlp >/dev/null 2>&1; then
  log "warning: yt-dlp not found — Google Drive/OneDrive/yt-dlp sources will fail."
  log "         install it with: brew install yt-dlp  (or pipx install yt-dlp)"
fi

if [ ! -d node_modules ]; then
  log "installing dependencies..."
  npm ci
fi

# The Express server serves dist/, so it must exist for the web UI. Torrent and
# API clients can still use the backend without it.
if [ ! -f dist/index.html ]; then
  log "building frontend..."
  npm run build
fi

if [ ! -f .env ]; then
  log "no .env found. Copy deploy/home/env.example to .env and set ADMIN_PASSWORD."
fi

log "starting server (see the RawStream banner below for the URL)"
exec node server.js
