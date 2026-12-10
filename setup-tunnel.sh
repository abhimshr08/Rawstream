#!/bin/bash
# Rawstream Cloudflare Tunnel Setup Script
# Run this ON YOUR LAPTOP after installing cloudflared

set -e

echo "🚀 Rawstream Cloudflare Tunnel Setup"
echo "===================================="
echo ""

# Check if cloudflared is installed
if ! command -v cloudflared &> /dev/null; then
    echo "❌ cloudflared not found. Install it first:"
    echo "   macOS: brew install cloudflare/cloudflare/cloudflared"
    echo "   Linux: curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb -o cloudflared.deb && sudo dpkg -i cloudflared.deb"
    exit 1
fi

echo "✅ cloudflared found: $(cloudflared --version)"
echo ""

# Step 1: Login
echo "📋 Step 1: Authenticate with Cloudflare (opens browser)"
echo "   This creates a free Cloudflare account if you don't have one."
cloudflared tunnel login

echo ""
echo "✅ Authentication complete!"
echo ""

# Step 2: Create tunnel
echo "📋 Step 2: Create named tunnel"
read -p "   Enter tunnel name (default: rawstream-backend): " TUNNEL_NAME
TUNNEL_NAME=${TUNNEL_NAME:-rawstream-backend}

cloudflared tunnel create "$TUNNEL_NAME"

# Get tunnel ID
TUNNEL_ID=$(cloudflared tunnel list --output json | jq -r ".[] | select(.name==\"$TUNNEL_NAME\") | .id")

echo ""
echo "✅ Tunnel created: $TUNNEL_NAME (ID: $TUNNEL_ID)"
echo ""

# Step 3: Configure
echo "📋 Step 3: Create config file"
CONFIG_DIR="$HOME/.cloudflared"
mkdir -p "$CONFIG_DIR"

cat > "$CONFIG_DIR/config.yml" << CONFIGEOF
tunnel: $TUNNEL_NAME
credentials-file: $CONFIG_DIR/$TUNNEL_ID.json

ingress:
  - hostname: rawstream-backend.YOUR_DOMAIN.com
    service: http://localhost:3000
    originRequest:
      noTLSVerify: true
  - service: http_status:404
CONFIGEOF

echo "   Config written to: $CONFIG_DIR/config.yml"
echo ""

# Step 4: DNS or TryCloudflare
echo "📋 Step 4: Choose access method"
echo "   A) Use your own domain (requires domain on Cloudflare)"
echo "   B) Use free *.trycloudflare.com subdomain (no domain needed)"
read -p "   Choose [A/B]: " CHOICE

if [[ "$CHOICE" =~ ^[Aa]$ ]]; then
    read -p "   Enter your domain (e.g., rawstream.example.com): " DOMAIN
    cloudflared tunnel route dns "$TUNNEL_NAME" "$DOMAIN"
    echo ""
    echo "✅ DNS configured! Your backend will be at: https://$DOMAIN"
    BACKEND_URL="https://$DOMAIN"
else
    echo ""
    echo "🎯 Using free TryCloudflare subdomain"
    echo "   Run this command to start the tunnel:"
    echo "   cloudflared tunnel run --url http://localhost:3000 $TUNNEL_NAME"
    echo ""
    echo "   It will output a URL like: https://random-name.trycloudflare.com"
    echo "   COPY THAT URL - that's your backend URL!"
    BACKEND_URL="https://<your-tunnel>.trycloudflare.com"
fi

echo ""
echo "===================================="
echo "🎉 Setup Complete!"
echo "===================================="
echo ""
echo "📋 Next steps:"
echo "1. Start your backend:  docker compose up -d"
echo "2. Start the tunnel:    cloudflared tunnel run --url http://localhost:3000 $TUNNEL_NAME"
echo "   (or: sudo systemctl enable --now cloudflared-rawstream  # for auto-start)"
echo "3. Use your backend URL with GitHub Pages:"
echo "   https://abhimshr08.github.io/Rawstream/?api=$BACKEND_URL"
echo ""
echo "💡 To make it permanent in browser, run in console on GitHub Pages:"
echo "   localStorage.setItem('rawstream_backend_url', '$BACKEND_URL')"
echo "   location.reload()"
