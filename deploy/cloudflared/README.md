# Cloudflare Tunnel (optional remote access)

> **Read this first:** Cloudflare's free-plan service terms restrict proxying
> **video and other large non-HTML files** through their CDN. A Cloudflare
> Tunnel routes traffic through that CDN. Personal use may work, but Cloudflare
> can throttle or disable the hostname. For a TV on the same Wi-Fi, use the LAN
> address instead — it is faster, unlimited, and has no third-party policy.
> For remote streaming, prefer a private **Tailscale** network or a VPS
> (e.g. Oracle Always Free). Use a tunnel for the web UI/admin when you accept
> that trade-off.

## What this gives you

`https://stream.example.com` → `cloudflared` on your home machine →
`http://localhost:3000` (RawStream). No router port-forwarding, no public IP.

You need a domain whose DNS is managed by Cloudflare (the free plan is enough).

## 1. Install and log in

```bash
brew install cloudflared
cloudflared tunnel login          # opens a browser, pick your zone
```

## 2. Create the tunnel and DNS record

```bash
cloudflared tunnel create rawstream
# prints: Created tunnel rawstream with id <UUID>
cloudflared tunnel list           # confirm the UUID
cloudflared tunnel route dns rawstream stream.example.com
```

## 3. Configure the origin

```bash
cp deploy/cloudflared/config.yml.example ~/.cloudflared/config.yml
```

Edit `~/.cloudflared/config.yml`:

- `tunnel:` → the UUID printed above
- `credentials-file:` → `/Users/<you>/.cloudflared/<UUID>.json`
- `hostname:` → `stream.example.com`

RawStream must be running on port 3000 first:

```bash
./deploy/home/start.sh
```

## 4. Run it

Foreground (good for testing):

```bash
cloudflared tunnel run rawstream
```

Then open `https://stream.example.com`. If the UI loads and admin login works,
the tunnel is correct.

Run at login as a launch agent:

```bash
cloudflared service install
launchctl list | grep cloudflare
```

Logs: `/Library/Logs/com.cloudflare.cloudflared.out.log` and `.err.log`.
Stop/uninstall with `cloudflared service uninstall`.

If you use `sudo cloudflared service install`, the config is read from
`/etc/cloudflared/` instead of `~/.cloudflared/`, and on some macOS versions the
generated launch daemon may need `tunnel run` added to its arguments. The
non-sudo launch agent is usually less trouble on a Mac.

## 5. Environment notes

- Serving the UI **through the tunnel** means same-origin `/api`: leave
  `FRONTEND_ORIGINS` unset and `apiBaseUrl` empty.
- If you keep the GitHub Pages UI and point it at the tunnel
  (`?api=https://stream.example.com`), set:
  ```env
  FRONTEND_ORIGINS=https://abhimshr08.github.io
  ALLOWED_MEDIA_HOSTS=stream.example.com
  ```
  Without `ALLOWED_MEDIA_HOSTS`, server-side probing rejects the tunnel host.
- Cloudflare has a ~100 second origin response timeout. A cold torrent seek can
  exceed it; the LAN path avoids that entirely.

## 6. Safer alternatives

- **Home TV / same Wi-Fi:** `http://<LAN-IP>:3000` — no tunnel.
- **Remote laptop/phone:** install Tailscale on both devices and use the
  machine's `100.x.y.z` address or MagicDNS name. Private WireGuard, no public
  exposure, no CDN video restriction.
- **Public access for other people:** a small VPS with generous egress
  (Oracle Cloud Always Free) running the existing Dockerfile.
