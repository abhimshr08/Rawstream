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

# Start the Express server in the background so we can configure Tailscale Serve
# after it is ready.
log "starting server on http://127.0.0.1:3000"
node server.js &
SERVER_PID=$!
echo $SERVER_PID > /tmp/rawstream.pid

# Wait for the server to accept connections.
for i in $(seq 1 30); do
  if curl -sf --max-time 2 http://127.0.0.1:3000/api/health >/dev/null 2>&1; then
    log "server ready (pid $SERVER_PID)"
    break
  fi
  if ! kill -0 $SERVER_PID 2>/dev/null; then
    log "server process exited unexpectedly"
    exit 1
  fi
  sleep 1
done

# ── Tailscale Serve (private HTTPS inside your tailnet) ──────────────────────
if command -v tailscale >/dev/null 2>&1; then
  if tailscale status --json >/dev/null 2>&1; then
    log "configuring Tailscale Serve → https://127.0.0.1:3000"
    # Verify the exact serve syntax for this version before using it.
    if tailscale serve --help 2>&1 | grep -q -- '--bg'; then
      tailscale serve --bg 3000 2>/dev/null || true
    else
      log "warning: 'tailscale serve --bg' not supported by this version; run 'tailscale serve --help' for syntax"
    fi
    # Derive the public HTTPS URL from the machine's Tailscale DNS name.
    TS_URL=$(tailscale status --json 2>/dev/null | python3 -c "
import sys, json
try:
    data = json.load(sys.stdin)
    name = data.get('Self', {}).get('DNSName', '')
    if name:
        print('https://' + name.rstrip('.'))
    else:
        print('')
except Exception:
    print('')
" 2>/dev/null || true)
    if [ -n "$TS_URL" ]; then
      log "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
      log "🔗 Backend reachable at: $TS_URL"
      log "   Open this URL from any device in your Tailscale tailnet."
      log "   GitHub Pages frontend: https://abhimshr08.github.io/Rawstream/?api=$TS_URL"
      log "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    else
      log "Tailscale Serve is configured but could not derive the ts.net URL."
      log "   Run 'tailscale status --json' to check your DNSName."
    fi
  else
    log "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    log "Tailscale CLI found but you are not logged in."
    log "   Run: tailscale up"
    log "   Then re-run this script to get an https://<machine>.ts.net backend URL."
    log "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  fi
else
  log "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  log "Tailscale CLI not found. Install it for private HTTPS access:"
  log "   macOS: brew install --cask tailscale   &&   tailscale up"
  log "   Linux: curl -fsSL https://tailscale.com/install.sh | sh   &&   sudo tailscale up"
  log "   Then re-run this script."
  log "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
fi

# Wait for the server process (runs in foreground so launchd/supervisor can track it).
wait $SERVER_PID