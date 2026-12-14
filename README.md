---
title: Rawstream
emoji: 🎥
colorFrom: purple
colorTo: indigo
sdk: docker
app_port: 3000
pinned: false
---

# 🎥 RawStream — Premium Cloud Media Player

[![Deploy to GitHub Pages](https://github.com/abhimshr08/Rawstream/actions/workflows/deploy.yml/badge.svg)](https://github.com/abhimshr08/Rawstream/actions/workflows/deploy.yml)

[![React Version](https://img.shields.io/badge/React-19.2-blue.svg?logo=react)](https://react.dev/)
[![Vite Version](https://img.shields.io/badge/Vite-5.0-6474f2.svg?logo=vite)](https://vite.dev/)

RawStream is a premium, glassmorphic React single-page web application that allows you to stream large video files directly from public Google Drive, Microsoft OneDrive, and BitTorrent magnet URIs/torrents.

It utilizes a high-performance backend transcoding proxy powered by **WebTorrent** and **FFmpeg**, coupled with a modern reactive frontend built on **Vite** and **React** for responsive, low-latency streaming.

---

## 🌐 Live Deployments

*   **Primary Web Application (Frontend)**: [https://abhimshr08.github.io/Rawstream/](https://abhimshr08.github.io/Rawstream/)
    *   *Hosted on GitHub Pages.* This static client features a responsive glassmorphic interface and automatically connects directly to the backend transcoding space without requiring manual connection configuration.
*   **Transcoding & Streaming Server (Backend)**: `https://rawstream-backend.onrender.com`
    *   *Hosted on Render Free tier.* Serves as the primary cloud proxy executing FFmpeg video transcoding, stream resolution, and WebTorrent operations.

---

## 💎 Key Features (V2 React)

### 1. Unified Multi-Source Streaming
*   **Cloud Links:** Parse and stream directly from public Google Drive and Microsoft OneDrive sharing links.
*   **BitTorrent & Magnet URIs:** Stream movies and shows directly from magnet links or by dragging-and-dropping `.torrent` files. Video pieces are downloaded sequentially on-demand using WebTorrent.
*   **Bypass Engine:** Includes a Puppeteer-based stream resolver to bypass Google Drive's stream player restrictions and quota limitations.

### 2. Modern React Architecture
*   **Vite + React Integration:** Built with a modular, reactive component architecture (`src/App.jsx`, `Player.jsx`, `Controls.jsx`, `HistorySidebar.jsx`, `AdminDashboard.jsx`, etc.).
*   **Optimized Performance:** Component state boundaries prevent unnecessary layout reflows, ensuring smooth and responsive playback.

### 3. V2 Premium Visual Enhancements
*   **Ambient Cinema Glow:** Optimized canvas backlight glow captures video frames and draws hardware-accelerated CSS blur behind the player to create an immersive theater atmosphere.
*   **Stacked Notification Toast System:** An interactive, floating toast notification stack that transitions smoothly in from the bottom-right corner.
*   **Dynamic Audio Waveform Visualizer:** Renders a neon canvas-based wave or animated visualizer in the player container when playing audio-only formats or while video streams are buffering.
*   **Visual CPU & Memory Meters:** The administrator control center features dynamic, visually styled RSS/heap memory indicators and CPU load progress meters.
*   **Torrent Metadata Badges:** Codec tags, quality values, and transcoding status details are dynamically generated and displayed in a badge grid below the player.
*   **Subtitles & Quality Settings:** Upload local subtitles (`.srt`, `.vtt`) or load remote WebVTT URLs. Choose resolution qualities (Auto, 720p, 480p) from controls, carrying over current player seek points.

### 4. Playback Adjustments & Locked A/V Sync
*   **Locked A/V Sync:** Uses dynamic audio resampling (`aresample=async=1`), presentation timestamp regeneration (`+genpts`), and output zero-shifting (`avoid_negative_ts make_zero`) to prevent audio-video desynchronization during seeks or buffering.
*   **Conflict-Free Timeline Scrubber:** Custom slider handles scrubbing without timeline snapback during live transcode streaming.
*   **Netflix-Style Playback Resuming:** Playback progress is updated every 5 seconds. If you return to a half-watched video, a prompt offers to resume from where you left off.

---

## 🎞️ Playback Pipeline & Seeking

Video is delivered as **progressive fragmented MP4** by default; **HLS is
opt-in** (`?hls=1`, `?hls=0` to force off, `localStorage` key
`rawstream-hls-mode`, auto-enabled on TV browsers). The pipeline is
built around the constraints of a free Render instance (0.1 CPU, 512 MB, no
persistent disk); the optional HLS output expects a home/VPS machine with real
CPU and disk headroom:

*   **Probe-driven transcoding.** `ffprobe` inspects the source first. Browser-friendly files play natively; FFmpeg is only started when the container or codecs are unsupported (HEVC in Chromium, AC-3/E-AC-3/DTS audio, VC-1, MPEG-2, …).
*   **Remux before re-encode.** Torrent video is stream-copied into fMP4 by default; only genuinely undecodable codecs are re-encoded. Audio is normalised to AAC so audio always plays.
*   **Seek without re-encoding from zero.** The seek offset is passed as an input `-ss`, so FFmpeg starts near the target and the first frame arrives after a few hundred KB.
*   **Warm transcode cache.** Recently visited seek positions stay on disk (LRU, `MAX_ACTIVE_TRANSCODES`, default `3`). Idle encoders are paused rather than killed, so returning to an already-watched position replays instantly with no new FFmpeg process.
*   **Playback-first piece scheduling.** The first playback window is requested before the container index. The file tail is not blindly prefetched: a faststart MP4 keeps `moov` at the front, so pulling the last pieces wasted tens of MB on a cold start. For MP4/MOV the opening bytes are inspected as soon as they arrive; if the `moov` is at the end, only the exact range from the `moov` offset to EOF is selected (above the playback window), otherwise nothing extra is fetched. The MKV/WebM index is only warmed shortly after startup for later seeks. Background `ffprobe` reads (codecs/duration) are tagged and served at low piece priority, so they never steal bandwidth from the player.
*   **Instant reloads.** Resolved `.torrent` metadata is cached under `data/torrent-cache/` (bounded to 250 files), so a second load skips the peer/tracker metadata handshake entirely. On a first load the public metadata caches get up to 1.2s, which is almost always enough on a hit; on a miss the background fetch continues and the buffer is kept for next time.
*   **Piece prefetch while scrubbing.** Dragging the progress bar asks `GET /api/torrent/prefetch` to prioritise an ~8 MB piece window around the target, so the real seek usually finds the bytes already downloaded.
*   **Reusable torrent store.** Downloaded pieces survive server process restarts and are re-verified by WebTorrent on re-add, so a restart does not force a full re-download. (A full Render redeploy still starts with an empty disk.) Stores idle longer than `TORRENT_STORE_TTL_HOURS` (default `24`, `0` disables the store) are pruned.
*   **Bounded resources.** Browsers are served at most 32 MB per range response, and FFmpeg throttles itself once it is `TRANSCODE_MAX_AHEAD_BYTES` (default `96 MB`) ahead of the player.
*   **Self-healing seeks.** A stalled or 404'd torrent stream reloads the player at the same position with a cache-busting `_rs` parameter and re-seeks, instead of leaving playback stuck.

### Optional HLS output

When HLS mode is on, `GET /api/hls/playlist.m3u8` returns a plain VOD playlist
sized to the probed duration. Segments are generated on demand and cached under
`scratch/hls_cache`, evicted LRU when `HLS_CACHE_MAX_MB` (default `1500`) is
exceeded.

*   **Correct timestamps on any source.** Copying streams can only cut on
    keyframes, so it cannot keep contiguous segment boundaries on sources with
    irregular keyframes. Segment 0 is stream-copied; every later segment is
    re-encoded to H.264 + AAC (`libx264 veryfast`, CRF 20) with an exact
    keyframe at the requested boundary, so consecutive segments neither overlap
    nor gap in timestamps. No player-side `#EXT-X-DISCONTINUITY` is needed.
    Trade-off: HLS playback re-encodes; progressive `?hls=0` remains lossless.
*   **Uniform segment length.** The segment length is derived from the source
    GOP once per torrent/file and remembered, so playlist refreshes can't shift
    boundaries. Re-encoded segments match `seg` to within one frame.
*   **Same slider.** HLS uses native `video.currentTime` seeking; progress-bar
    seeks request the segments around the target on demand.
*   **Seek replay.** Segments are independently decodable and cached on disk,
    so a previously visited position replays without re-generating.

On a machine without real CPU, prefer progressive playback. HLS progressive
fallback: if HLS fails fatally, the player falls back to progressive fMP4 for
the rest of the session. Adaptive bitrate and multi-audio/subtitle renditions
are not implemented.

---

## 🛠️ Installation & Setup (Local Development)

### Prerequisites
*   [Node.js](https://nodejs.org/) (v18+)
*   [FFmpeg](https://ffmpeg.org/) and `ffprobe` installed and added to your system's PATH.

### Installation
1.  Clone the repository and navigate into it:
    ```bash
    git clone https://github.com/abhimshr08/Rawstream.git
    cd Rawstream
    ```
2.  Install the package dependencies:
    ```bash
    npm install
    ```
3.  Create a `.env` file in the root directory (optional, for admin settings):
    ```env
    ADMIN_USERNAME=owner
    ADMIN_PASSWORD=your_secure_password
    # Optional: durable accounts and history (see below)
    DATABASE_URL=postgresql://...
    ```

### Durable accounts with Supabase

Render Free containers have an ephemeral disk, so local JSON data disappears on
restart or redeploy. Point RawStream at a Supabase Postgres database to keep
accounts, sessions, and watch history permanently.

1.  Create a project at [supabase.com](https://supabase.com).
2.  In **Project Settings → Database → Connection string**, copy the **Session
    pooler** URI (IPv4). Do not use the anon/public API key for this.
3.  Replace the password placeholder in the URI.
4.  In **Render → rawstream-backend → Environment**, add:
    ```env
    DATABASE_URL=postgresql://postgres.<project-ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres
    ```
5.  Redeploy the backend. On first boot RawStream creates
    `rawstream_private.documents` and migrates any local data that still exists.

Verify with `GET /api/health`: `"storage":"supabase"` and `"durable":true` mean
accounts will survive backend restarts. `SUPABASE_DB_URL` is accepted as an
alias for `DATABASE_URL`.

### Admin access and security

The admin account is **environment-driven**. There is no hidden default in
production, and the stored password is overwritten from the environment on every
boot.

1.  In **Render → rawstream-backend → Environment**, set:
    ```env
    ADMIN_USERNAME=admin
    ADMIN_PASSWORD=<at least 12 mixed characters>
    ```
2.  Save and redeploy. On boot the log prints
    `[AdminSync] Admin user "admin" synchronized successfully.`
3.  Open the frontend, **Sign In** with that exact username and password.
    The header then shows **Admin** (control center) and **Debug** (live console).

If `ADMIN_PASSWORD` is missing or still `admin` in production, RawStream locks
the account with a random password and logs
`admin login is DISABLED until you set a strong ADMIN_PASSWORD.` That is the
usual reason an admin sign-in “doesn’t work” on Render.

Security behaviour:

* Passwords use `scrypt` with a per-user salt; old SHA-256 hashes are upgraded
  on the next successful sign-in.
* Sign-in is throttled per IP (5 failures / 15 min) and per username
  (20 failures / 15 min), so guessing `ADMIN_PASSWORD` over HTTP is impractical.
* The admin panel can **sign out other sessions**; each account keeps at most
  10 live tokens, and admin tokens expire after 7 days.
* Rotating `ADMIN_PASSWORD` in the environment and redeploying revokes every
  existing admin token.
* Admin deletes and session revocations are written to the backend log as
  `[AdminAudit]` entries.

Local development (no `NODE_ENV=production`/Render/Railway) falls back to
`admin` / `admin`. Never expose a local instance to the internet with that
default.

### Running Locally
*   **Development Server (Vite + Dev Middleware):**
    ```bash
    npm run dev
    ```
    Open `http://localhost:5173`; the Vite proxy forwards `/api` requests to the
    Express torrent server on port 3000. Run `npm start` in a second terminal.
*   **Production Build & Node Server:**
    ```bash
    npm run build
    npm start
    ```
    Open `http://localhost:3000` to stream.

### Run from a home machine (free, no bandwidth cap)

This is the free replacement for a suspended Render backend: the video bytes
come from your own machine instead of a metered PaaS.

1.  Install the tools (macOS): `brew install node ffmpeg yt-dlp`
2.  Create the config:
    ```bash
    cp deploy/home/env.example .env
    # edit .env and set a long ADMIN_PASSWORD
    ```
3.  Build and start:
    ```bash
    npm ci
    npm run build
    ./deploy/home/start.sh
    ```
4.  **TV / devices on the same Wi-Fi** use the LAN address directly:
    ```
    http://<LAN-IP>:3000
    ```
    Find it with `ipconfig getifaddr en0` (macOS) or `hostname -I` (Linux).
    Allow incoming connections for `node` if the OS firewall asks.
5.  **Remote access** (default: **Tailscale Serve**):
    - **[Tailscale Serve](deploy/tailscale/README.md)** — the recommended way to
      reach your home backend from GitHub Pages, your phone, or laptop. It gives
      you a private `https://<machine>.<tailnet>.ts.net` URL with a real
      certificate, no public exposure, and no CDN video restrictions. Viewers
      need the Tailscale app and access to your tailnet. This replaces the old
      Cloudflare quick tunnel (`trycloudflare.com`), which had no uptime
      guarantee, a 200-request cap, and a changing URL on every restart.
    - **[Cloudflare Tunnel](deploy/cloudflared/README.md)** — kept only as an
      optional testing path. Cloudflare's free terms restrict proxying video
      through their CDN, and quick tunnel URLs change on every restart. Use the
      LAN address for TV and treat Cloudflare as occasional-access only.
6.  Keep it running after logout/reboot: copy
    `deploy/home/com.rawstream.server.plist.example` to
    `~/Library/LaunchAgents/com.rawstream.server.plist`, replace `__REPO__`,
    then `launchctl load -w ...`. The plist runs `caffeinate -s` so the Mac
    stays awake while serving.

A laptop that sleeps stops serving. For an always-on setup use a desktop/mini
PC, or prevent sleep while plugged in (`caffeinate -s`). Accounts/history live
in `data/`; point `DATABASE_URL` at Supabase if you want them to survive a
machine rebuild.

> **LAN HTTP and browser security:** `http://192.168.x.x` is not a secure
> context, so browser WebRTC/P2P and client-side `.torrent` parsing are
> unavailable. That is fine for the TV workflow: use **magnet links** with
> **Server Stream**, which is the default on TVs. Use HTTPS (Tailscale Serve,
> tunnel, or a local certificate) if you need P2P or `.torrent` uploads.

**Keeping the GitHub Pages UI?** Point it at your Tailscale backend once:
```
https://abhimshr08.github.io/Rawstream/?api=https://<machine>.<tailnet>.ts.net
```
`?api=reset` clears the saved override. When the UI and API are served from the
same origin (home server, LAN, Tailscale), no override is needed.


## 🦭 Share with friends over Tailscale

Tailscale Serve lets friends or family watch from your home backend without
exposing port 3000 to the public internet.

### 1. On the home machine

Install Tailscale and log in:

```bash
brew install --cask tailscale
open -a Tailscale
tailscale up
```

Then start RawStream (the script configures Tailscale Serve automatically):

```bash
./deploy/home/start.sh
```

The script prints your backend URL, e.g.:
```
🔗 Backend reachable at: https://abhisheks-macbook-air.<tailnet>.ts.net
```

### 2. On your friends' devices

Each person installs the Tailscale app and accepts your invite (or joins via a
shared device). Once they're in your tailnet, they open:

```
https://abhimshr08.github.io/Rawstream/?api=https://<machine>.<tailnet>.ts.net
```

Or they set the **Server address** in Settings to that `ts.net` URL.

### 3. Plan limits

Tailscale **Personal (free)** is for non-commercial use, up to 6 users, and
unlimited devices. If you need more, see Tailscale's pricing for larger plans.

Do **not** use `tailscale funnel` — it publishes to the public internet with
non-configurable bandwidth limits and no access control.

---

## 📂 Configuration & Permissions

Source cloud links must be shared publicly for RawStream to pull their streams.

### Google Drive
1.  Right-click the video file in Google Drive -> **Share**.
2.  Under *General Access*, change from *Restricted* to **Anyone with the link can view**.
3.  Copy the link and paste it into RawStream.

### Microsoft OneDrive
1.  Select the file in OneDrive -> Click **Share** at the top.
2.  Ensure the setting is set to **"Anyone with the link can view"** (public).
3.  Copy the link and paste it into RawStream.

---

## ⌨️ Keyboard Shortcuts

| Key | Action |
| --- | --- |
| <kbd>Space</kbd> / <kbd>K</kbd> | Play / Pause |
| <kbd>←</kbd> / <kbd>→</kbd> | Skip backward / forward 10 seconds |
| <kbd>↑</kbd> / <kbd>↓</kbd> | Increase / decrease volume by 10% |
| <kbd>M</kbd> | Mute / Unmute audio |
| <kbd>F</kbd> | Toggle Fullscreen |
| <kbd>T</kbd> | Toggle Theater Mode |
 
