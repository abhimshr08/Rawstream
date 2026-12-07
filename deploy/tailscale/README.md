# Tailscale (private remote access, no public tunnel)

This is the best free fit for RawStream when the TV is on the home network and
you occasionally watch from a laptop/phone:

- **Home TV:** open `http://<LAN-IP>:3000` directly. No tunnel, no cap.
- **Remote devices:** join them to your Tailscale tailnet and open the home
  machine's `https://<machine>.<tailnet>.ts.net` (or `http://100.x.y.z:3000`).
- Video stays on your private WireGuard network. It is not proxied through a
  public CDN, so Cloudflare's video restriction and Tailscale Funnel's
  unpublished bandwidth cap do not apply.

## 1. Install Tailscale on the home machine

macOS (App Store app or Homebrew cask):

```bash
brew install --cask tailscale
open -a Tailscale
tailscale up
tailscale status
```

Linux:

```bash
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
```

## 2. Serve RawStream over HTTPS inside the tailnet

Start RawStream first:

```bash
./deploy/home/start.sh
```

Then:

```bash
tailscale serve --bg 3000
tailscale serve status
```

`tailscale serve` prints an HTTPS URL like
`https://abhisheks-macbook-air.<tailnet>.ts.net`. Open it from any device signed
into the same tailnet. This is a trusted certificate, so the browser is a secure
context: P2P, `.torrent` parsing, and HLS all work.

Stop it with `tailscale serve reset`.

## 3. Remote devices

Install Tailscale on the laptop/phone and sign in to the same account. Use the
`ts.net` URL (or the `100.x.y.z` address) from step 2.

## 4. What not to do

- `tailscale funnel 3000` publishes the service to the **public internet**.
  Funnel traffic is subject to non-configurable bandwidth limits, and there is
  no login in front of it. Don't use it for video.
- Don't expose port 3000 on your router. The tunnel/VPN exists to avoid that.

## 5. Reliability

A sleeping laptop stops serving. For always-on use a desktop/mini PC, or run
`caffeinate -s` while it is plugged in. The same `deploy/home/start.sh` and
launchd example apply.
