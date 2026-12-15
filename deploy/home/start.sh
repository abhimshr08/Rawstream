#!/usr/bin/env bash
# Start RawStream on a home machine.
# Usage: ./deploy/home/start.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

# Expose the running revision at /api/health so the deployed frontend can be
# matched against the backend without shell access.
export GIT_COMMIT="${GIT_COMMIT:-$(git rev-parse --short HEAD 2>/dev/null || true)}"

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

# ── Generate/renew Tailscale TLS certificate for native HTTPS ──────────────────
if command -v tailscale >/dev/null 2>&1; then
  if tailscale status --json >/dev/null 2>&1; then
    log "generating/renewing Tailscale TLS certificate..."
    # Reset any existing tailscale serve proxy so native HTTPS on :3443 is used directly
    tailscale serve reset 2>/dev/null || true
    # Generate certs into .certs/ (gitignored)
    mkdir -p .certs
    TAILSCALE_BIN="${TAILSCALE_BIN:-tailscale}"
    if ! command -v "$TAILSCALE_BIN" >/dev/null 2>&1; then
      # macOS default location
      if [ -x "/Applications/Tailscale.app/Contents/MacOS/Tailscale" ]; then
        TAILSCALE_BIN="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
      fi
    fi
    if "$TAILSCALE_BIN" cert abhisheks-macbook-air.tail01d1f3.ts.net 2>/dev/null; then
      mv abhisheks-macbook-air.tail01d1f3.ts.net.crt .certs/ 2>/dev/null || true
      mv abhisheks-macbook-air.tail01d1f3.ts.net.key .certs/ 2>/dev/null || true
      log "TLS certificate generated in .certs/"
    else
      log "warning: failed to generate Tailscale cert; native HTTPS on :3443 may not start"
    fi
  else
    log "Tailscale CLI found but you are not logged in. Run: tailscale up"
  fi
else
  log "Tailscale CLI not found. Native HTTPS on :3443 requires Tailscale certs."
  log "Install: brew install --cask tailscale && tailscale up"
fi

export HTTPS_PORT=3443

# ── Start Express server (HTTP :3000 + HTTPS :3443 with Tailscale certs) ───────
log "starting server on http://127.0.0.1:3000 and https://127.0.0.1:3443 (Tailscale cert)"
node server.js &
SERVER_PID=$!
echo $SERVER_PID > /tmp/rawstream.pid

# Wait for the server to accept connections on both HTTP and HTTPS.
for i in $(seq 1 30); do
  HTTP_OK=false
  HTTPS_OK=false
  if curl -sf --max-time 2 http://127.0.0.1:3000/api/health >/dev/null 2>&1; then
    HTTP_OK=true
  fi
  if curl -kfs --max-time 2 https://127.0.0.1:3443/api/health >/dev/null 2>&1; then
    HTTPS_OK=true
  fi
  if $HTTP_OK && $HTTPS_OK; then
    log "server ready (pid $SERVER_PID) — HTTP :3000 ✓  HTTPS :3443 ✓"
    break
  fi
  if ! kill -0 $SERVER_PID 2>/dev/null; then
    log "server process exited unexpectedly"
    exit 1
  fi
  sleep 1
done

# Derive the public HTTPS URL from the machine's Tailscale DNS name.
if command -v tailscale >/dev/null 2>&1 && tailscale status --json >/dev/null 2>&1; then
  TS_URL=$(tailscale status --json 2>/dev/null | python3 -c "
import sys, json
try:
    data = json.load(sys.stdin)
    name = data.get('Self', {}).get('DNSName', '')
    if name:
        print('https://' + name.rstrip('.') + ':3443')
    else:
        print('')
except Exception:
    print('')
" 2>/dev/null || true)
  if [ -n "$TS_URL" ]; then
    log "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    log "🔗 Native HTTPS backend reachable at: $TS_URL"
    log "   Open this URL from any device in your Tailscale tailnet."
    log "   GitHub Pages frontend: https://abhimshr08.github.io/Rawstream/?api=$TS_URL"
    log "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  else
    log "Could not derive ts.net URL. Check 'tailscale status --json' for DNSName."
  fi
else
  log "Tailscale not logged in. Run 'tailscale up' then re-run this script for tailnet HTTPS."
fi

# Wait for the server process (runs in foreground so launchd/supervisor can track it).
wait $SERVER_PID