#!/bin/bash
# Auto-tunnel monitor for Rawstream
# Runs on your laptop via cron/launchd
# Checks if tunnel is alive, restarts if dead, pushes new URL to GitHub

set -e

REPO_DIR="$HOME/Rawstream"
CURRENT_URL_FILE="$REPO_DIR/.current-tunnel-url"
LOG_FILE="$REPO_DIR/tunnel-monitor.log"

log() {
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1" | tee -a "$LOG_FILE"
}

# Get current URL from git-tracked file
get_stored_url() {
    if [ -f "$CURRENT_URL_FILE" ]; then
        cat "$CURRENT_URL_FILE"
    fi
}

# Update App.jsx with new URL
update_app_jsx() {
    local new_url="$1"
    local app_jsx="$REPO_DIR/src/App.jsx"

    if [ ! -f "$app_jsx" ]; then
        log "ERROR: App.jsx not found"
        return 1
    fi

    # Replace the trycloudflare URL in the static host fallback
    sed -i '' "s|https://[a-z0-9-]*\.trycloudflare\.com|$new_url|" "$app_jsx"

    log "Updated App.jsx with: $new_url"
}

# Build and push to GitHub
push_to_github() {
    cd "$REPO_DIR"

    # Build frontend
    log "Building frontend..."
    npm run build >> "$LOG_FILE" 2>&1

    # Check if App.jsx changed
    if ! git diff --quiet src/App.jsx; then
        log "Changes detected, committing..."
        git add src/App.jsx
        git commit -m "chore: auto-update tunnel URL to $1" >> "$LOG_FILE" 2>&1
        git push origin main >> "$LOG_FILE" 2>&1
        log "Pushed to GitHub"
    else
        log "No changes in App.jsx"
    fi
}

# Check if tunnel URL is responding
check_tunnel() {
    local url="$1"
    curl -sf --max-time 10 "$url/api/health" > /dev/null
}

# Start new quick tunnel and capture URL
start_new_tunnel() {
    log "Starting new quick tunnel..."

    # Kill any existing cloudflared
    pkill -f "cloudflared tunnel --url" 2>/dev/null || true
    sleep 2

    # Start tunnel in background, capture output
    cloudflared tunnel --url http://localhost:3000 > /tmp/cloudflared.log 2>&1 &
    TUNNEL_PID=$!
    echo $TUNNEL_PID > /tmp/cloudflared.pid

    # Wait for URL to appear
    local url=""
    for i in {1..30}; do
        sleep 2
        url=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' /tmp/cloudflared.log | head -1)
        if [ -n "$url" ]; then
            log "New tunnel URL: $url"
            echo "$url" > "$CURRENT_URL_FILE"
            return 0
        fi
    done

    log "ERROR: Failed to get tunnel URL"
    cat /tmp/cloudflared.log
    kill $TUNNEL_PID 2>/dev/null || true
    return 1
}

# Main logic
main() {
    log "=== Tunnel Monitor Started ==="

    cd "$REPO_DIR"

    # Pull latest changes first
    git pull origin main >> "$LOG_FILE" 2>&1

    STORED_URL=$(get_stored_url)

    if [ -n "$STORED_URL" ] && check_tunnel "$STORED_URL"; then
        log "Tunnel OK: $STORED_URL"
        exit 0
    fi

    log "Tunnel down or no URL stored. Starting new tunnel..."

    if start_new_tunnel; then
        NEW_URL=$(cat "$CURRENT_URL_FILE")
        update_app_jsx "$NEW_URL"
        push_to_github "$NEW_URL"
        log "=== Tunnel Monitor Complete ==="
    else
        log "=== Tunnel Monitor FAILED ==="
        exit 1
    fi
}

main "$@"