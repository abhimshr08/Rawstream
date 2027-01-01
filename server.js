/**
 * RawStream — Production Server
 * Serves the Vite-built frontend and all /api/* streaming endpoints.
 * Works on any host that has yt-dlp and ffmpeg in PATH (or set via env vars).
 */

import express from 'express';
import { fileURLToPath } from 'url';
import path from 'path';
import { Readable } from 'stream';
import { exec, execFile, spawn } from 'child_process';
import util from 'util';
import { createRequire } from 'module';
import os from 'os';
import WebTorrent from 'webtorrent';
import parseTorrent from 'parse-torrent';
import fs from 'fs';
import crypto from 'crypto';
import { EventEmitter } from 'events';
import { Pool } from 'pg';
import https from 'https';

process.on('uncaughtException', (err) => {
  console.error('[Uncaught Exception]:', err.message, err.stack);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Unhandled Rejection]:', reason);
});

const execPromise = util.promisify(exec);
const execFilePromise = util.promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load local .env file if it exists (for local development, as dotenv is not installed)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, 'utf8');
  envContent.split('\n').forEach(line => {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      const parts = trimmed.split('=');
      const key = parts[0].trim();
      const val = parts.slice(1).join('=').trim().replace(/^['"]|['"]$/g, '');
      if (key) {
        process.env[key] = val;
      }
    }
  });
}

const PORT = process.env.PORT || 3000;
const HTTPS_PORT = process.env.HTTPS_PORT || 3443;
const CERTS_DIR = path.join(__dirname, '.certs');

// ─── Torrent Manager ───────────────────────────────────────────────────────────
let torrentClient = null;
const activeTorrents = new Map(); // key: infoHash (lowercased), value: { torrent, lastAccessed: timestamp }
// Serializes concurrent adds for the same infoHash. `/api/torrent/info`,
// `/api/probe` and `/api/torrent/stream` can all call addTorrent() at once; a
// second client.add() would re-open (truncate) the same on-disk store while the
// first torrent's bitfield still marks those pieces verified, so reads return
// zero bytes and the browser reports PIPELINE_ERROR_DECODE.
const pendingTorrentAdds = new Map(); // infoHash -> Promise<Torrent>
// Remember the exact source (magnet with trackers/peer hints) used for each
// torrent so a request that arrives after a process restart can re-add it
// without relying on DHT alone. Persisted under DATA_DIR when available.
const torrentSources = new Map(); // infoHash -> magnet/torrent source
let torrentSourcesLoaded = false;
function loadTorrentSources() {
  if (torrentSourcesLoaded) return;
  torrentSourcesLoaded = true;
  try {
    const p = path.join(DATA_DIR, 'torrent-sources.json');
    if (!fs.existsSync(p)) return;
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    for (const [hash, source] of Object.entries(data || {})) {
      if (typeof source === 'string' && source) torrentSources.set(hash.toLowerCase(), source);
    }
  } catch (e) { /* best effort */ }
}
function persistTorrentSources() {
  try {
    // Keep the file small: only the most recent sources matter.
    const entries = [...torrentSources.entries()].slice(-200);
    fs.writeFileSync(path.join(DATA_DIR, 'torrent-sources.json'), JSON.stringify(Object.fromEntries(entries), null, 2));
  } catch (e) { /* best effort */ }
}

// Resolved .torrent metadata is cached on disk. Adding from this buffer skips
// the whole peer/tracker metadata handshake, which is the slowest part of a
// cold start on a free-tier host (and it survives process restarts).
function torrentCacheFile(infoHash) {
  return path.join(DATA_DIR, 'torrent-cache', `${String(infoHash).toLowerCase()}.torrent`);
}

function readCachedTorrent(infoHash) {
  try {
    const file = torrentCacheFile(infoHash);
    if (!fs.existsSync(file)) return null;
    const buffer = fs.readFileSync(file);
    return buffer.length > 0 && buffer[0] === 100 ? buffer : null; // 'd'
  } catch (e) {
    return null;
  }
}

function writeCachedTorrent(infoHash, buffer) {
  if (!infoHash || !buffer || !buffer.length || buffer[0] !== 100) return;
  try {
    const dir = path.join(DATA_DIR, 'torrent-cache');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const target = torrentCacheFile(infoHash);
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, target);

    // Bound the cache: drop the least recently written metadata files.
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.torrent'));
    if (files.length > 250) {
      files
        .map(f => ({ f, mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => a.mtime - b.mtime)
        .slice(0, files.length - 200)
        .forEach(({ f }) => { try { fs.unlinkSync(path.join(dir, f)); } catch (e) {} });
    }
  } catch (e) { /* best effort */ }
}

// Classify an MP4 from its first boxes. A "faststart" file puts `moov` before
// `mdat`; a normal file puts it after. When it is after `mdat`, the box sizes
// give the exact byte offset of the moov, so the tail can be fetched from there
// instead of blindly pulling the last N pieces (which may include tens of MB
// of media the player does not need to start).
function parseMp4Layout(buf) {
  let offset = 0;
  let rel = 0;
  while (offset + 8 <= buf.length) {
    let size = buf.readUInt32BE(offset);
    const type = buf.toString('latin1', offset + 4, offset + 8);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > buf.length) return null;
      size = Number(buf.readBigUInt64BE(offset + 8));
      header = 16;
    }
    if (type === 'moov') {
      return {
        faststart: true,
        moovOffset: rel,
        moovEnd: size >= header ? rel + size : null
      };
    }
    if (type === 'mdat') {
      if (size === 0) return { faststart: false, moovOffset: null };
      return { faststart: false, moovOffset: rel + size };
    }
    if (size === 0 || size < header) return null;
    rel += size;
    offset += size;
  }
  return null;
}

// Read an absolute byte range out of already-verified torrent pieces. This
// never asks the torrent for new data, so it cannot disturb piece scheduling.
function readTorrentRange(torrent, absStart, length, cb) {
  try {
    const pieceLength = torrent.pieceLength || 1;
    const first = Math.floor(absStart / pieceLength);
    const last = Math.floor((absStart + length - 1) / pieceLength);
    if (!torrent.bitfield || first < 0 || last >= torrent.pieces.length) {
      cb(null);
      return;
    }
    const buffers = [];
    let remaining = last - first + 1;
    let done = false;
    for (let i = first; i <= last; i++) {
      if (!torrent.bitfield.get(i)) { cb(null); return; }
      torrent.store.get(i, {}, (err, buf) => {
        if (done) return;
        if (err || !buf) { done = true; cb(null); return; }
        buffers[i - first] = buf;
        if (--remaining === 0) {
          done = true;
          const joined = Buffer.concat(buffers);
          const start = absStart - first * pieceLength;
          cb(joined.subarray(start, start + length));
        }
      });
    }
  } catch (e) {
    cb(null);
  }
}

// Wait for the opening bytes (already being downloaded for playback), classify
// the MP4, and only then fetch the tail if the moov really is at the end.
function scheduleMp4LayoutCheck(torrent, fileOffset, fileLength, fileEndPiece, priority) {
  if (!torrent || torrent.destroyed || torrent._rsMp4LayoutChecked) return;
  torrent._rsMp4LayoutChecked = true;
  const deadline = Date.now() + 12000;
  const tick = () => {
    if (torrent.destroyed || Date.now() > deadline) return;
    readTorrentRange(torrent, fileOffset, 64 * 1024, (buf) => {
      if (!buf) { setTimeout(tick, 200); return; }
      const layout = parseMp4Layout(buf);
      if (!layout) { setTimeout(tick, 200); return; }
      if (layout.faststart) {
        console.log('[TorrentStream] MP4 is faststart — tail not fetched');
        return;
      }
      if (layout.moovOffset == null) {
        console.log('[TorrentStream] MP4 layout unknown — leaving the tail to the client');
        return;
      }
      try {
        const pieceLength = torrent.pieceLength || 1;
        // Guard against files with several mdat boxes: if the computed tail is
        // implausibly large it is not just the moov, so fall back to the last
        // few pieces instead of promoting a huge range.
        const tailBytes = fileLength - layout.moovOffset;
        const uncertain = tailBytes <= 0 || tailBytes > 32 * 1024 * 1024;
        const moovPiece = uncertain
          ? Math.max(0, fileEndPiece - 6)
          : Math.max(0, Math.min(fileEndPiece, Math.floor((fileOffset + layout.moovOffset) / pieceLength)));
        // Outrank the playback window (255): without the moov the player cannot
        // start at all, and the client would otherwise download the whole
        // opening window before reaching the tail.
        torrent.select(moovPiece, fileEndPiece, priority + 1);
        console.log(`[TorrentStream] MP4 moov at byte ${layout.moovOffset}${uncertain ? ' (uncertain)' : ''} — selecting tail from piece ${moovPiece}`);
      } catch (e) { /* selection races are harmless */ }
    });
  };
  setTimeout(tick, 100);
}

const DEFAULT_IDLE_UPLOAD_LIMIT = 128 * 1024; // 128 KB/s cap when no torrent is actively downloading
const DEFAULT_ACTIVE_UPLOAD_LIMIT = 512 * 1024; // 512 KB/s cap while downloading so home router NAT/Funnel never starves

function syncUploadThrottle() {
  if (!torrentClient || torrentClient.destroyed || typeof torrentClient.throttleUpload !== 'function') return;
  const hasActiveDownload = [...activeTorrents.values()].some(
    (entry) => entry?.torrent && !entry.torrent.destroyed && !entry.torrent.done && (entry.torrent._activeStreamCount || 0) > 0
  );
  // Cap active upload instead of running uncapped (-1): uncapped swarm uploads saturate
  // consumer Wi-Fi uplinks/NAT tables and stall Tailscale Funnel + DNS on mobile clients.
  torrentClient.throttleUpload(hasActiveDownload ? DEFAULT_ACTIVE_UPLOAD_LIMIT : DEFAULT_IDLE_UPLOAD_LIMIT);
}

let wakeLockProc = null;
let wakeLockReleaseTimer = null;

function syncStreamWakeLock() {
  if (process.platform !== 'darwin') return;
  const hasActiveStream = [...activeTorrents.values()].some(
    (e) => e?.torrent && !e.torrent.destroyed && (e.torrent._activeStreamCount || 0) > 0
  );
  const hasActiveTranscode = [...activeTranscodes.values()].some((s) => s && !s.destroyed);
  const activeNow = hasActiveStream || hasActiveTranscode;

  if (activeNow) {
    if (wakeLockReleaseTimer) {
      clearTimeout(wakeLockReleaseTimer);
      wakeLockReleaseTimer = null;
    }
    if (!wakeLockProc) {
      try {
        wakeLockProc = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
        wakeLockProc.on('error', () => { wakeLockProc = null; });
        wakeLockProc.on('exit', () => { wakeLockProc = null; });
        if (typeof wakeLockProc.unref === 'function') wakeLockProc.unref();
      } catch (e) {
        wakeLockProc = null;
      }
    }
  } else if (wakeLockProc && !wakeLockReleaseTimer) {
    wakeLockReleaseTimer = setTimeout(() => {
      wakeLockReleaseTimer = null;
      if (wakeLockProc) {
        try { wakeLockProc.kill('SIGTERM'); } catch (e) {}
        wakeLockProc = null;
      }
    }, 60000);
    if (typeof wakeLockReleaseTimer.unref === 'function') wakeLockReleaseTimer.unref();
  }
}

async function getTorrentClient() {
  if (!torrentClient) {
    torrentClient = new WebTorrent({
      dht: {
        bootstrap: [
          'router.bittorrent.com:6881',
          'router.utorrent.com:6881',
          'dht.transmissionbt.com:6881',
          'dht.aelitis.com:6881'
        ]
      },
      // Bounded peer pool + PEX + adaptive upload: avoids router NAT table exhaustion on home Wi-Fi.
      maxConns: 90,
      utPex: true,
      utp: true,
      seedOutgoingConnections: true,
      uploadLimit: DEFAULT_IDLE_UPLOAD_LIMIT,
      alwaysChokeSeeders: true,
      tracker: {
        rtcConfig: {
          iceServers: [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:global.stun.twilio.com:3478' }
          ]
        }
      }
    });
    void refreshLiveTrackers().catch(() => {});
    torrentClient.on('error', (err) => {
      console.error('[WebTorrent Client Error]:', err.message);
    });
    // Try to patch internal race-conditions in WebTorrent where:
    // 1. A piece can become `null` and internal `_request` throws when calling `.reserve()` on it.
    // 2. Internal `_updateWire` -> `trySelectWire` -> `speedRanker` reads `missing` on a `null` piece.
    // We wrap these internal methods dynamically at runtime to avoid crashing the host process.
    try {
      const module = await import('webtorrent/lib/torrent.js');
      const TorrentClass = module?.default || module;
      
      const PLACEHOLDER = { missing: 0, _isPlaceholder: true };

      // A destroyed/GC'd torrent can briefly expose `pieces === null` while a
      // tracker announce or status read is in flight. The stock `downloaded`
      // getter dereferences `this.pieces.length` unconditionally, which throws
      // from inside a timer and can wedge the download loop. Make it null-safe.
      const downloadedDesc = TorrentClass && TorrentClass.prototype
        ? Object.getOwnPropertyDescriptor(TorrentClass.prototype, 'downloaded')
        : null;
      if (downloadedDesc && downloadedDesc.get && !downloadedDesc.get.__patched) {
        // Reimplement the getter instead of delegating: the stock version reads
        // `piece.length` for every unverified index, and `pieces[index]` can be
        // null while a torrent is being torn down. Counting a null piece as
        // fully missing keeps tracker announces and /status working.
        const safeDownloaded = function () {
          if (!this.pieces || !this.bitfield) return 0;
          let downloaded = 0;
          const len = this.pieces.length;
          for (let index = 0; index < len; ++index) {
            if (this.bitfield.get(index)) {
              downloaded += (index === len - 1) ? this.lastPieceLength : this.pieceLength;
            } else {
              const piece = this.pieces[index];
              if (piece && typeof piece.length === 'number' && typeof piece.missing === 'number') {
                downloaded += (piece.length - piece.missing);
              }
            }
          }
          return downloaded;
        };
        safeDownloaded.__patched = true;
        Object.defineProperty(TorrentClass.prototype, 'downloaded', {
          configurable: true,
          enumerable: downloadedDesc.enumerable,
          get: safeDownloaded
        });
        console.log('[WebTorrent Patch] Successfully patched Torrent.downloaded');
      }

      if (TorrentClass && TorrentClass.prototype && !TorrentClass.prototype._request?.__patched) {
        const orig = TorrentClass.prototype._request;
        TorrentClass.prototype._request = function (wire, index, hotswap) {
          try {
            if (!this.pieces || this.pieces.length === 0) {
              return false;
            }
            const piece = this.pieces[index];
            if (!piece || piece._isPlaceholder) {
              return false;
            }
            return orig.call(this, wire, index, hotswap);
          } catch (e) {
            console.error('[WebTorrent Patch] Caught _request error:', e && e.message, e && e.stack);
            return false;
          }
        };
        TorrentClass.prototype._request.__patched = true;
        console.log('[WebTorrent Patch] Successfully patched Torrent._request');
      }

      if (TorrentClass && TorrentClass.prototype && !TorrentClass.prototype._updateWire?.__patched) {
        const origUpdateWire = TorrentClass.prototype._updateWire;
        TorrentClass.prototype._updateWire = function (wire) {
          if (!this.pieces || this.pieces.length === 0) {
            return origUpdateWire.call(this, wire);
          }
          // Guard against re-entrancy: a nested call must not re-swap pieces and
          // restore a placeholder array, which could leak a null/non-array
          // `pieces` into tracker announces.
          if (this.__rawstreamSwappingPieces) {
            return origUpdateWire.call(this, wire);
          }
          const hasNulls = this.pieces.some(p => p === null);
          if (!hasNulls) {
            return origUpdateWire.call(this, wire);
          }
          const realPieces = this.pieces;
          this.__rawstreamSwappingPieces = true;
          this.pieces = realPieces.map(p => p === null ? PLACEHOLDER : p);
          try {
            return origUpdateWire.call(this, wire);
          } finally {
            this.pieces = realPieces;
            this.__rawstreamSwappingPieces = false;
          }
        };
        TorrentClass.prototype._updateWire.__patched = true;
        console.log('[WebTorrent Patch] Successfully patched Torrent._updateWire');
      }

      // Node 17+ removes native OpenSSL RC4, causing bittorrent-protocol's JS
      // fallback in mse.js to XOR buffers in place. Clone outgoing views when
      // MSE is active so shared torrent.bitfield.buffer and CacheChunkStore
      // buffers are never scrambled in place.
      const protoMod = await import('bittorrent-protocol');
      const WireClass = protoMod?.default || protoMod;
      if (WireClass?.prototype && !WireClass.prototype._push?.__patched) {
        const origPush = WireClass.prototype._push;
        WireClass.prototype._push = function (data) {
          if (this._encryptor?._isEncrypted && data && ArrayBuffer.isView(data)) {
            data = new Uint8Array(data);
          }
          return origPush.call(this, data);
        };
        WireClass.prototype._push.__patched = true;
        console.log('[WebTorrent Patch] Successfully patched Wire._push (MSE copy-on-write)');
      }
    } catch (e) {
      console.warn('[WebTorrent Patch] Patch failed:', e && e.message);
    }
  }
  return torrentClient;
}

const DEFAULT_TRACKERS = [
  // HTTP / HTTPS trackers
  'http://tracker.opentrackr.org:1337/announce',
  'http://tracker.openbittorrent.com:80/announce',
  'http://p4p.arenabg.com:1337/announce',
  'https://tracker.gbitt.info/announce',
  'https://137.abcvg.info/announce',
  'https://tracker.lilithraws.org/announce',
  'https://tracker.tamersunion.org/announce',
  // UDP trackers
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://tracker.openbittorrent.com:80/announce',
  // WebSocket trackers (WebTorrent compatible)
  'wss://tracker.openwebtorrent.com',
  'wss://tracker.btorrent.xyz',
  'wss://tracker.fastcast.nz'
];

const LIVE_TRACKER_SOURCES = [
  'https://raw.githubusercontent.com/ngosang/trackerslist/master/trackers_best.txt',
  'https://cdn.jsdelivr.net/gh/ngosang/trackerslist@master/trackers_best.txt'
];
const LIVE_TRACKER_REFRESH_MS = 6 * 60 * 60 * 1000;
const MAX_LIVE_TRACKERS = 24;
let liveTrackers = [...DEFAULT_TRACKERS];
let liveTrackersFetchedAt = 0;
let liveTrackersFetchPromise = null;

function getEffectiveTrackers() {
  return liveTrackers;
}

async function refreshLiveTrackers(force = false) {
  if (!force && liveTrackersFetchedAt > 0 && (Date.now() - liveTrackersFetchedAt) < LIVE_TRACKER_REFRESH_MS) {
    return liveTrackers;
  }
  if (liveTrackersFetchPromise) return liveTrackersFetchPromise;

  liveTrackersFetchPromise = (async () => {
    for (const sourceUrl of LIVE_TRACKER_SOURCES) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await fetch(sourceUrl, { signal: controller.signal });
        if (!res.ok) continue;
        const text = await res.text();
        const merged = [];
        const seen = new Set();
        const pushUnique = (rawUrl) => {
          const clean = String(rawUrl || '').trim();
          if (!/^(https?|udp|wss?):\/\/[^\s/$.?#].[^\s]*$/i.test(clean)) return;
          const norm = clean.replace(/\/+$/, '').toLowerCase();
          if (seen.has(norm)) return;
          seen.add(norm);
          merged.push(clean);
        };
        for (const base of DEFAULT_TRACKERS) pushUnique(base);
        for (const line of text.split(/\r?\n/)) {
          if (merged.length >= MAX_LIVE_TRACKERS) break;
          pushUnique(line);
        }
        if (merged.length > DEFAULT_TRACKERS.length) {
          liveTrackers = merged;
          liveTrackersFetchedAt = Date.now();
          console.log(`[Trackers] Refreshed live tracker pool (${liveTrackers.length} trackers)`);
          return liveTrackers;
        }
      } catch (e) {
        // Ignore transient network errors and try next mirror
      } finally {
        clearTimeout(timeout);
      }
    }
    return liveTrackers;
  })().finally(() => {
    liveTrackersFetchPromise = null;
  });

  return liveTrackersFetchPromise;
}

function reannounceTorrent(torrent, { enrichIfLowPeers = true, reason = '' } = {}) {
  if (!torrent || torrent.destroyed || !torrent.discovery) return false;
  try {
    const discovery = torrent.discovery;
    const numPeers = Number(torrent.numPeers || (Array.isArray(torrent.wires) ? torrent.wires.length : 0));

    // When peers are scarce on a public torrent, append newly fetched trackers
    // once and rebuild discovery's Tracker client cleanly.
    if (enrichIfLowPeers && numPeers <= 2 && !torrent.private && discovery.tracker && !torrent._extraTrackersEnriched) {
      void refreshLiveTrackers().catch(() => {});
      const existing = new Set(
        (Array.isArray(discovery._announce) ? discovery._announce : []).map((u) => String(u).replace(/\/+$/, '').toLowerCase())
      );
      const additions = getEffectiveTrackers().filter((u) => !existing.has(String(u).replace(/\/+$/, '').toLowerCase()));
      if (additions.length > 0 && Array.isArray(discovery._announce) && typeof discovery._createTracker === 'function') {
        discovery._announce = discovery._announce.concat(additions);
        if (Array.isArray(torrent.announce)) {
          torrent.announce = Array.from(new Set(torrent.announce.concat(additions)));
        }
        const oldTracker = discovery.tracker;
        try {
          oldTracker.stop();
          oldTracker.removeListener('warning', discovery._onWarning);
          oldTracker.removeListener('error', discovery._onError);
          oldTracker.removeListener('peer', discovery._onTrackerPeer);
          oldTracker.removeListener('update', discovery._onTrackerAnnounce);
          oldTracker.destroy(() => {});
        } catch (e) { /* best effort cleanup */ }
        discovery.tracker = discovery._createTracker();
        torrent._extraTrackersEnriched = true;
        console.log(`[TorrentManager] Enriched ${torrent.name || torrent.infoHash} with +${additions.length} live trackers${reason ? ` (${reason})` : ''}`);
        if (discovery.dht && typeof discovery._dhtAnnounce === 'function') {
          try { discovery._dhtAnnounce(); } catch (e) {}
        }
        return true;
      }
      if (liveTrackersFetchedAt > 0) torrent._extraTrackersEnriched = true;
    }

    if (discovery.tracker && typeof discovery.tracker.update === 'function') {
      discovery.tracker.update();
    }
    if (!torrent.private && discovery.dht && typeof discovery._dhtAnnounce === 'function') {
      discovery._dhtAnnounce();
    }
    return true;
  } catch (e) {
    return false;
  }
}

function evictDeadWires(torrent, { minWiresToEvict = 35, cooldownMs = 30000, zeroByteIdleMs = 30000, stalledIdleMs = 45000, maxDropPerSweep = 12 } = {}) {
  if (!torrent || torrent.destroyed || torrent.done || !Array.isArray(torrent.wires) || torrent.wires.length <= minWiresToEvict) {
    return 0;
  }
  const now = Date.now();
  if (now - (torrent._lastWireEvictAt || 0) < cooldownMs) {
    return 0;
  }
  torrent._lastWireEvictAt = now;
  let dropped = 0;
  for (const wire of torrent.wires.slice(0)) {
    if (!wire._rsConnectedAt) wire._rsConnectedAt = now;
    if (wire._rsLastByteAt === undefined) wire._rsLastByteAt = wire._rsConnectedAt;
    if (wire._rsLastBytes === undefined) wire._rsLastBytes = Number(wire.downloaded || 0);

    const dl = Number(wire.downloaded || 0);
    if (dl > wire._rsLastBytes) {
      wire._rsLastBytes = dl;
      wire._rsLastByteAt = now;
      continue;
    }

    const connectedAge = now - wire._rsConnectedAt;
    if (connectedAge < zeroByteIdleMs) continue;

    const dlSpeed = typeof wire.downloadSpeed === 'function' ? wire.downloadSpeed() : 0;
    if (!wire.peerChoking && dlSpeed > 4096) continue;
    // Give freshly unchoked peers with active outgoing requests a brief window to deliver.
    if (!wire.peerChoking && Array.isArray(wire.requests) && wire.requests.length > 0 && connectedAge < 45000) {
      continue;
    }

    const deadZeroBytes = dl === 0 && connectedAge >= zeroByteIdleMs;
    const stalledPeer = (now - wire._rsLastByteAt) >= stalledIdleMs && dlSpeed < 1024;
    if (deadZeroBytes || stalledPeer) {
      try {
        wire.destroy();
        dropped++;
      } catch (e) { /* ignore */ }
      if (dropped >= maxDropPerSweep) break;
    }
  }
  if (dropped > 0) {
    console.log(`[TorrentManager] Evicted ${dropped} dead/stalled wire(s) from ${torrent.name || torrent.infoHash}`);
  }
  return dropped;
}

function ensureMagnetTrackers(magnet) {
  if (!magnet || !magnet.startsWith('magnet:?')) return magnet;

  const existingTrackers = new Set();
  const trMatches = magnet.match(/tr=[^&]*/g) || [];
  for (const match of trMatches) {
    try {
      const decoded = decodeURIComponent(match.slice(3)).toLowerCase();
      existingTrackers.add(decoded);
    } catch (e) {}
  }

  const addedTrackers = [];
  for (const tracker of getEffectiveTrackers()) {
    if (!existingTrackers.has(tracker.toLowerCase())) {
      addedTrackers.push(tracker);
    }
  }

  if (addedTrackers.length > 0) {
    const separator = magnet.includes('&') || magnet.includes('?') ? '&' : '?';
    const trackerParams = addedTrackers.map(t => `tr=${encodeURIComponent(t)}`).join('&');
    return `${magnet}${separator}${trackerParams}`;
  }

  return magnet;
}

function cleanOldTorrents() {
  const MAX_TORRENTS = 8;
  if (activeTorrents.size <= MAX_TORRENTS) return;

  const now = Date.now();
  let oldestKey = null;
  let oldestTime = Infinity;
  // Pass 1: protect actively streaming torrents AND newly-added torrents still resolving metadata
  for (const [key, value] of activeTorrents.entries()) {
    if (value.torrent?._activeStreamCount > 0) continue;
    if (!value.torrent?.ready && now - value.lastAccessed < 90000) continue;
    if (value.lastAccessed < oldestTime) {
      oldestTime = value.lastAccessed;
      oldestKey = key;
    }
  }
  // Pass 2: if still over cap with only non-streaming entries, fall back to idle ready entries
  if (!oldestKey) {
    for (const [key, value] of activeTorrents.entries()) {
      if (value.torrent?._activeStreamCount > 0) continue;
      if (value.lastAccessed < oldestTime) {
        oldestTime = value.lastAccessed;
        oldestKey = key;
      }
    }
  }
  if (!oldestKey) {
    for (const [key, value] of activeTorrents.entries()) {
      if (value.lastAccessed < oldestTime) {
        oldestTime = value.lastAccessed;
        oldestKey = key;
      }
    }
  }

  if (oldestKey) {
    const entry = activeTorrents.get(oldestKey);
    activeTorrents.delete(oldestKey);
    console.log(`[TorrentManager] Evicting LRU torrent from memory: ${entry.torrent.name || oldestKey}`);
    // Evict from memory only. Destroying the store here deleted the downloads
    // of an earlier torrent whenever a new one was opened, so returning to
    // it started from zero. Keep the pieces on disk; the startup TTL prune is
    // the only place that reclaims space.
    try {
      entry.torrent.destroy({ destroyStore: false });
    } catch (e) { /* ignore */ }
  }
}

const IDLE_TORRENT_UNLOAD_MS = 15 * 60 * 1000;
const idleTorrentSweepTimer = setInterval(() => {
  const now = Date.now();
  for (const [hash, entry] of activeTorrents.entries()) {
    const t = entry?.torrent;
    if (!t || t.destroyed) {
      activeTorrents.delete(hash);
      continue;
    }
    if ((t._activeStreamCount || 0) > 0) continue;
    const hasActiveTranscode = [...activeTranscodes.values()].some(
      (s) => s && !s.destroyed && s.infoHash === (t.infoHash || hash).toLowerCase()
    );
    if (hasActiveTranscode) continue;
    if (now - (entry.lastAccessed || 0) < IDLE_TORRENT_UNLOAD_MS) continue;
    activeTorrents.delete(hash);
    if (t._focusTimer) {
      clearInterval(t._focusTimer);
      t._focusTimer = null;
    }
    console.log(`[TorrentManager] Unloading idle torrent from memory (pieces kept on disk): ${t.name || hash}`);
    try {
      t.destroy({ destroyStore: false });
    } catch (e) { /* ignore */ }
  }
  syncStreamWakeLock();
}, 60 * 1000);
if (typeof idleTorrentSweepTimer.unref === 'function') idleTorrentSweepTimer.unref();

function ensureFocusTimer(torrent) {
  if (!torrent || torrent.destroyed || torrent._focusTimer) return;
  torrent._focusTimer = setInterval(() => {
    if (!torrent || torrent.destroyed || (torrent._activeStreamCount || 0) <= 0 || torrent.done) {
      clearInterval(torrent._focusTimer);
      if (torrent) torrent._focusTimer = null;
      return;
    }
    focusActiveTorrent(torrent);
  }, 15000);
}

function focusActiveTorrent(torrent) {
  if (!torrent || torrent.destroyed) return;
  try {
    const activeHash = (torrent.infoHash || '').toLowerCase();
    for (const entry of activeTorrents.values()) {
      const other = entry?.torrent;
      if (!other || other === torrent || other.destroyed) continue;
      if ((other._activeStreamCount || 0) > 0) continue;
      other._readaheadSelection = null;
      if (other.pieces?.length) {
        try { other.deselect(0, other.pieces.length - 1); } catch (e) {}
      }
      // Disconnect excess wires on idle background torrents so sockets stay free
      if (Array.isArray(other.wires) && other.wires.length > 0) {
        for (const w of other.wires.slice(0)) {
          try { w.destroy(); } catch (e) {}
        }
      }
    }
    // Immediately retire idle FFmpeg transcodes from other torrents so they
    // never keep background piece requests or CPU busy after switching movies.
    for (const [key, session] of activeTranscodes.entries()) {
      if (!session || session.destroyed) continue;
      if (session.clientsCount <= 0 && session.infoHash && session.infoHash !== activeHash) {
        try {
          if (session.idleTimeout) clearTimeout(session.idleTimeout);
          session.destroy();
          activeTranscodes.delete(key);
        } catch (e) {}
      }
    }
    const now = Date.now();
    if (!torrent.done && ((torrent.downloadSpeed || 0) < 128 * 1024 || (Array.isArray(torrent.wires) && torrent.wires.length > 40))) {
      evictDeadWires(torrent, { minWiresToEvict: (torrent.downloadSpeed || 0) < 128 * 1024 ? 8 : 35 });
    }
    if (!torrent.done && ((torrent.downloadSpeed || 0) < 50 * 1024 || (torrent.numPeers || 0) <= 2) && now - (torrent._lastFocusAnnounceAt || 0) > 15000) {
      torrent._lastFocusAnnounceAt = now;
      // Re-assert critical priority on up to 3 missing pieces in the active playback range
      // so multi-piece MP4 moov atoms (like 4-6MB opening headers) never starve.
      const reqRange = torrent._lastRequestedRange;
      if (reqRange && torrent.bitfield && torrent.pieces?.length) {
        for (let p = reqRange.startPiece; p <= reqRange.servedEndPiece && p < torrent.pieces.length; p++) {
          if (!torrent.bitfield.get(p)) {
            try {
              torrent.select(p, Math.min(reqRange.servedEndPiece, p + 6), 255);
              if (typeof torrent.critical === 'function') {
                torrent.critical(p, Math.min(reqRange.servedEndPiece, p + 2));
              }
            } catch (e) {}
            break;
          }
        }
      }
      reannounceTorrent(torrent, { enrichIfLowPeers: true, reason: 'focus' });
    }
  } catch (e) { /* ignore */ }
}

// ─── Persistent torrent metadata cache ────────────────────────────────────────
// Resolving torrent metadata over P2P is the slowest part of loading (tens of
// seconds on a small cloud box). Once we have the file list, keep it so repeat
// loads and process restarts can render the player instantly. The media itself
// is still streamed live from peers; this only avoids re-resolving metadata.
const TORRENT_META_CACHE_FILE = 'torrent-meta.json';
const TORRENT_META_MAX_ENTRIES = 250;
let torrentMetaCache = null;

function loadTorrentMetaCache() {
  if (torrentMetaCache) return torrentMetaCache;
  const loaded = readJsonFile(TORRENT_META_CACHE_FILE, {});
  torrentMetaCache = loaded && typeof loaded === 'object' ? loaded : {};
  return torrentMetaCache;
}

function getCachedTorrentMeta(infoHash) {
  if (!infoHash) return null;
  const cache = loadTorrentMetaCache();
  const entry = cache[infoHash.toLowerCase()];
  return entry && Array.isArray(entry.files) && entry.files.length > 0 ? entry : null;
}

let _torrentMetaWriteTimer = null;
function persistTorrentMetaCache() {
  if (!torrentMetaCache) return;
  try {
    writeJsonFile(TORRENT_META_CACHE_FILE, torrentMetaCache);
  } catch (err) {
    console.warn('[TorrentCache] Local write failed:', err.message);
    return;
  }
  // Mirror to Postgres (debounced) so the cache survives a redeploy/restart.
  if (!dbPool) return;
  if (_torrentMetaWriteTimer) clearTimeout(_torrentMetaWriteTimer);
  _torrentMetaWriteTimer = setTimeout(() => {
    _torrentMetaWriteTimer = null;
    void queueDocumentWrite(TORRENT_META_CACHE_FILE, torrentMetaCache);
  }, 1500);
}

function saveTorrentMeta(infoHash, meta) {
  if (!infoHash || !meta || !Array.isArray(meta.files) || meta.files.length === 0) return;
  const cache = loadTorrentMetaCache();
  const key = infoHash.toLowerCase();
  const existing = cache[key] || {};
  cache[key] = {
    name: meta.name || existing.name || 'Torrent',
    infoHash: key,
    duration: Number(meta.duration) || existing.duration || 0,
    files: meta.files,
    savedAt: Date.now()
  };

  const keys = Object.keys(cache);
  if (keys.length > TORRENT_META_MAX_ENTRIES) {
    keys.sort((a, b) => (cache[a].savedAt || 0) - (cache[b].savedAt || 0));
    for (const oldKey of keys.slice(0, keys.length - TORRENT_META_MAX_ENTRIES)) {
      delete cache[oldKey];
    }
  }
  persistTorrentMetaCache();
}

function updateCachedTorrentDuration(infoHash, duration, extra = null) {
  if (!infoHash) return;
  const cache = loadTorrentMetaCache();
  const key = infoHash.toLowerCase();
  if (!cache[key]) return;
  let changed = false;
  if (isFinite(duration) && duration > 0 && cache[key].duration !== duration) {
    cache[key].duration = duration;
    changed = true;
  }
  if (extra && typeof extra === 'object') {
    const fileIndex = String(extra.fileIndex ?? 0);
    cache[key].probes = cache[key].probes || {};
    const prev = cache[key].probes[fileIndex];
    const next = {
      duration: isFinite(duration) && duration > 0 ? duration : (prev?.duration || 0),
      videoCodec: extra.videoCodec || '',
      audioCodec: extra.audioCodec || '',
      needsTranscode: !!extra.needsTranscode,
      is10Bit: !!extra.is10Bit,
      brokenMp4Index: !!extra.brokenMp4Index
    };
    if (JSON.stringify(prev) !== JSON.stringify(next)) {
      cache[key].probes[fileIndex] = next;
      changed = true;
    }
  }
  if (changed) persistTorrentMetaCache();
}

function decodeRawInfoHash(rawHash) {
  if (!rawHash || typeof rawHash !== 'string') return null;
  const trimmed = rawHash.trim();
  if (/^[a-fA-F0-9]{40}$/.test(trimmed)) return trimmed.toLowerCase();
  if (/^[a-zA-Z2-7]{32}$/.test(trimmed)) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const ch of trimmed.toUpperCase()) {
      const val = alphabet.indexOf(ch);
      if (val !== -1) bits += val.toString(2).padStart(5, '0');
    }
    let hex = '';
    for (let i = 0; i + 4 <= bits.length; i += 4) {
      hex += parseInt(bits.substring(i, i + 4), 2).toString(16);
    }
    if (/^[a-f0-9]{40}$/.test(hex)) return hex;
  }
  return null;
}

function extractInfoHash(source) {
  try {
    if (typeof source === 'string') {
      const trimmed = source.trim();
      const directHash = decodeRawInfoHash(trimmed);
      if (directHash) return directHash;
      // Magnet URI — read the btih directly (supports both 40-char hex and 32-char Base32)
      const match = trimmed.match(/xt=urn:btih:([a-zA-Z0-9]+)/i);
      if (match) return decodeRawInfoHash(match[1]);
      return null;
    }
    const parsed = parseTorrent(source);
    if (parsed && typeof parsed.then === 'function') {
      parsed.catch(() => {});
      return null;
    }
    return parsed && parsed.infoHash ? parsed.infoHash.toLowerCase() : null;
  } catch (e) {
    return null;
  }
}

// Fetch .torrent file from public caches to bypass P2P metadata resolution delays
async function fetchTorrentFromCaches(infoHash) {
  const cleanHash = infoHash.trim().toUpperCase();
  const caches = [
    `https://itorrents.org/torrent/${cleanHash}.torrent`,
    `https://btcache.me/torrent/${cleanHash}`,
    `http://torrage.info/torrent.php?h=${cleanHash}`
  ];

  const fetchOne = async (url) => {
    console.log(`[TorrentManager] Parallel fetch from cache: ${url}`);
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), 1500); // Fast timeout; never block P2P fallback
    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
        }
      });
      clearTimeout(id);
      if (res.ok) {
        const buffer = await res.arrayBuffer();
        if (buffer && buffer.byteLength > 0) {
          const uint8 = new Uint8Array(buffer);
          if (uint8[0] === 100) { // 'd' bencoded dictionary
            console.log(`[TorrentManager] Successfully retrieved torrent buffer from cache (${buffer.byteLength} bytes)`);
            return Buffer.from(buffer);
          }
        }
      }
    } catch (e) {
      clearTimeout(id);
    }
    throw new Error('Cache miss');
  };

  try {
    return await Promise.any(caches.map(fetchOne));
  } catch (e) {
    return null;
  }
}

function verifyTorrentPieceFromDisk(torrent, idx) {
  return new Promise((res) => {
    if (!torrent || torrent.destroyed || !torrent.bitfield || !torrent._hashes?.[idx] || torrent.bitfield.get(idx)) {
      return res(false);
    }
    torrent._verifyPiece(idx, (err, match) => {
      if (!err && match && !torrent.destroyed && torrent.bitfield && !torrent.bitfield.get(idx)) {
        try {
          torrent._markVerified(idx);
          return res(true);
        } catch (e) { /* ignore */ }
      }
      res(false);
    });
  });
}

function hasExistingTorrentFilesOnDisk(torrent) {
  if (!torrent || torrent.destroyed || !torrent.files?.length) return false;
  return torrent.files.some((f) => {
    try {
      const fp = path.join(torrent.path, f.path);
      return fs.existsSync(fp) && fs.statSync(fp).size > 0;
    } catch (e) { return false; }
  });
}

async function verifyRangePiecesFromDisk(torrent, fromPiece, toPiece, batchSize = 8) {
  if (!torrent || torrent.destroyed || !torrent.store || !torrent._hashes?.length || !torrent.bitfield) {
    return 0;
  }
  const total = torrent._hashes.length;
  const start = Math.max(0, Math.floor(fromPiece));
  const end = Math.min(total - 1, Math.floor(toPiece));
  if (end < start) return 0;

  let hasUnverified = false;
  for (let k = start; k <= end; k++) {
    if (!torrent.bitfield.get(k)) {
      hasUnverified = true;
      break;
    }
  }
  if (!hasUnverified || !hasExistingTorrentFilesOnDisk(torrent)) return 0;

  let restored = 0;
  for (let i = start; i <= end; i += batchSize) {
    if (torrent.destroyed) return restored;
    const batch = [];
    for (let j = i; j <= Math.min(end, i + batchSize - 1); j++) {
      batch.push(verifyTorrentPieceFromDisk(torrent, j));
    }
    const results = await Promise.all(batch);
    for (const ok of results) if (ok) restored++;
    if (i + batchSize <= end) {
      await new Promise((r) => setImmediate(r));
    }
  }
  return restored;
}

function verifyExistingPiecesFromDisk(torrent) {
  try {
    if (!torrent || torrent.destroyed || !torrent.store || !torrent._hashes?.length || !torrent.files?.length) return;
    if (!hasExistingTorrentFilesOnDisk(torrent)) return;

    const total = torrent._hashes.length;
    (async () => {
      // Verify the opening ~100MB head pieces first so playback & moov checks start immediately.
      const headEnd = Math.min(total - 1, 47);
      let restored = await verifyRangePiecesFromDisk(torrent, 0, headEnd, 4);
      if (headEnd + 1 < total && !torrent.destroyed) {
        restored += await verifyRangePiecesFromDisk(torrent, headEnd + 1, total - 1, 8);
      }
      if (restored > 0) {
        console.log(`[TorrentManager] Verified ${restored} cached piece(s) from disk for ${torrent.name}`);
      }
    })().catch(() => {});
  } catch (e) { /* ignore */ }
}

async function addTorrent(torrentSource) {
  const client = await getTorrentClient();
  
  let infoHash;
  if (typeof torrentSource === 'string' && torrentSource.length === 40 && /^[a-fA-F0-9]+$/.test(torrentSource)) {
    infoHash = torrentSource.toLowerCase();
  } else {
    try {
      const parsed = await parseTorrent(torrentSource);
      infoHash = parsed.infoHash.toLowerCase();
    } catch (err) {
      console.error('[TorrentManager] parseTorrent failed:', err.message);
    }
  }

  if (infoHash) {
    loadTorrentSources();
    if (typeof torrentSource === 'string' && torrentSource.startsWith('magnet:')) {
      const normalized = ensureMagnetTrackers(torrentSource);
      if (torrentSources.get(infoHash) !== normalized) {
        torrentSources.set(infoHash, normalized);
        persistTorrentSources();
      }
      torrentSource = normalized;
    } else if (typeof torrentSource === 'string' && torrentSource.length === 40 && torrentSources.has(infoHash)) {
      // A bare infoHash after a process restart: reuse the original magnet so
      // trackers and peer hints are available instead of relying on DHT only.
      torrentSource = torrentSources.get(infoHash);
    }

    const entry = activeTorrents.get(infoHash);
    if (entry) {
      entry.lastAccessed = Date.now();
      if (entry.torrent.ready) return entry.torrent;
      return new Promise((resolve) => {
        entry.torrent.once('ready', () => resolve(entry.torrent));
      });
    }

    // Check if it's already in the WebTorrent client by matching infoHash
    const existing = client.torrents.find(t => t.infoHash.toLowerCase() === infoHash);
    if (existing) {
      activeTorrents.set(infoHash, {
        torrent: existing,
        lastAccessed: Date.now()
      });
      cleanOldTorrents();
      if (existing.ready) return existing;
      return new Promise((resolve) => {
        existing.once('ready', () => resolve(existing));
      });
    }

    // Another request is already adding this exact torrent. Wait for it instead
    // of racing a second client.add() against the same store.
    const pending = pendingTorrentAdds.get(infoHash);
    if (pending) {
      console.log(`[TorrentManager] Reusing in-flight add for ${infoHash}`);
      const t = await pending;
      activeTorrents.set(infoHash, { torrent: t, lastAccessed: Date.now() });
      return t;
    }
  }

  const addPromise = (async () => {
  // If we only have an infoHash string, convert it into a magnet URI so WebTorrent can resolve it via DHT/trackers.
  if (infoHash && (typeof torrentSource === 'string' && torrentSource.length === 40)) {
    torrentSource = ensureMagnetTrackers(`magnet:?xt=urn:btih:${torrentSource}`);
  }

  if (typeof torrentSource === 'string' && torrentSource.startsWith('magnet:?')) {
    torrentSource = ensureMagnetTrackers(torrentSource);
  }

  // Prefer metadata we already resolved: adding from a cached .torrent skips
  // the peer/tracker metadata handshake entirely. Public metadata caches are
  // worth waiting for when they have the torrent (a hit cuts several seconds
  // off a cold start), so they get a short head start before P2P begins. If
  // they miss, the wait is capped and the fetch continues in the background so
  // the next attempt is instant.
  let finalSource = torrentSource;
  let remoteCachePromise = null;
  let metaSource = 'p2p';
  const addStartedAt = Date.now();
  if (infoHash && typeof torrentSource === 'string') {
    const localCache = readCachedTorrent(infoHash);
    if (localCache) {
      finalSource = localCache;
      metaSource = 'disk';
      console.log(`[TorrentManager] Using cached torrent metadata for ${infoHash}`);
    } else {
      remoteCachePromise = fetchTorrentFromCaches(infoHash).catch(() => null);
      const early = await Promise.race([
        remoteCachePromise,
        new Promise((resolve) => setTimeout(() => resolve(null), 1200))
      ]);
      if (early) {
        finalSource = early;
        metaSource = 'cache';
        writeCachedTorrent(infoHash, early);
        console.log(`[TorrentManager] Fast metadata cache hit for ${infoHash}`);
      }
    }
  }
  if (remoteCachePromise) {
    remoteCachePromise.then((buffer) => {
      if (buffer) writeCachedTorrent(infoHash, buffer);
    }).catch(() => {});
  }

  return new Promise((resolve, reject) => {
    console.log(`[TorrentManager] Adding new torrent...`);
    let torrent;
    try {
      torrent = client.add(finalSource, {
        path: path.join(os.tmpdir(), 'webtorrent'),
        deselect: true,
        strategy: 'sequential',
        announce: getEffectiveTrackers()
      });
      torrent.on('wire', (wire) => {
        const connectedAt = Date.now();
        wire._rsConnectedAt = connectedAt;
        wire._rsLastBytes = Number(wire.downloaded || 0);
        wire._rsLastByteAt = connectedAt;
      });
      torrent.once('done', () => {
        syncUploadThrottle();
      });
    } catch (err) {
      // "Cannot add duplicate torrent" — the torrent is already loaded under its real infoHash.
      // Find it in client.torrents and return it instead of failing.
      if (err.message && err.message.includes('duplicate torrent')) {
        const existing = client.torrents.find(t => {
          const th = (t.infoHash || '').toLowerCase();
          return err.message.toLowerCase().includes(th);
        }) || client.torrents.find(t => t.infoHash);
        if (existing) {
          const realHash = existing.infoHash.toLowerCase();
          console.log(`[TorrentManager] Duplicate detected — reusing existing torrent: ${realHash}`);
          const entry = { torrent: existing, lastAccessed: Date.now() };
          activeTorrents.set(realHash, entry);
          // Also index under the requested infoHash so future lookups hit the cache
          if (infoHash && infoHash !== realHash) activeTorrents.set(infoHash, entry);
          if (existing.ready) return resolve(existing);
          return existing.once('ready', () => resolve(existing));
        }
      }
      return reject(err);
    }

    torrent.once('infoHash', () => {
      const realHash = torrent.infoHash.toLowerCase();
      const entry = { torrent, lastAccessed: Date.now() };
      activeTorrents.set(realHash, entry);
      // Also index under the requested infoHash so future lookups hit the cache
      if (infoHash && infoHash !== realHash) {
        console.log(`[TorrentManager] Real infoHash ${realHash} differs from requested ${infoHash} — cross-indexing`);
        activeTorrents.set(infoHash, entry);
      }
      cleanOldTorrents();
    });

    torrent.on('warning', (warning) => {
      const msg = warning?.message || String(warning);
      const lower = msg.toLowerCase();
      // Suppress tracker/announce warnings and connection failures to prevent log flooding
      if (
        lower.includes('tracker') || 
        lower.includes('connect') || 
        lower.includes('fetch failed') || 
        lower.includes('getaddrinfo') || 
        lower.includes('enotfound') ||
        lower.includes('announce') ||
        lower.includes('aborted') ||
        lower.includes('operation was aborted')
      ) {
        return;
      }
      console.warn('[TorrentManager] warning:', msg);
    });

    torrent.once('metadata', () => {
      try {
        if (torrent.torrentFile) writeCachedTorrent(torrent.infoHash, Buffer.from(torrent.torrentFile));
      } catch (e) { /* best effort */ }
    });

    torrent.once('ready', () => {
      console.log(`[TorrentManager] Torrent ready: ${torrent.name}`);
      torrent._rawstreamMeta = { source: metaSource, ms: Date.now() - addStartedAt };
      verifyExistingPiecesFromDisk(torrent);
      try {
        if (torrent.torrentFile) writeCachedTorrent(torrent.infoHash, Buffer.from(torrent.torrentFile));
      } catch (e) { /* best effort */ }
      // Fast re-announce schedule when a freshly loaded/resumed torrent has scarce peers
      // (improves cold-resume discovery after idle unload without waiting 10–30s).
      for (const delayMs of [2500, 8000, 25000]) {
        setTimeout(() => {
          if ((torrent.numPeers || 0) <= 2 && !torrent.destroyed && !torrent.done) {
            torrent._lastForcedAnnounceAt = Date.now();
            console.log(`[TorrentManager] Scarce peers (${torrent.numPeers || 0}) after ${delayMs / 1000}s, re-announcing for: ${torrent.name}`);
            reannounceTorrent(torrent, { enrichIfLowPeers: true, reason: `${delayMs / 1000}s` });
          }
        }, delayMs);
      }
      resolve(torrent);
    });

    torrent.once('error', (err) => {
      const msg = err.message || String(err);
      // Gracefully recover from duplicate torrent errors (real hash != requested hash)
      if (msg.includes('duplicate torrent')) {
        const existing = client.torrents.find(t => {
          const th = (t.infoHash || '').toLowerCase();
          return msg.toLowerCase().includes(th);
        }) || client.torrents.find(t => t.infoHash);
        if (existing) {
          const realHash = existing.infoHash.toLowerCase();
          console.log(`[TorrentManager] Duplicate (event) — reusing existing torrent: ${realHash}`);
          const entry = { torrent: existing, lastAccessed: Date.now() };
          activeTorrents.set(realHash, entry);
          if (infoHash && infoHash !== realHash) activeTorrents.set(infoHash, entry);
          if (existing.ready) return resolve(existing);
          return existing.once('ready', () => resolve(existing));
        }
      }
      console.error(`[TorrentManager] Torrent error:`, msg);
      if (torrent.infoHash) activeTorrents.delete(torrent.infoHash.toLowerCase());
      reject(err);
    });

    setTimeout(() => {
      if (!torrent.ready) {
        console.log('[TorrentManager] Metadata timeout after 30s — leaving torrent in background add so client can retry.');
        // Do NOT reject or destroy: let WebTorrent keep trying in the background.
        // The client polls /api/torrent/status and retries /api/torrent/stream.
      }
    }, 30000); // 30 seconds — fail fast so Cloudflare doesn't return 524; background add continues
  });
  })();

  if (infoHash) {
    pendingTorrentAdds.set(infoHash, addPromise);
    addPromise.finally(() => {
      if (pendingTorrentAdds.get(infoHash) === addPromise) pendingTorrentAdds.delete(infoHash);
    }).catch(() => {});
  }
  return addPromise;
}



// ─── Tool path discovery ───────────────────────────────────────────────────────
// Prefer explicit env vars (YTDLP_PATH, FFMPEG_PATH, FFPROBE_PATH),
// then auto-discover via `which`.
async function findBin(candidates) {
  for (const name of candidates) {
    try {
      const { stdout } = await execPromise(`which ${name}`);
      const p = stdout.trim();
      if (p) return p;
    } catch {}
  }
  return candidates[0]; // last-resort: hope it's in PATH
}

let YTDLP, FFMPEG, FFPROBE;

async function initTools() {
  YTDLP   = process.env.YTDLP_PATH   || await findBin(['yt-dlp']);
  FFMPEG  = process.env.FFMPEG_PATH  || await findBin(['ffmpeg']);
  FFPROBE = process.env.FFPROBE_PATH || await findBin(['ffprobe']);
  console.log(`[Tools] yt-dlp: ${YTDLP}`);
  console.log(`[Tools] ffmpeg: ${FFMPEG}`);
  console.log(`[Tools] ffprobe: ${FFPROBE}`);
}

// ─── Growing Transcode Cache ───────────────────────────────────────────────────
class ActiveTranscode extends EventEmitter {
  constructor(cacheKey, cachePath, ff) {
    super();
    this.cacheKey = cacheKey;
    this.cachePath = cachePath;
    this.ff = ff;
    this.fd = fs.openSync(cachePath, 'w');
    this.bytesWritten = 0;
    this.finished = false;
    this.destroyed = false;
    this.clientsCount = 0;
    this.idleTimeout = null;
    this.sourceKey = null;
    this.createdAt = Date.now();
    this.lastAccess = Date.now();
    this.userPaused = false;
    // Keep FFmpeg from racing the client and filling the (small) free-tier
    // disk with the entire movie. It is paused once it is this far ahead of
    // what the player has actually read, and resumed as playback catches up.
    this.readOffset = 0;
    this.paused = false;
    this.maxAheadBytes = parseInt(process.env.TRANSCODE_MAX_AHEAD_BYTES || '', 10) || 96 * 1024 * 1024;
  }

  noteRead(offset) {
    if (offset > this.readOffset) this.readOffset = offset;
    if (this.paused && !this.userPaused && (this.bytesWritten - this.readOffset) < (this.maxAheadBytes / 2)) {
      this.paused = false;
      try { this.ff.stdout.resume(); } catch (e) {}
    }
  }

  // An idle transcode (no client attached) must not keep burning the free
  // tier's CPU or filling the disk. Its already-written output stays usable, so
  // a later seek to the same position resumes instantly.
  pauseEncoding() {
    this.userPaused = true;
    try { this.ff.stdout.pause(); } catch (e) {}
  }

  resumeEncoding() {
    this.userPaused = false;
    if (!this.paused) {
      try { this.ff.stdout.resume(); } catch (e) {}
    }
  }

  write(chunk) {
    if (this.finished || this.destroyed) return;
    try {
      fs.writeSync(this.fd, chunk);
      this.bytesWritten += chunk.length;
      this.emit('write');
      if (this.userPaused) {
        try { this.ff.stdout.pause(); } catch (e) {}
      } else if (!this.paused && (this.bytesWritten - this.readOffset) > this.maxAheadBytes) {
        this.paused = true;
        try { this.ff.stdout.pause(); } catch (e) {}
      }
    } catch (e) {
      console.error(`[TranscodeCache] Write error for cacheKey: ${this.cacheKey}:`, e.message);
    }
  }

  finish() {
    if (this.finished) return;
    this.finished = true;
    try {
      fs.closeSync(this.fd);
    } catch (e) {}
    this.emit('write');
    console.log(`[TranscodeCache] Completed writing for cacheKey: ${this.cacheKey}`);
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.finished = true;
    if (this.idleTimeout) {
      clearTimeout(this.idleTimeout);
      this.idleTimeout = null;
    }
    try {
      fs.closeSync(this.fd);
    } catch (e) {}
    if (this.ff) {
      try {
        console.log(`[TranscodeCache] Killing FFmpeg process for cacheKey: ${this.ff.pid || this.cacheKey}`);
        this.ff.kill('SIGKILL');
      } catch (e) {}
    }
    setTimeout(() => {
      try {
        if (fs.existsSync(this.cachePath)) {
          fs.unlinkSync(this.cachePath);
          console.log(`[TranscodeCache] Cleaned cache file: ${this.cachePath}`);
        }
      } catch (e) {
        console.error(`[TranscodeCache] Failed to unlink cache file: ${e.message}`);
      }
    }, 2000);
  }
}

class GrowingFileReader extends Readable {
  constructor(filePath, startOffset, endOffset, activeTranscode) {
    super();
    this.filePath = filePath;
    this.fd = null;
    this.readOffset = startOffset;
    this.endOffset = endOffset; // can be null
    this.activeTranscode = activeTranscode;
    this.isClosed = false;
    this.readListener = null;
  }

  _construct(callback) {
    let attempts = 0;
    const tryOpen = () => {
      fs.open(this.filePath, 'r', (err, fd) => {
        if (err) {
          if (attempts < 100 && !this.isClosed) {
            attempts++;
            setTimeout(tryOpen, 100);
            return;
          }
          return callback(err);
        }
        this.fd = fd;
        callback();
      });
    };
    tryOpen();
  }

  _read(size) {
    const checkAndRead = () => {
      if (this.isClosed) return;

      const currentSize = this.activeTranscode.bytesWritten;
      let limit = currentSize;
      if (this.endOffset !== null && this.endOffset + 1 < limit) {
        limit = this.endOffset + 1;
      }

      if (this.readOffset < limit) {
        const bytesToRead = Math.min(size, limit - this.readOffset);
        const buffer = Buffer.alloc(bytesToRead);
        fs.read(this.fd, buffer, 0, bytesToRead, this.readOffset, (err, bytesRead) => {
          if (err) {
            this.destroy(err);
            return;
          }
          if (bytesRead > 0) {
            this.readOffset += bytesRead;
            this.activeTranscode.noteRead(this.readOffset);
            this.push(buffer.slice(0, bytesRead));

            if (this.endOffset !== null && this.readOffset > this.endOffset) {
              this.push(null);
            }
          } else {
            this.readListener = checkAndRead;
            this.activeTranscode.once('write', this.readListener);

            // Double check to avoid race condition where data was written while fs.read was running
            if (this.readOffset < this.activeTranscode.bytesWritten) {
              this.activeTranscode.removeListener('write', this.readListener);
              this.readListener = null;
              process.nextTick(checkAndRead);
            }
          }
        });
      } else {
        if (this.endOffset !== null && this.readOffset > this.endOffset) {
          this.push(null);
        } else if (this.activeTranscode.finished) {
          this.push(null);
        } else {
          this.readListener = checkAndRead;
          this.activeTranscode.once('write', this.readListener);

          // Double check to avoid race condition where data was written after checking 'limit'
          if (this.readOffset < this.activeTranscode.bytesWritten) {
            this.activeTranscode.removeListener('write', this.readListener);
            this.readListener = null;
            process.nextTick(checkAndRead);
          }
        }
      }
    };
    checkAndRead();
  }

  _destroy(err, callback) {
    this.isClosed = true;
    if (this.readListener) {
      this.activeTranscode.removeListener('write', this.readListener);
      this.readListener = null;
    }
    if (this.fd) {
      fs.close(this.fd, () => callback(err));
    } else {
      callback(err);
    }
  }
}

const activeTranscodes = new Map();
const CACHE_DIR = path.join(__dirname, 'scratch', 'transcode_cache');

function cleanHlsPartials(dir) {
  if (!fs.existsSync(dir)) return 0;
  let removed = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      removed += cleanHlsPartials(full);
    } else if (entry.isFile() && entry.name.includes('.ts.part-')) {
      try {
        fs.unlinkSync(full);
        removed++;
      } catch (e) { /* ignore */ }
    }
  }
  return removed;
}

function cleanCacheDir() {
  try {
    if (fs.existsSync(CACHE_DIR)) {
      const files = fs.readdirSync(CACHE_DIR);
      for (const file of files) {
        if (file.endsWith('.mp4')) {
          fs.unlinkSync(path.join(CACHE_DIR, file));
        }
      }
      console.log('[TranscodeCache] Initialized & cleaned cache directory.');
    } else {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      console.log('[TranscodeCache] Created cache directory.');
    }
    const hlsDir = path.join(__dirname, 'scratch', 'hls_cache');
    const removedHlsParts = cleanHlsPartials(hlsDir);
    if (removedHlsParts > 0) {
      console.log(`[HLSCache] Cleaned ${removedHlsParts} stale partial segment file(s).`);
    }
  } catch (e) {
    console.error('[TranscodeCache] Error cleaning cache dir:', e.message);
  }
}

const WEBTORRENT_TEMP_DIR = path.join(os.tmpdir(), 'webtorrent');

// A directory's own mtime only changes when entries are added or removed;
// writing pieces updates the file mtimes. Check the whole store so a long
// download that started more than TTL ago is not mistaken for an idle store.
function storeNewestMtimeMs(target) {
  let newest = 0;
  const stack = [target];
  while (stack.length) {
    const current = stack.pop();
    try {
      const st = fs.statSync(current);
      if (st.mtimeMs > newest) newest = st.mtimeMs;
      if (st.isDirectory()) {
        for (const child of fs.readdirSync(current)) stack.push(path.join(current, child));
      }
    } catch (e) { /* ignore individual entries */ }
  }
  return newest;
}

function cleanWebTorrentTempDir() {
  try {
    if (!fs.existsSync(WEBTORRENT_TEMP_DIR)) return;

    // Keep recently used stores across process restarts. WebTorrent verifies
    // the on-disk pieces when a torrent is re-added, so a backend restart no
    // longer forces a full re-download and seeks into already-fetched regions
    // stay instant. Only prune stores that have been idle for a long time.
    // TORRENT_STORE_TTL_HOURS=0 restores the old wipe-everything behaviour.
    const ttlRaw = parseFloat(process.env.TORRENT_STORE_TTL_HOURS || '');
    const ttlHours = Number.isFinite(ttlRaw) ? ttlRaw : 24;
    if (ttlHours <= 0) {
      fs.rmSync(WEBTORRENT_TEMP_DIR, { recursive: true, force: true });
      console.log('[TorrentManager] Cleaned temporary WebTorrent files (TTL disabled).');
      return;
    }

    const cutoff = Date.now() - ttlHours * 60 * 60 * 1000;
    let removed = 0;
    let kept = 0;
    for (const name of fs.readdirSync(WEBTORRENT_TEMP_DIR)) {
      const target = path.join(WEBTORRENT_TEMP_DIR, name);
      try {
        if (storeNewestMtimeMs(target) < cutoff) {
          fs.rmSync(target, { recursive: true, force: true });
          removed++;
        } else {
          kept++;
        }
      } catch (e) { /* ignore individual entries */ }
    }
    console.log(`[TorrentManager] Torrent store: kept ${kept}, pruned ${removed} (TTL ${ttlHours}h).`);
  } catch (e) {
    console.error('[TorrentManager] Error cleaning temporary WebTorrent files:', e.message);
  }
}

// ─── App setup ─────────────────────────────────────────────────────────────────
const app = express();
// A reverse proxy (e.g. Tailscale or a tunnel) may terminate TLS in front of us,
// so trust exactly one proxy hop. This makes req.ip the real client without
// letting a spoofed X-Forwarded-For header choose its own rate-limit bucket.
app.set('trust proxy', 1);

// Global CORS Middleware to support cross-origin frontend (e.g. GitHub Pages).
// Reflect only known origins instead of `*`: the streaming/probing endpoints
// are expensive, and a wildcard lets any web page drive them.
const CORS_ORIGINS = new Set([
  'https://abhimshr08.github.io',
  ...(process.env.FRONTEND_ORIGINS || '').split(',').map(o => o.trim()).filter(Boolean),
  ...(process.env.RENDER_EXTERNAL_HOSTNAME ? [`https://${process.env.RENDER_EXTERNAL_HOSTNAME}`] : []),
  // Self-hosted: allow the frontend origin if set
  ...(process.env.FRONTEND_URL ? [process.env.FRONTEND_URL.replace(/\/$/, '')] : []),
  // ngrok free tier tunnels (ephemeral subdomains)
  'https://*.ngrok-free.dev',
  'https://*.ngrok.io',
  // Tailscale Serve HTTPS origins inside your tailnet.
  'https://*.ts.net'
]);

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (CORS_ORIGINS.has(origin)) return true;
  // Wildcard subdomain matching for ngrok and Tailscale origins.
  for (const allowed of CORS_ORIGINS) {
    if (allowed.includes('*')) {
      const pattern = allowed.replace(/\*/g, '([^.]+)');
      const regex = new RegExp(`^${pattern}$`);
      if (regex.test(origin)) return true;
    }
  }
  try {
    const u = new URL(origin);
    // Local development: Vite (5173) and the bundled server (3000).
    if ((u.hostname === 'localhost' || u.hostname === '127.0.0.1') && (u.protocol === 'http:' || u.protocol === 'https:')) {
      return true;
    }
    // The project Pages host (repo may be renamed without breaking CORS).
    if (u.protocol === 'https:' && u.hostname === 'abhimshr08.github.io') return true;
    // Any Tailscale Serve HTTPS origin (belt and suspenders for the wildcard).
    if (u.protocol === 'https:' && u.hostname.endsWith('.ts.net')) return true;
  } catch { /* malformed Origin */ }
  return false;
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, PUT, PATCH, DELETE');
  res.setHeader('Access-Control-Allow-Headers', 'X-Requested-With,Content-Type,Authorization,x-auth-token,ngrok-skip-browser-warning,Range,Content-Range,Accept-Ranges');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  // Auth responses carry bearer tokens; never let a proxy or browser cache them.
  if (req.path.startsWith('/api/auth/')) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
  }
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

// ─── Health Check ──────────────────────────────────────────────────────────────
app.get('/api/health', async (_req, res) => {
  let durable = DB.connected;
  if (dbPool) {
    try {
      await dbPool.query('SELECT 1 FROM rawstream_private.documents LIMIT 1');
      DB.connected = true;
      DB.lastError = null;
      durable = true;
    } catch (err) {
      DB.connected = false;
      DB.lastError = err.message;
      durable = false;
    }
  }
  res.json({
    status: 'ok',
    ok: true,
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    memory: process.memoryUsage(),
    version: '1.0.0',
    storage: durable ? 'supabase' : 'local',
    databaseConfigured: DB.configured,
    durable,
    // Makes it possible to confirm from outside which commit the running
    // backend actually is. deploy/home/start.sh exports GIT_COMMIT.
    commit: process.env.GIT_COMMIT || process.env.SOURCE_VERSION || process.env.COMMIT_SHA || null
  });
});

// ─── Media URL validation ──────────────────────────────────────────────────────
// Every URL handed to ffmpeg/ffprobe/fetch must pass through resolveMediaUrl().
// It only accepts (a) this server's own /api/torrent/stream and /api/gdrive-stream
// over loopback, and (b) http(s) URLs on an explicit host allowlist. Filesystem
// paths, other schemes (file:, concat:, etc.) and unknown hosts are rejected.
// NOTE: the Host request header is deliberately NOT trusted. Add your own public
// hostname via ALLOWED_MEDIA_HOSTS (comma separated) if you proxy it.
const STATIC_MEDIA_HOSTS = ['drive.google.com', 'googlevideo.com', 'api.onedrive.com', 'onedrive.live.com', '1drv.ms', 'github.io'];
const ALLOWED_MEDIA_HOSTS = [
  ...STATIC_MEDIA_HOSTS,
  ...(process.env.ALLOWED_MEDIA_HOSTS || '').split(','),
  process.env.RENDER_EXTERNAL_HOSTNAME,
  process.env.RAILWAY_PUBLIC_DOMAIN,
  // Current Cloudflare quick tunnel used by the GitHub Pages frontend. Update
  // this when the tunnel hostname changes.
  'pond-makeup-truth-emissions.trycloudflare.com'
].map(h => (h || '').trim().toLowerCase()).filter(Boolean);
const LOOPBACK_ALLOWED_PATHS = ['/api/torrent/stream', '/api/gdrive-stream'];
const FFMPEG_PROTOCOLS = 'http,https,tcp,tls,crypto';

function resolveMediaUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096) return null;
  let u;
  try { u = new URL(raw, `http://127.0.0.1:${PORT}`); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase();

  const isLoopback = (host === '127.0.0.1' || host === 'localhost') && u.port === String(PORT);
  if (isLoopback) {
    if (!LOOPBACK_ALLOWED_PATHS.includes(u.pathname)) return null;
    return { url: `http://127.0.0.1:${PORT}${u.pathname}${u.search}`, isLocal: true };
  }
  if (!ALLOWED_MEDIA_HOSTS.some(d => host === d || host.endsWith('.' + d))) return null;
  return { url: u.href, isLocal: false };
}

// Helper to get Google Drive direct download URL by parsing the warning page if necessary
async function getGDriveDirectUrl(fileId) {
  let currentUrl = `https://docs.google.com/uc?export=download&id=${fileId}`;
  let cookie = '';
  
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
  };

  for (let redirectCount = 0; redirectCount < 5; redirectCount++) {
    const reqHeaders = { ...headers };
    if (cookie) {
      reqHeaders['Cookie'] = cookie;
    }

    const res = await fetch(currentUrl, { headers: reqHeaders, redirect: 'manual' });
    
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const newCookies = setCookie.split(',').map(c => c.split(';')[0].trim());
      const cookieJar = {};
      if (cookie) {
        cookie.split(';').forEach(c => {
          const parts = c.split('=');
          if (parts[0]) cookieJar[parts[0].trim()] = parts.slice(1).join('=').trim();
        });
      }
      newCookies.forEach(c => {
        const parts = c.split('=');
        if (parts[0]) cookieJar[parts[0].trim()] = parts.slice(1).join('=').trim();
      });
      cookie = Object.entries(cookieJar).map(([k, v]) => `${k}=${v}`).join('; ');
    }

    if (res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308) {
      const loc = res.headers.get('location');
      if (!loc) {
        throw new Error('Redirect without location header');
      }
      if (loc.startsWith('/')) {
        const urlObj = new URL(currentUrl);
        currentUrl = urlObj.origin + loc;
      } else {
        currentUrl = loc;
      }
      continue;
    }

    if (res.status === 404) {
      throw new Error('NOT_FOUND');
    }

    if (res.status === 200 || res.status === 206) {
      const contentType = res.headers.get('content-type') || '';
      
      if (contentType.includes('text/html')) {
        const html = await res.text();
        
        if (html.includes('quotaexceeded') || html.includes('Quota exceeded') || html.includes('Too many users')) {
          throw new Error('QUOTA_EXCEEDED');
        }
        if (html.includes('sign in') || html.includes('Sign in') || html.includes('ACCESS_DENIED') || html.includes('private') || html.includes('access denied')) {
          throw new Error('ACCESS_DENIED');
        }

        const confirmMatch = html.match(/name="confirm"\s+value="([^"]+)"/) || html.match(/confirm=([^&\s"]+)/);
        const uuidMatch = html.match(/name="uuid"\s+value="([^"]+)"/) || html.match(/uuid=([^&\s"]+)/);

        if (!confirmMatch || !uuidMatch) {
          throw new Error('ACCESS_DENIED');
        }

        currentUrl = `https://drive.usercontent.google.com/download?id=${fileId}&export=download&confirm=${confirmMatch[1]}&uuid=${uuidMatch[1]}`;
        continue;
      } else {
        return { url: currentUrl, cookie };
      }
    }

    throw new Error(`Unexpected status code: ${res.status}`);
  }

  throw new Error('Too many redirects');
}

// ─── /api/gdrive-stream ────────────────────────────────────────────────────────
// Proxy Google Drive direct download stream with full HTTP Range request support
app.get('/api/gdrive-stream', async (req, res) => {
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');

  if (req.method === 'OPTIONS') { res.status(204).end(); return; }

  const { fileId } = req.query;
  if (!fileId || !/^[a-zA-Z0-9_-]+$/.test(fileId)) {
    res.status(400).send('Missing or invalid fileId'); return;
  }

  try {
    const { url: directUrl, cookie } = await getGDriveDirectUrl(fileId);
    
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    };
    if (cookie) {
      headers['Cookie'] = cookie;
    }
    if (req.headers.range) {
      headers['Range'] = req.headers.range;
    }

    const driveRes = await fetch(directUrl, { headers, redirect: 'follow' });
    
    res.status(driveRes.status);
    ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control'].forEach(h => {
      const v = driveRes.headers.get(h);
      if (v) res.setHeader(h, v);
    });
    res.setHeader('Accept-Ranges', 'bytes');
    
    if (driveRes.body) {
      Readable.fromWeb(driveRes.body).pipe(res);
    } else {
      res.end();
    }
  } catch (err) {
    console.error('[GDriveStream Error]', err.message);
    if (!res.headersSent) {
      if (err.message === 'QUOTA_EXCEEDED') {
        res.status(429).send('QUOTA_EXCEEDED');
      } else if (err.message === 'ACCESS_DENIED') {
        res.status(403).send('ACCESS_DENIED');
      } else if (err.message === 'NOT_FOUND') {
        res.status(404).send('NOT_FOUND');
      } else {
        res.status(500).send(err.message);
      }
    }
  }
});

// ─── /api/gdrive-auth-stream ───────────────────────────────────────────────────
// Authenticated Drive API v3 stream — bypasses anonymous quota limits.
// Requires a valid Google OAuth2 access_token passed as ?token=...
// The token is obtained client-side via Google Identity Services.
app.get('/api/gdrive-auth-stream', async (req, res) => {
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');

  if (req.method === 'OPTIONS') { res.status(204).end(); return; }

  const { fileId, token } = req.query;
  if (!fileId || !/^[a-zA-Z0-9_-]+$/.test(fileId)) {
    res.status(400).send('Missing or invalid fileId'); return;
  }
  if (!token || token.length < 20) {
    res.status(401).send('Missing or invalid access token'); return;
  }

  try {
    // Drive API v3 — authenticated download (no anonymous quota limits)
    // We append acknowledgeAbuse=true to bypass the 403 error on large files that Google cannot scan for viruses.
    const driveApiUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true&acknowledgeAbuse=true`;

    const headers = {
      'Authorization': `Bearer ${token}`,
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36'
    };
    if (req.headers.range) {
      headers['Range'] = req.headers.range;
    }

    const driveRes = await fetch(driveApiUrl, { headers, redirect: 'follow' });

    if (driveRes.status === 401) {
      res.status(401).send('TOKEN_EXPIRED'); return;
    }
    if (!driveRes.ok) {
      const errText = await driveRes.text();
      console.error('[GDriveAuth] Drive API error:', driveRes.status, errText.slice(0, 500));
      if (driveRes.status === 403) {
        res.status(403).send('ACCESS_DENIED');
      } else {
        res.status(driveRes.status).send(`Drive API error: ${driveRes.status}`);
      }
      return;
    }

    res.status(driveRes.status);
    ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control'].forEach(h => {
      const v = driveRes.headers.get(h);
      if (v) res.setHeader(h, v);
    });
    res.setHeader('Accept-Ranges', 'bytes');

    if (driveRes.body) {
      Readable.fromWeb(driveRes.body).pipe(res);
    } else {
      res.end();
    }
  } catch (err) {
    console.error('[GDriveAuthStream Error]', err.message);
    if (!res.headersSent) {
      res.status(500).send(err.message);
    }
  }
});


// ─── /api/gdrive-meta ──────────────────────────────────────────────────────────
app.get('/api/gdrive-meta', async (req, res) => {
  res.setHeader('Content-Type', 'application/json');

  const { fileId } = req.query;
  if (!fileId || !/^[a-zA-Z0-9_-]+$/.test(fileId)) {
    res.status(400).json({ error: 'Invalid fileId' }); return;
  }

  // Native players will read duration directly from video metadata headers.
  res.json({ duration: null });
});

// ─── /api/resolve ──────────────────────────────────────────────────────────────
app.get('/api/resolve', async (req, res) => {
  res.setHeader('Content-Type', 'application/json');

  const { fileId } = req.query;
  if (!fileId || !/^[a-zA-Z0-9_-]+$/.test(fileId)) {
    res.status(400).json({ error: 'Missing or invalid fileId' }); return;
  }

  try {
    // Validate that we can get the direct URL (checks access & quota)
    await getGDriveDirectUrl(fileId);
    res.json({ streamUrl: `/api/gdrive-stream?fileId=${encodeURIComponent(fileId)}` });
  } catch (err) {
    console.error('[Resolve] Failed to resolve Google Drive file:', err.message);
    if (err.message === 'QUOTA_EXCEEDED') {
      res.status(429).json({ error: 'QUOTA_EXCEEDED' });
    } else if (err.message === 'ACCESS_DENIED') {
      res.status(403).json({ error: 'ACCESS_DENIED' });
    } else if (err.message === 'NOT_FOUND') {
      res.status(404).json({ error: 'NOT_FOUND' });
    } else {
      res.status(500).json({ error: err.message });
    }
  }
});

// ─── /api/probe ────────────────────────────────────────────────────────────────
// Probe video codecs using ffprobe (for OneDrive / local files).
// Probing a torrent stream requires downloading pieces, so cache the result to
// avoid repeating an expensive ffprobe every time the player reloads.
const probeCache = new Map(); // key -> { value, expires }
const inflightProbes = new Map(); // key -> Promise<result> (dedupe concurrent probes)
const PROBE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days (Webtor-style persistent probe cache)
const PROBE_FALLBACK_TTL_MS = 30 * 1000; // 30s for fallback results (duration=0)
const PROBE_CACHE_FILE = path.join(os.tmpdir(), 'rawstream-probe-cache.json');
let probeCacheSaveTimer = null;

function loadProbeCacheFromDisk() {
  try {
    if (!fs.existsSync(PROBE_CACHE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(PROBE_CACHE_FILE, 'utf8'));
    const now = Date.now();
    let loaded = 0;
    for (const [k, entry] of Object.entries(raw || {})) {
      if (entry && entry.expires > now && entry.value) {
        probeCache.set(k, entry);
        loaded += 1;
      }
    }
    if (loaded > 0) console.log(`[Probe] Restored ${loaded} cached probe entries from disk`);
  } catch (e) {
    console.warn('[Probe] Failed to load disk probe cache:', e.message);
  }
}
loadProbeCacheFromDisk();

function scheduleSaveProbeCache() {
  if (probeCacheSaveTimer) return;
  probeCacheSaveTimer = setTimeout(() => {
    probeCacheSaveTimer = null;
    try {
      const now = Date.now();
      const out = {};
      for (const [k, entry] of probeCache.entries()) {
        if (entry && entry.expires > now && entry.value?.value?.duration > 0) {
          out[k] = entry;
        }
      }
      fs.writeFileSync(PROBE_CACHE_FILE, JSON.stringify(out));
    } catch (e) { /* ignore */ }
  }, 1000);
}

function getProbeCache(key) {
  const hit = probeCache.get(key);
  if (!hit) return null;
  if (hit.expires < Date.now()) {
    probeCache.delete(key);
    return null;
  }
  return hit.value;
}

function setProbeCache(key, value, ttl = PROBE_CACHE_TTL_MS) {
  if (probeCache.size > 500) {
    const oldest = probeCache.keys().next().value;
    if (oldest !== undefined) probeCache.delete(oldest);
  }
  probeCache.set(key, { value, expires: Date.now() + ttl });
  if (ttl >= PROBE_CACHE_TTL_MS) scheduleSaveProbeCache();
}

function runFfprobeWithCap(args, timeout) {
  // On Linux (e.g. Oracle VM), cap ffprobe virtual memory at 768 MiB like Webtor's
  // content-prober so malformed headers cannot OOM the server.
  if (process.platform === 'linux') {
    return execFilePromise('/bin/sh', ['-c', 'ulimit -v 786432; exec "$0" "$@"', FFPROBE, ...args], { timeout });
  }
  return execFilePromise(FFPROBE, args, { timeout });
}

function applyClientCodecSupport(baseResult, query = {}) {
  if (!baseResult) return baseResult;
  const vcodec = String(baseResult.videoCodec || '').toLowerCase();
  if (vcodec !== 'hevc') return baseResult;
  const clientSupportsHevc =
    (!baseResult.is10Bit && query.hevc8 === '1') ||
    (!!baseResult.is10Bit && query.hevc10 === '1');
  if (clientSupportsHevc && baseResult.containerSupported && baseResult.audioSupported && !baseResult.brokenMp4Index) {
    return {
      ...baseResult,
      videoSupported: true,
      needsTranscode: false,
      hevcPassthrough: true
    };
  }
  return baseResult;
}

app.get('/api/probe', async (req, res) => {
  res.setHeader('Content-Type', 'application/json');

  const { url: targetUrl } = req.query;
  if (!targetUrl) { res.status(400).json({ error: 'Missing url' }); return; }

  let resolvedUrl = targetUrl;
  if (targetUrl.startsWith('/')) {
    if (targetUrl.startsWith('/api/')) {
      resolvedUrl = `http://127.0.0.1:${PORT}${targetUrl}`;
    }
  }

  // Extract the underlying raw stream URL if we are probing a transcoded stream URL
  try {
    const parsed = new URL(resolvedUrl, `http://127.0.0.1:${PORT}`);
    if (parsed.pathname === '/api/stream' && parsed.searchParams.has('url')) {
      const inner = parsed.searchParams.get('url');
      if (inner) {
        resolvedUrl = inner.startsWith('/api/') ? `http://127.0.0.1:${PORT}${inner}` : inner;
      }
    }
  } catch (e) {
    // ignore URL parsing errors
  }

  const checked = resolveMediaUrl(resolvedUrl);
  if (!checked) { res.status(403).json({ error: 'URL not allowed' }); return; }
  resolvedUrl = checked.url;
  const isLocal = checked.isLocal;

  const probeCacheKey = resolvedUrl;
  const cachedProbe = getProbeCache(probeCacheKey);
  if (cachedProbe) {
    console.log(`[Probe] Cache hit: ${probeCacheKey}`);
    // Return the actual probe result (cachedProbe.value), adapted for client HEVC support
    res.json({ ...applyClientCodecSupport(cachedProbe.value, req.query), cached: true });
    return;
  }

  // The app probes once when a torrent loads and once more for duration. Without
  // deduplication those two ffprobe processes download the same torrent pieces
  // in parallel and starve the actual video stream. Share one in-flight probe.
  let probePromise = inflightProbes.get(probeCacheKey);
  if (!probePromise) {
    probePromise = (async () => {
      const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';
      console.log(`[Probe Log] resolvedUrl="${resolvedUrl}" isLocal=${isLocal}`);

      const baseArgs = ['-v', 'warning', '-show_format', '-show_streams', '-protocol_whitelist', FFMPEG_PROTOCOLS];
      // Tag requests coming from our own FFmpeg/ffprobe so /api/torrent/stream can
      // serve them a continuous stream while keeping the download window bounded.
      if (!isLocal || resolvedUrl.includes('/api/torrent/stream')) {
        baseArgs.push('-headers', `X-RawStream-FFmpeg: 1\r\nX-RawStream-Probe: 1\r\nUser-Agent: ${ua}\r\n`);
      }
      // Bound how much ffprobe reads before it finds the stream headers.
      // 1080p/4K MP4s can carry 4-12 MB moov atoms, so allow 16M probesize.
      const isTorrentProbe = resolvedUrl.includes('/api/torrent/stream');
      const tailArgs = ['-probesize', isTorrentProbe ? '16M' : '5M', '-analyzeduration', '5M', '-of', 'json', resolvedUrl];

      // For torrent streams, try non-seekable probe first (15s): faststart MP4s
      // resolve in 1 HTTP request (<0.5s) even when their edit-list/chunk index
      // would otherwise cause seekable ffprobe to scan hundreds of chunks.
      // Fall back to seekable ffprobe for non-faststart MP4s or MKV/AVI.
      let stdout = '';
      let probeStderr = '';
      if (isTorrentProbe) {
        try {
          const fastRes = await runFfprobeWithCap([...baseArgs, '-seekable', '0', ...tailArgs], 30000);
          const fastMeta = JSON.parse(fastRes.stdout || '{}');
          if (Array.isArray(fastMeta.streams) && fastMeta.streams.length > 0) {
            stdout = fastRes.stdout;
            probeStderr = fastRes.stderr || '';
          }
        } catch (e) {
          // Fall through to normal seekable probe
        }
      }
      if (!stdout) {
        const probeTimeout = isTorrentProbe ? 90000 : 20000;
        const fullRes = await runFfprobeWithCap([...baseArgs, ...tailArgs], probeTimeout);
        stdout = fullRes.stdout;
        probeStderr = fullRes.stderr || '';
      }
      const meta = JSON.parse(stdout);
      const brokenMp4Index = /Cannot find an index entry before timestamp|Missing key frame while searching for timestamp/i.test(probeStderr);
      if (brokenMp4Index) {
        console.log(`[Probe] Detected broken MP4 edit-list/index on ${resolvedUrl} — flagging for sequential HLS remux`);
      }
      const video = meta.streams.find(s => s.codec_type === 'video');
      const audio = meta.streams.find(s => s.codec_type === 'audio');

      const container   = meta.format.format_name || '';
      const videoCodec  = video ? video.codec_name : '';
      const audioCodec  = audio ? audio.codec_name : '';
      const pixFmt      = video ? (video.pix_fmt || '') : '';
      const profile     = video ? (video.profile || '') : '';
      const is10Bit     = /10le|10be|12le|12be/i.test(pixFmt) || /\b10\b/.test(profile);
      // Container duration is preferred; some valid files put duration on the
      // individual streams (or nowhere). Fall back so the UI timer can show the
      // total instead of 00:00 on an otherwise-playable file.
      const formatDuration = parseFloat(meta.format.duration);
      const streamDuration = (video && parseFloat(video.duration)) || (audio && parseFloat(audio.duration)) || 0;
      const duration = (isFinite(formatDuration) && formatDuration > 0 ? formatDuration : 0) || streamDuration || 0;

      const supportedContainers   = ['mp4','mov','webm','ogg','isom'];
      const supportedVideoCodecs  = ['h264','vp8','vp9','av1'];
      const supportedAudioCodecs  = ['aac','mp3','opus','vorbis'];

      const containerSupported = supportedContainers.some(c => container.toLowerCase().includes(c));
      const videoSupported     = supportedVideoCodecs.includes(videoCodec.toLowerCase()) && !is10Bit;
      const audioSupported     = supportedAudioCodecs.includes(audioCodec.toLowerCase());
      const needsTranscode     = !containerSupported || !videoSupported || !audioSupported || brokenMp4Index;

      const result = { needsTranscode, brokenMp4Index, container, videoCodec, audioCodec, pixFmt, profile, is10Bit, duration, videoSupported, audioSupported, containerSupported };
      // Cache successful probes for 10min; fallback (duration=0) for 30s to avoid
      // repeated ffprobe timeouts on slow torrents. A later probe can still refresh.
      const ttl = result.duration > 0 ? PROBE_CACHE_TTL_MS : PROBE_FALLBACK_TTL_MS;
      setProbeCache(probeCacheKey, { value: result, expires: Date.now() + ttl });
      // Remember the resolved duration for this torrent so /api/torrent/info can
      // answer instantly next time without another metadata probe.
      try {
        const parsedProbe = new URL(resolvedUrl);
        const probeHash = parsedProbe.searchParams.get('infoHash');
        const probeFileIndex = parsedProbe.searchParams.get('fileIndex') || '0';
        if (probeHash) {
          updateCachedTorrentDuration(probeHash, duration, {
            fileIndex: probeFileIndex,
            videoCodec,
            audioCodec,
            needsTranscode,
            is10Bit,
            brokenMp4Index
          });
        }
      } catch (e) { /* not a torrent stream */ }
      return result;
    })();
    inflightProbes.set(probeCacheKey, probePromise);
    probePromise.finally(() => {
      if (inflightProbes.get(probeCacheKey) === probePromise) inflightProbes.delete(probeCacheKey);
    }).catch(() => {});
  }

  try {
    const result = await probePromise;
    res.json(applyClientCodecSupport(result, req.query));
  } catch (err) {
    console.error('[Probe] Error probing URL:', err.message);

    // Smart fallback for torrent streams to ensure audio always plays
    if (targetUrl && targetUrl.includes('/api/torrent/stream')) {
      let torrentExt = '';
      try {
        const targetObj = new URL(resolvedUrl);
        const infoHash = targetObj.searchParams.get('infoHash');
        const fileIndex = parseInt(targetObj.searchParams.get('fileIndex') || '0', 10);
        if (infoHash) {
          const entry = activeTorrents.get(infoHash.toLowerCase());
          if (entry && entry.torrent && entry.torrent.files[fileIndex]) {
            const file = entry.torrent.files[fileIndex];
            torrentExt = path.extname(file.name).toLowerCase();
          }
        }
      } catch (e) {
        console.error('[Probe] Failed to parse torrent info for fallback:', e.message);
      }

      // Do NOT blindly force a transcode when the probe times out. A slow
      // torrent that is a plain .mp4/.webm can be played natively by the
      // browser; forcing a transcode only adds an FFmpeg stage that also has to
      // wait on the same slow pieces, so nothing ever reaches the player. Only
      // containers the browser genuinely cannot demux need the transcode path.
      const errText = `${err?.message || ''}\n${err?.stderr || ''}`;
      const fallbackBrokenMp4Index = /Cannot find an index entry before timestamp|Missing key frame while searching for timestamp/i.test(errText);
      const nativeContainers = ['.mp4', '.m4v', '.mov', '.webm'];
      // Unknown extension (metadata not resolved yet): let the browser try the
      // native path first. Forcing a transcode here only adds an FFmpeg stage
      // that has to wait on the same slow pieces and can never start.
      // Exception: if ffprobe already saw a broken MP4 edit-list/index before timing out,
      // force sequential HLS remux so Chrome doesn't walk the entire file.
      const fallbackNeedsTranscode = fallbackBrokenMp4Index || (torrentExt ? !nativeContainers.includes(torrentExt) : false);
      if (fallbackBrokenMp4Index) {
        try {
          const targetObj = new URL(resolvedUrl);
          const infoHash = targetObj.searchParams.get('infoHash');
          const fileIndex = targetObj.searchParams.get('fileIndex') || '0';
          if (infoHash) updateCachedTorrentDuration(infoHash, 0, { fileIndex, needsTranscode: true, brokenMp4Index: true });
        } catch (e) { /* ignore */ }
      }
      console.log(`[Probe] Torrent probe failed/timed out. Applying smart fallback for ext: ${torrentExt || '(unknown)'} -> needsTranscode=${fallbackNeedsTranscode} brokenMp4Index=${fallbackBrokenMp4Index}`);
      res.json({
        needsTranscode: fallbackNeedsTranscode,
        brokenMp4Index: fallbackBrokenMp4Index,
        container: (torrentExt || '.mp4').replace('.', ''),
        videoCodec: 'h264',
        audioCodec: 'aac',
        duration: 0,
        videoSupported: true,
        audioSupported: true,
        containerSupported: nativeContainers.includes(torrentExt)
      });
      return;
    }

    res.status(500).json({ error: 'Probe failed: ' + err.message });
  }
});

// ─── /api/hls ─────────────────────────────────────────────────────────────────
// HLS output for devices/browsers where progressive MP4 playback is unreliable
// (LG webOS, Android TV, older Chromium). The playlist is a plain VOD list built
// from the probed duration; segments are generated on demand and cached on
// disk. Segment 0 is stream-copied; later segments are re-encoded to H.264/AAC
// with exact keyframes at the requested boundary so consecutive segments stay
// contiguous regardless of the source's keyframe spacing. Home-hosted servers
// have CPU headroom; progressive playback (`?hls=0`) remains lossless.
const HLS_SEGMENT_SECONDS = 4;
const HLS_CACHE_DIR = path.join(__dirname, 'scratch', 'hls_cache');
const HLS_CACHE_MAX_BYTES = (parseInt(process.env.HLS_CACHE_MAX_MB || '', 10) || 1500) * 1024 * 1024;
const hlsInflight = new Map();
const hlsWaiters = [];
let hlsActiveGenerations = 0;

// A torrent's segment length is derived from its GOP once, then reused. Without
// this, every playlist refresh could report a slightly different EXTINF and
// shift every segment boundary, invalidating the segment cache.
const hlsSegmentSecondsMemo = new Map();
function hlsSegSecondsKey(infoHash, fileIndex, variant) {
  return `${infoHash}:${fileIndex}:${variant}`;
}

function hlsSourceUrl(infoHash, fileIndex) {
  return `http://127.0.0.1:${PORT}/api/torrent/stream?infoHash=${encodeURIComponent(infoHash)}&fileIndex=${encodeURIComponent(fileIndex)}`;
}

// The `_v5` suffix invalidates older zerolatency/unbounded-bitrate segments.
function hlsVariantKey(vcodec, acodec) {
  return `${(vcodec || 'auto').toLowerCase()}_${(acodec || 'auto').toLowerCase()}_v5`;
}

// The cache key includes the exact start offset, not just the index. Segment
// boundaries are derived from a GOP probe, and that probe can drift by a few
// hundredths of a second (or more on long-GOP sources) between playlist
// requests. Reusing `<index>.ts` across different boundaries makes neighbouring
// segments overlap, which players reject as
// "Parsed buffers not in DTS sequence". Keying by index + start keeps every
// cached segment aligned with the playlist that asked for it.
function hlsSegmentStartTag(start) {
  const ms = Number(start);
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms * 1000) : 0;
}

function hlsSegmentPath(infoHash, fileIndex, variant, index, start = 0) {
  return path.join(HLS_CACHE_DIR, infoHash, String(fileIndex), variant, `${index}-${hlsSegmentStartTag(start)}.ts`);
}

function hlsAudioArgs(acodec) {
  const codec = (acodec || '').toLowerCase();
  if (codec === 'aac' || codec === 'mp3') return ['-c:a', 'copy'];
  return ['-c:a', 'aac', '-b:a', '160k', '-ac', '2'];
}

async function withHlsSlot(fn, signal) {
  if (signal?.aborted) throw new Error('aborted');
  if (hlsActiveGenerations >= 3) {
    await new Promise((resolve, reject) => {
      const entry = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        const idx = hlsWaiters.indexOf(entry);
        if (idx !== -1) hlsWaiters.splice(idx, 1);
        reject(new Error('aborted'));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      hlsWaiters.push(entry);
    });
  }
  if (signal?.aborted) throw new Error('aborted');
  hlsActiveGenerations += 1;
  try {
    return await fn();
  } finally {
    hlsActiveGenerations -= 1;
    const next = hlsWaiters.shift();
    if (next) next();
  }
}

const hlsSequentialRemuxes = new Map();

function hlsSequentialDir(infoHash, fileIndex, variant) {
  return path.join(HLS_CACHE_DIR, infoHash.toLowerCase(), String(fileIndex), `${variant}_seq`);
}

async function ensureSequentialHlsRemux(infoHash, fileIndex, variant) {
  const dir = hlsSequentialDir(infoHash, fileIndex, variant);
  const playlistPath = path.join(dir, 'seq.m3u8');
  const key = `${infoHash.toLowerCase()}:${fileIndex}:${variant}`;
  let entry = hlsSequentialRemuxes.get(key);

  let hasValidCompleteCache = false;
  if (!entry && fs.existsSync(playlistPath)) {
    const raw = fs.readFileSync(playlistPath, 'utf8');
    if (raw.includes('#EXT-X-ENDLIST')) {
      const segFiles = raw.split('\n').map(l => l.trim()).filter(l => /^seq_\d{5}\.ts$/.test(l));
      hasValidCompleteCache = segFiles.length > 0 && segFiles.every(f => fs.existsSync(path.join(dir, f)));
      if (!hasValidCompleteCache) {
        console.log(`[HLS] Stale/pruned sequential cache for ${infoHash}/${fileIndex} (missing segments) — resetting`);
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
      }
    }
  }

  if (!entry && !hasValidCompleteCache) {
    fs.mkdirSync(dir, { recursive: true });
    const source = hlsSourceUrl(infoHash, fileIndex);
    const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';
    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-seekable', '0',
      '-headers', `X-RawStream-FFmpeg: 1\r\nUser-Agent: ${ua}\r\n`,
      '-protocol_whitelist', FFMPEG_PROTOCOLS,
      '-i', source,
      '-map', '0:v:0', '-map', '0:a:0?',
      '-c:v', 'copy', '-c:a', 'copy',
      '-f', 'hls',
      '-hls_time', '6',
      '-hls_list_size', '0',
      '-hls_playlist_type', 'event',
      '-hls_flags', 'temp_file',
      '-hls_segment_filename', path.join(dir, 'seq_%05d.ts'),
      playlistPath
    ];
    console.log(`[HLS] Starting sequential -c copy remux for ${infoHash}/${fileIndex}`);
    const ff = spawn(FFMPEG, args);
    let stderr = '';
    ff.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    const done = new Promise((resolve, reject) => {
      ff.on('error', reject);
      ff.on('close', (code) => {
        if (code === 0) {
          console.log(`[HLS] Sequential remux complete for ${infoHash}/${fileIndex}`);
          pruneHlsCache();
          resolve(playlistPath);
        } else {
          reject(new Error(`Sequential HLS remux failed (code ${code}): ${stderr.trim()}`));
        }
      });
    });
    done.finally(() => {
      if (hlsSequentialRemuxes.get(key) === entry) hlsSequentialRemuxes.delete(key);
    }).catch((err) => console.warn('[HLS] Sequential remux error:', err.message));
    entry = { ff, done, dir, playlistPath };
    hlsSequentialRemuxes.set(key, entry);
  }

  // Wait up to 20s for the first segment to appear in seq.m3u8
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (fs.existsSync(playlistPath)) {
      const content = fs.readFileSync(playlistPath, 'utf8');
      if (/seq_\d{5}\.ts/.test(content)) return playlistPath;
    }
    await new Promise(r => setTimeout(r, 250));
  }
  return playlistPath;
}

let hlsPruneRunning = false;
function pruneHlsCache() {
  if (hlsPruneRunning) return;
  hlsPruneRunning = true;
  setTimeout(() => {
    try {
      if (!fs.existsSync(HLS_CACHE_DIR)) return;
      const files = [];
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.isFile() && entry.name.endsWith('.ts')) {
            const st = fs.statSync(full);
            files.push({ full, size: st.size, mtime: st.mtimeMs });
          }
        }
      };
      walk(HLS_CACHE_DIR);
      let total = files.reduce((sum, f) => sum + f.size, 0);
      if (total <= HLS_CACHE_MAX_BYTES) return;
      const prunedDirs = new Set();
      files.sort((a, b) => a.mtime - b.mtime);
      for (const file of files) {
        if (total <= HLS_CACHE_MAX_BYTES) break;
        try {
          fs.unlinkSync(file.full);
          total -= file.size;
          prunedDirs.add(path.dirname(file.full));
        } catch (e) { /* ignore */ }
      }
      for (const dir of prunedDirs) {
        const seqPlaylist = path.join(dir, 'seq.m3u8');
        if (fs.existsSync(seqPlaylist)) {
          try { fs.unlinkSync(seqPlaylist); } catch (e) { /* ignore */ }
        }
      }
      console.log(`[HLS] Pruned segment cache to ${(total / 1024 / 1024).toFixed(1)}MB`);
    } catch (err) {
      console.warn('[HLS] Cache prune failed:', err.message);
    } finally {
      hlsPruneRunning = false;
    }
  }, 2000);
}

async function generateHlsSegment({ infoHash, fileIndex, index, start, length, vcodec, acodec, cachePath, signal }) {
  // Always encode every HLS segment uniformly (H.264 High + Stereo AAC) with an
  // exact keyframe at `start`. Copying segment 0 while encoding later segments
  // mixes H.264 profiles and audio channel counts (e.g. 5.1 -> 2.0) and
  // triggers MSE `bufferAppendError` in hls.js.
  const copyMode = false;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    const tmpPath = `${cachePath}.part-${process.pid}-${Date.now()}`;
    const out = fs.createWriteStream(tmpPath);
    const source = hlsSourceUrl(infoHash, fileIndex);
    const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';

    const args = [
      '-hide_banner', '-loglevel', 'error',
      '-fflags', '+genpts+fastseek',
      '-probesize', '8M', '-analyzeduration', '3M',
      '-ss', (start > 0 ? start + 0.01 : 0).toFixed(3),
      '-headers', `X-RawStream-FFmpeg: 1\r\nUser-Agent: ${ua}\r\n`,
      '-protocol_whitelist', FFMPEG_PROTOCOLS,
      '-i', source,
      '-t', (copyMode ? Math.max(0.2, length - 0.35) : Math.max(0.2, length - 0.06)).toFixed(3),
      '-map', '0:v:0', '-map', '0:a:0?',
      ...(copyMode
        ? ['-c:v', 'copy', ...hlsAudioArgs(acodec)]
        : ['-c:v', 'libx264', '-preset', 'veryfast',
           '-profile:v', 'high', '-level:v', '4.1', '-crf', '23',
           '-maxrate', '3000k', '-bufsize', '6000k',
           '-pix_fmt', 'yuv420p', '-threads', '0',
           '-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-af', 'aresample=async=1']),
      '-output_ts_offset', start.toFixed(3),
      '-muxdelay', '0', '-muxpreload', '0',
      '-max_muxing_queue_size', '1024',
      '-f', 'mpegts', 'pipe:1'
    ];

    console.log(`[HLS] Generating segment ${index} (${start.toFixed(1)}s +${length.toFixed(1)}s) v=${vcodec || '?'} a=${acodec || '?'} encode`);
    const ff = spawn(FFMPEG, args);
    let stderr = '';
    let settled = false;
    let abortedReason = null;

    const cleanup = () => {
      clearTimeout(segTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const killFf = (reason) => {
      if (settled) return;
      abortedReason = reason;
      try { ff.kill('SIGKILL'); } catch (e) {}
      try { out.destroy(); } catch (e) {}
      try { fs.unlinkSync(tmpPath); } catch (e) {}
    };

    const onAbort = () => killFf('client disconnected');
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    // Bound segment generation so a stalled torrent piece never holds an HLS
    // worker slot indefinitely.
    const segTimer = setTimeout(() => killFf('segment timeout (45s)'), 45000);

    ff.stdout.pipe(out);

    ff.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });

    ff.on('error', (err) => {
      cleanup();
      if (settled) return;
      settled = true;
      try { out.destroy(); } catch (e) {}
      try { fs.unlinkSync(tmpPath); } catch (e) {}
      reject(err);
    });

    ff.on('close', (code) => {
      cleanup();
      if (settled) return;
      if (abortedReason) {
        settled = true;
        try { fs.unlinkSync(tmpPath); } catch (e) {}
        reject(new Error(`HLS segment ${index} cancelled: ${abortedReason}`));
        return;
      }
      out.end(() => {
        if (settled) return;
        settled = true;
        let size = 0;
        try { size = fs.statSync(tmpPath).size; } catch (e) { size = 0; }
        if (code === 0 && size > 0) {
          try { fs.renameSync(tmpPath, cachePath); } catch (e) {
            try { fs.copyFileSync(tmpPath, cachePath); fs.unlinkSync(tmpPath); } catch (e2) {}
          }
          pruneHlsCache();
          resolve(cachePath);
        } else {
          try { fs.unlinkSync(tmpPath); } catch (e) {}
          console.error(`[HLS] Segment ${index} failed (code ${code}): ${stderr.slice(-600)}`);
          reject(new Error(`ffmpeg exited ${code}`));
        }
      });
    });
  });
}

function serveHlsFile(req, res, filePath) {
  let stat;
  try { stat = fs.statSync(filePath); } catch (e) { console.warn(`[HLS] 404 serving ${filePath}`); res.status(404).end(); return; }
  res.setHeader('Content-Type', 'video/mp2t');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  const range = req.headers.range;
  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    let start = parseInt(parts[0], 10);
    if (!Number.isFinite(start) || start < 0) start = 0;
    let end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
    if (!Number.isFinite(end) || end >= stat.size) end = stat.size - 1;
    if (start >= stat.size || end < start) {
      res.status(416).setHeader('Content-Range', `bytes */${stat.size}`).end();
      return;
    }
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    res.setHeader('Content-Length', end - start + 1);
    try { res.flushHeaders(); } catch (e) {}
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }
  res.status(200);
  res.setHeader('Content-Length', stat.size);
  fs.createReadStream(filePath).pipe(res);
}

function probeHlsSegmentDuration(filePath) {
  return new Promise((resolve) => {
    execFile(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', filePath], { timeout: 15000 }, (err, stdout) => {
      if (err) { resolve(0); return; }
      const value = parseFloat(String(stdout).trim());
      resolve(Number.isFinite(value) && value > 0 ? value : 0);
    });
  });
}

// `-c:v copy` can only cut on keyframes. The real GOP length is therefore the
// only segment duration that keeps every segment independently decodable and
// keeps the playlist timeline accurate. Measure it from the first generated
// segment (which contains the first two keyframes) instead of scanning the
// whole torrent.
function probeHlsGop(filePath) {
  return new Promise((resolve) => {
    const args = [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0', filePath
    ];
    execFile(FFPROBE, args, { timeout: 20000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) { resolve(0); return; }
      const keyframes = String(stdout)
        .split('\n')
        .map((line) => line.split(','))
        .filter((parts) => parts[1] && parts[1].includes('K'))
        .map((parts) => parseFloat(parts[0]))
        .filter((value) => Number.isFinite(value))
        .sort((a, b) => a - b);
      if (keyframes.length < 2) { resolve(0); return; }
      const delta = keyframes[1] - keyframes[0];
      resolve(Number.isFinite(delta) && delta > 0.2 ? delta : 0);
    });
  });
}

// Generate (or reuse) one segment. Dedupes concurrent requests for the same
// byte range, tracks active HTTP listeners so orphaned FFmpeg jobs abort on
// client disconnect, and caps concurrent remuxes.
async function ensureHlsSegment({ infoHash, fileIndex, index, start, length, vcodec, acodec, res }) {
  const variant = hlsVariantKey(vcodec, acodec);
  const cachePath = hlsSegmentPath(infoHash, fileIndex, variant, index, start);
  if (fs.existsSync(cachePath)) return cachePath;

  let entry = hlsInflight.get(cachePath);
  if (!entry) {
    const controller = new AbortController();
    const job = withHlsSlot(
      () => generateHlsSegment({ infoHash, fileIndex, index, start, length, vcodec, acodec, cachePath, signal: controller.signal }),
      controller.signal
    );
    entry = { job, controller, listeners: 0 };
    hlsInflight.set(cachePath, entry);
    job.finally(() => {
      if (hlsInflight.get(cachePath) === entry) hlsInflight.delete(cachePath);
    }).catch(() => {});
  }

  entry.listeners += 1;
  let released = false;
  const releaseListener = () => {
    if (released) return;
    released = true;
    entry.listeners = Math.max(0, entry.listeners - 1);
    if (entry.listeners === 0) {
      entry.controller.abort();
    }
  };
  const onResClose = () => {
    if (res && !res.writableEnded) releaseListener();
  };
  if (res) res.once('close', onResClose);
  try {
    return await entry.job;
  } finally {
    if (res) res.removeListener('close', onResClose);
    released = true;
    entry.listeners = Math.max(0, entry.listeners - 1);
  }
}

app.get('/api/hls/playlist.m3u8', async (req, res) => {
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Accept-Ranges', 'bytes');

  const infoHash = String(req.query.infoHash || '').toLowerCase();
  const fileIndex = parseInt(req.query.fileIndex || '0', 10) || 0;
  const vcodec = String(req.query.vcodec || '').toLowerCase();
  const acodec = String(req.query.acodec || '').toLowerCase();

  if (!/^[a-f0-9]{40}$/.test(infoHash)) {
    res.status(400).send('#EXTM3U\n#EXT-X-ERROR: invalid infoHash\n');
    return;
  }

  let duration = parseFloat(req.query.duration);
  if (!(Number.isFinite(duration) && duration > 0)) {
    duration = Number(getCachedTorrentMeta(infoHash)?.duration || 0);
  }
  if (!(Number.isFinite(duration) && duration > 0)) {
    // The player usually probes first and passes duration. If it has not, run
    // the same ffprobe once (deduped/cached by /api/probe) so HLS can still
    // start instead of failing with an unknown timeline.
    try {
      const probeUrl = `http://127.0.0.1:${PORT}/api/probe?url=${encodeURIComponent(`/api/torrent/stream?infoHash=${infoHash}&fileIndex=${fileIndex}`)}`;
      const probeRes = await fetch(probeUrl, { signal: AbortSignal.timeout(60000) });
      if (probeRes.ok) {
        const meta = await probeRes.json();
        duration = Number(meta.duration) || 0;
      }
    } catch (err) {
      console.warn('[HLS] Duration probe failed:', err.message);
    }
  }
  if (!(Number.isFinite(duration) && duration > 0)) {
    res.status(409).send('#EXTM3U\n#EXT-X-ERROR: unknown duration\n');
    return;
  }

  const variant = hlsVariantKey(vcodec, acodec);
  const metaProbe = getCachedTorrentMeta(infoHash)?.probes?.[String(fileIndex)];
  if (metaProbe?.brokenMp4Index && (!vcodec || vcodec === 'h264') && (!acodec || acodec === 'aac')) {
    try {
      const seqPlaylistPath = await ensureSequentialHlsRemux(infoHash, fileIndex, variant);
      if (fs.existsSync(seqPlaylistPath)) {
        const raw = fs.readFileSync(seqPlaylistPath, 'utf8');
        const rewritten = raw.split('\n').map((line) => {
          const trimmed = line.trim();
          if (/^seq_\d{5}\.ts$/.test(trimmed)) {
            const q = new URLSearchParams({ infoHash, fileIndex: String(fileIndex), seq: trimmed, vcodec, acodec });
            return `segment.ts?${q.toString()}`;
          }
          return line;
        }).join('\n');
        res.send(rewritten);
        return;
      }
    } catch (err) {
      console.warn(`[HLS] Sequential playlist failed for ${infoHash}/${fileIndex}:`, err.message);
    }
  }

  const segKey = hlsSegSecondsKey(infoHash, fileIndex, variant);
  const seg0Path = hlsSegmentPath(infoHash, fileIndex, variant, 0, 0);
  // Prefer the length this torrent already settled on so repeated playlist
  // fetches cannot shift every segment boundary.
  let segmentSeconds = hlsSegmentSecondsMemo.get(segKey);
  if (!(Number.isFinite(segmentSeconds) && segmentSeconds > 0)) {
    segmentSeconds = parseFloat(req.query.seg);
  }
  if (!(Number.isFinite(segmentSeconds) && segmentSeconds > 0)) {
    // Every segment is re-encoded with exact boundary keyframes, so uniform
    // fixed-duration segments work immediately with zero startup GOP probe.
    segmentSeconds = HLS_SEGMENT_SECONDS;
  }
  if (!(Number.isFinite(segmentSeconds) && segmentSeconds > 0)) segmentSeconds = 6;
  segmentSeconds = Math.min(20, Math.max(2, segmentSeconds));
  hlsSegmentSecondsMemo.set(segKey, segmentSeconds);

  const segmentCount = Math.max(1, Math.ceil(duration / segmentSeconds));
  const targetDuration = Math.ceil(segmentSeconds);
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    `#EXT-X-TARGETDURATION:${targetDuration}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXT-X-INDEPENDENT-SEGMENTS'
  ];
  for (let i = 0; i < segmentCount; i += 1) {
    const start = i * segmentSeconds;
    const length = Math.min(segmentSeconds, duration - start);
    if (length <= 0) break;
    const query = new URLSearchParams({
      infoHash,
      fileIndex: String(fileIndex),
      i: String(i),
      seg: segmentSeconds.toFixed(3),
      duration: duration.toFixed(3),
      vcodec,
      acodec
    });
    lines.push(`#EXTINF:${length.toFixed(3)},`);
    lines.push(`segment.ts?${query.toString()}`);
  }
  lines.push('#EXT-X-ENDLIST');
  res.send(lines.join('\n') + '\n');
  console.log(`[HLS] Playlist ${infoHash}/${fileIndex}: ${segmentCount} segments @ ${segmentSeconds.toFixed(2)}s, ${duration.toFixed(1)}s, variant=${variant}`);
});

app.get('/api/hls/segment.ts', async (req, res) => {
  const infoHash = String(req.query.infoHash || '').toLowerCase();
  const fileIndex = parseInt(req.query.fileIndex || '0', 10) || 0;
  const seqName = String(req.query.seq || '');
  const index = parseInt(req.query.i || '-1', 10);
  const vcodec = String(req.query.vcodec || '').toLowerCase();
  const acodec = String(req.query.acodec || '').toLowerCase();

  if (!/^[a-f0-9]{40}$/.test(infoHash)) {
    res.status(400).end();
    return;
  }

  if (seqName) {
    if (!/^seq_\d{5}\.ts$/.test(seqName)) { res.status(400).end(); return; }
    const variant = hlsVariantKey(vcodec, acodec);
    const seqPath = path.join(hlsSequentialDir(infoHash, fileIndex, variant), seqName);
    const deadline = Date.now() + 15000;
    while (!fs.existsSync(seqPath) && Date.now() < deadline && !req.destroyed) {
      await new Promise(r => setTimeout(r, 200));
    }
    if (!fs.existsSync(seqPath) || req.destroyed) { res.status(404).end(); return; }
    serveHlsFile(req, res, seqPath);
    return;
  }

  if (!Number.isFinite(index) || index < 0) {
    res.status(400).end();
    return;
  }

  let duration = parseFloat(req.query.duration);
  if (!(Number.isFinite(duration) && duration > 0)) {
    duration = Number(getCachedTorrentMeta(infoHash)?.duration || 0);
  }
  if (!(Number.isFinite(duration) && duration > 0)) {
    res.status(409).end();
    return;
  }

  // Match the playlist this segment came from. The memo (set when the playlist
  // was rendered) wins over the query so a stale/rounded `seg` cannot shift the
  // boundary and overlap the neighbouring segment.
  const variant = hlsVariantKey(vcodec, acodec);
  let segmentSeconds = hlsSegmentSecondsMemo.get(hlsSegSecondsKey(infoHash, fileIndex, variant));
  if (!(Number.isFinite(segmentSeconds) && segmentSeconds > 0)) {
    segmentSeconds = parseFloat(req.query.seg);
  }
  if (!(Number.isFinite(segmentSeconds) && segmentSeconds > 0)) segmentSeconds = 6;
  segmentSeconds = Math.min(20, Math.max(2, segmentSeconds));

  const start = index * segmentSeconds;
  if (start >= duration) { res.status(416).end(); return; }
  const length = Math.min(segmentSeconds, duration - start);

  try {
    const cachePath = await ensureHlsSegment({ infoHash, fileIndex, index, start, length, vcodec, acodec, res });
    if (res.writableEnded || req.destroyed) return;
    serveHlsFile(req, res, cachePath);
  } catch (err) {
    if (req.destroyed || err.message.includes('cancelled') || err.message.includes('aborted')) return;
    console.error(`[HLS] Segment ${infoHash}/${fileIndex}/${index} error:`, err.message);
    if (!res.headersSent) res.status(502).end();
  }
});

// ─── /api/stream ───────────────────────────────────────────────────────────────
// Proxy / transcode OneDrive or local files.
app.get('/api/stream', async (req, res) => {

  const { url: targetUrl, transcode, start, vcodec, acodec } = req.query;
  if (!targetUrl) { res.status(400).send('Missing url'); return; }

  let resolvedUrl = targetUrl;
  if (targetUrl.startsWith('/')) {
    if (targetUrl.startsWith('/api/')) {
      resolvedUrl = `http://127.0.0.1:${PORT}${targetUrl}`;
    }
  }

  // Extract the underlying raw stream URL if we are wrapping another /api/stream URL
  try {
    const parsed = new URL(resolvedUrl, `http://127.0.0.1:${PORT}`);
    if (parsed.pathname === '/api/stream' && parsed.searchParams.has('url')) {
      const inner = parsed.searchParams.get('url');
      if (inner) {
        resolvedUrl = inner.startsWith('/api/') ? `http://127.0.0.1:${PORT}${inner}` : inner;
      }
    }
  } catch (e) {
    // ignore URL parsing errors
  }

  // Ensure internal API routes resolve to zero-latency local loopback 127.0.0.1:PORT for FFmpeg
  if (resolvedUrl.includes('/api/torrent/stream') || resolvedUrl.includes('/api/gdrive-stream')) {
    try {
      const u = new URL(resolvedUrl, `http://127.0.0.1:${PORT}`);
      resolvedUrl = `http://127.0.0.1:${PORT}${u.pathname}${u.search}`;
      
      // If this is a torrent stream, ensure we also add trackers if provided in the original query
      if (u.pathname.includes('/api/torrent/stream') && req.query.tracker) {
         resolvedUrl += (u.search ? '&' : '?') + 'tracker=' + encodeURIComponent(req.query.tracker);
      }
    } catch (e) {}
  }

  const checked = resolveMediaUrl(resolvedUrl);
  if (!checked) { res.status(403).send('URL not allowed'); return; }
  resolvedUrl = checked.url;
  const isLocal = checked.isLocal;

  const ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';

  if (transcode === 'true' || req.query.quality) {
    const startT = start || '0';
    const unsupportedVideo = ['h265', 'hevc', 'dvh1', 'dvhe', 'vc1', 'mpeg2video', 'theora'];
    const unsupportedAudio = ['ac3', 'eac3', 'dts', 'dtsc', 'dtse', 'truehd', 'mlp'];
    const targetQuality = req.query.quality || 'original';

    const isSeeking = startT && startT !== '0';
    const isTorrentStream = resolvedUrl.includes('/api/torrent/stream');
    const cachedProbeEntry = getProbeCache(resolvedUrl);
    const cachedProbeMeta = cachedProbeEntry?.value || null;
    const sourceVideoCodec = (vcodec || cachedProbeMeta?.videoCodec || '').toLowerCase();
    const sourceAudioCodec = (acodec || cachedProbeMeta?.audioCodec || '').toLowerCase();
    const is10Bit = !!cachedProbeMeta?.is10Bit;
    // Seeking must NOT force a full re-encode. On a free 0.1-CPU host a 1080p
    // libx264 encode can never keep up with realtime playback, which is why
    // every forward seek used to stall forever. Input-side `-ss` + stream copy
    // is fast and keeps timestamps aligned.
    const canCopyVideo = !unsupportedVideo.includes(sourceVideoCodec) && !is10Bit;
    const canCopyAudio = !unsupportedAudio.includes(sourceAudioCodec);

    let vopts = [];
    if (targetQuality === '720p') {
      vopts = ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '23', '-g', '24', '-threads', '0', '-vf', 'scale=-2:720', '-pix_fmt', 'yuv420p', '-b:v', '1500k', '-maxrate', '2000k', '-bufsize', '3000k'];
    } else if (targetQuality === '480p') {
      vopts = ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '23', '-g', '24', '-threads', '0', '-vf', 'scale=-2:480', '-pix_fmt', 'yuv420p', '-b:v', '800k', '-maxrate', '1200k', '-bufsize', '1800k'];
    } else if (isTorrentStream) {
      // Stream-copy 8-bit browser-compatible video (H.264/VP8/VP9/AV1) and
      // re-encode HEVC, 10-bit H.264, MPEG-4, VC-1, MPEG-2, Theora, etc.
      const hardUnsupported = ['vc1', 'mpeg2video', 'theora', 'mpeg4', 'msmpeg4', 'msmpeg4v3', 'vp6', 'hevc', 'h265'];
      const canRemux = !hardUnsupported.includes(sourceVideoCodec) && !is10Bit;
      vopts = canRemux
        ? ['-c:v', 'copy']
        : ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-profile:v', 'high', '-level:v', '4.1', '-crf', '22', '-pix_fmt', 'yuv420p', '-g', '48', '-sc_threshold', '0', '-threads', '0'];
    } else if (canCopyVideo) {
      // Source is already a browser-compatible codec (h264/vp8/vp9/av1) — just remux, don't re-encode.
      // This reduces CPU usage by ~95% and eliminates transcoding bottleneck.
      vopts = ['-c:v', 'copy'];
    } else {
      vopts = ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '23', '-g', '24', '-threads', '0', '-pix_fmt', 'yuv420p'];
    }
    const isVideoCopy = vopts[0] === '-c:v' && vopts[1] === 'copy';

    // Torrent metadata may be unavailable or may describe only the container.
    // Always encode torrent audio as AAC so AC3/DTS/TrueHD tracks cannot become
    // silent in browsers. Preserve compatible audio for regular cloud streams.
    const aopts = (canCopyAudio && !isTorrentStream)
      ? ['-c:a', 'copy']
      : ['-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-af', 'aresample=async=1'];

    const cacheKey = crypto.createHash('md5').update(`${resolvedUrl}_${targetQuality}_${startT}_${sourceVideoCodec}_${sourceAudioCodec}_${is10Bit ? '10' : '8'}`).digest('hex');
    const cachePath = path.join(CACHE_DIR, `${cacheKey}.mp4`);
    // Identifies the same source regardless of seek position. Used to retire the
    // previous seek transcode so repeated seeks do not accumulate FFmpeg
    // processes and multi-hundred-MB cache files.
    const sourceKey = crypto.createHash('md5').update(`${resolvedUrl}_${targetQuality}_${vcodec || ''}_${acodec || ''}`).digest('hex');

    let active = activeTranscodes.get(cacheKey);
    if (!active) {
      // Keep recent transcodes instead of retiring every other one for the
      // same source: seeking back to an already-transcoded position resumes
      // from the cache file instead of spawning FFmpeg again. The hard cap
      // below still bounds processes and disk.
      const MAX_ACTIVE_TRANSCODES = parseInt(process.env.MAX_ACTIVE_TRANSCODES || '', 10) || 3;
      while (activeTranscodes.size >= MAX_ACTIVE_TRANSCODES) {
        let oldestKey = null;
        let oldestAt = Infinity;
        let idleKey = null;
        let idleAt = Infinity;
        for (const [key, other] of activeTranscodes) {
          const at = other.lastAccess || other.createdAt;
          if (at < oldestAt) { oldestAt = at; oldestKey = key; }
          if (other.clientsCount <= 0 && at < idleAt) { idleAt = at; idleKey = key; }
        }
        const victimKey = idleKey || oldestKey;
        if (!victimKey) break;
        console.log(`[TranscodeCache] Evicting LRU transcode ${victimKey} (limit ${MAX_ACTIVE_TRANSCODES})`);
        activeTranscodes.get(victimKey).destroy();
        activeTranscodes.delete(victimKey);
      }
      let ffArgs = [];
      const syncArgs = isVideoCopy ? [] : ['-vsync', 'cfr'];
      if (isTorrentStream) {
        ffArgs = [
          '-fflags', '+genpts+fastseek',
          '-probesize', '8M',
          '-analyzeduration', '3M',
          ...(startT && startT !== '0' ? ['-ss', startT] : []),
          '-headers', `X-RawStream-FFmpeg: 1\r\nUser-Agent: ${ua}\r\n`,
          '-protocol_whitelist', FFMPEG_PROTOCOLS, '-i', resolvedUrl,
          ...vopts, ...aopts,
          '-avoid_negative_ts', 'make_zero',
          ...syncArgs,
          '-f', 'mp4',
          '-movflags', 'empty_moov+frag_keyframe+default_base_moof+frag_custom',
          '-frag_duration', '100000',
          '-'
        ];
      } else {
        // Torrent streams are the latency-critical path: only read enough of
        // the header to identify the streams before writing the first fragment.
        // (Codec/extradata lives in the first few KB for MP4/MKV.)
        const probeSize = '512k';
        const analyzeDuration = '1M';
        const inputArgs = ['-fflags', '+genpts', '-probesize', probeSize, '-analyzeduration', analyzeDuration];
        if (startT && startT !== '0') {
          inputArgs.push('-ss', startT);
        }
        if (!isLocal) {
          inputArgs.push('-reconnect', '1', '-reconnect_at_eof', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
        }
        ffArgs = isLocal
          ? [...inputArgs, '-protocol_whitelist', FFMPEG_PROTOCOLS, '-i', resolvedUrl, ...vopts, ...aopts, '-avoid_negative_ts', 'make_zero', ...syncArgs, '-f', 'mp4', '-movflags', 'empty_moov+frag_keyframe+default_base_moof+frag_custom', '-frag_duration', '100000', '-']
          : [...inputArgs, '-headers', `X-RawStream-FFmpeg: 1\r\nUser-Agent: ${ua}\r\n`, '-protocol_whitelist', FFMPEG_PROTOCOLS, '-i', resolvedUrl, ...vopts, ...aopts, '-avoid_negative_ts', 'make_zero', ...syncArgs, '-f', 'mp4', '-movflags', 'empty_moov+frag_keyframe+default_base_moof+frag_custom', '-frag_duration', '100000', '-'];
      }

      console.log(`[TranscodeCache] Starting new FFmpeg for cacheKey: ${cacheKey}. Args:`, ffArgs.join(' '));
      const ff = spawn(FFMPEG, ffArgs);
      if (!fs.existsSync(CACHE_DIR)) {
        fs.mkdirSync(CACHE_DIR, { recursive: true });
      }
      active = new ActiveTranscode(cacheKey, cachePath, ff);
      active.isTorrent = isTorrentStream;
      active.sourceKey = sourceKey;
      active.infoHash = resolvedUrl.match(/infoHash=([a-f0-9]+)/i)?.[1]?.toLowerCase() || '';
      activeTranscodes.set(cacheKey, active);

      ff.stdout.on('data', (chunk) => {
        active.write(chunk);
      });

      ff.stderr.on('data', (d) => {
        const msg = d.toString().trim();
        if (!msg.includes('past duration') && !msg.includes('speed=')) {
          console.error(`[FFmpeg Stderr ${cacheKey}]: ${msg}`);
        }
      });

      ff.on('close', (code, signal) => {
        console.log(`[FFmpeg Close ${cacheKey}] code=${code}, signal=${signal}`);
        active.finish();
      });

      ff.on('error', (err) => {
        console.error(`[FFmpeg Error ${cacheKey}]:`, err.message);
        active.finish();
      });
    }

    active.clientsCount += 1;
    active.lastAccess = Date.now();
    active.resumeEncoding();
    if (active.idleTimeout) {
      clearTimeout(active.idleTimeout);
      active.idleTimeout = null;
      console.log(`[TranscodeCache] Cancelled idle timeout for cacheKey: ${cacheKey}`);
    }

    const rangeHeader = req.headers.range;
    let startByte = 0;
    let endByte = null;
    if (rangeHeader) {
      const parts = rangeHeader.replace(/bytes=/, "").split("-");
      startByte = parseInt(parts[0], 10) || 0;
      if (parts[1]) {
        endByte = parseInt(parts[1], 10);
      }
    }

    const reader = new GrowingFileReader(cachePath, startByte, endByte, active);
    let responseStarted = false;
    let firstByteTimer = null;

    const clearFirstByteTimer = () => {
      if (firstByteTimer) {
        clearTimeout(firstByteTimer);
        firstByteTimer = null;
      }
    };

    const onClientClose = () => {
      responseStarted = true;
      clearFirstByteTimer();
      try { reader.destroy(); } catch (e) {}
    };

    const abortBeforeHeaders = (statusCode, payload) => {
      if (responseStarted || res.headersSent || res.writableEnded) return;
      responseStarted = true;
      clearFirstByteTimer();
      res.removeListener('close', onClientClose);
      try { reader.destroy(); } catch (e) {}
      if (statusCode === 503) {
        res.setHeader('Retry-After', '3');
      }
      res.status(statusCode).json(payload);
    };

    res.once('close', onClientClose);

    // Hold 200/206 headers until the first byte arrives so stalls/empty exits
    // return 503 Retry-After instead of an empty 200 video/mp4 or Cloudflare 524.
    firstByteTimer = setTimeout(() => {
      console.warn(`[TranscodeCache] First-byte timeout (25s) for ${cacheKey}, range: ${rangeHeader || 'full'}`);
      abortBeforeHeaders(503, { error: 'Transcode stream warming up, please retry', retryAfter: 3 });
    }, 25000);

    reader.once('data', (firstChunk) => {
      if (responseStarted) return;
      responseStarted = true;
      clearFirstByteTimer();

      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Cache-Control', 'no-cache');

      if (rangeHeader && (startByte > 0 || (endByte !== null && endByte >= startByte))) {
        const effectiveTotal = active.finished ? active.bytesWritten : '*';
        const end = endByte !== null
          ? endByte
          : (active.finished && active.bytesWritten > startByte ? active.bytesWritten - 1 : startByte + 32 * 1024 * 1024 - 1);
        res.status(206);
        res.setHeader('Content-Range', `bytes ${startByte}-${end}/${effectiveTotal}`);
      } else {
        res.status(200);
      }

      console.log(`[TranscodeCache] Serving cacheKey: ${cacheKey}, range: ${rangeHeader || 'full'}`);

      reader.pause();
      if (res.destroyed || res.writableEnded) {
        try { reader.destroy(); } catch (e) {}
        return;
      }
      const drained = res.write(firstChunk);
      const startPipe = () => {
        if (!res.destroyed && !res.writableEnded && !reader.destroyed) {
          reader.pipe(res);
        }
      };
      if (drained) {
        startPipe();
      } else {
        res.once('drain', startPipe);
      }
    });

    reader.once('end', () => {
      if (responseStarted || res.headersSent || res.writableEnded) return;
      if (active.finished && active.bytesWritten > 0 && startByte >= active.bytesWritten) {
        responseStarted = true;
        clearFirstByteTimer();
        res.removeListener('close', onClientClose);
        try { reader.destroy(); } catch (e) {}
        res.setHeader('Content-Range', `bytes */${active.bytesWritten}`);
        res.status(416).end();
        return;
      }
      abortBeforeHeaders(503, { error: 'Transcode stream produced no bytes, please retry', retryAfter: 3 });
    });

    reader.on('error', (err) => {
      console.error(`[TranscodeCache] Stream reader error for ${cacheKey}:`, err.message);
      if (!responseStarted) {
        abortBeforeHeaders(500, { error: err.message || 'Transcode stream read error' });
      } else if (!res.writableEnded) {
        try { res.end(); } catch (e) {}
      }
    });

    req.on('close', () => {
      if (!active.destroyed) {
        active.clientsCount -= 1;
        console.log(`[TranscodeCache] Client disconnected from cacheKey: ${cacheKey}. Remaining clients: ${active.clientsCount}`);
      }
      reader.destroy();

      if (!active.destroyed && active.clientsCount <= 0) {
        // Stop encoding while nobody is watching: the output written so far is
        // kept, and a seek back to this position resumes instantly.
        active.pauseEncoding();
        // Keep active transcode sessions alive for 30 minutes so that HTML5 video
        // pre-buffering (which closes TCP connections while playing out of buffer)
        // does not cause session destruction mid-stream.
        const timeoutMs = 2 * 60 * 1000; // 2 minutes for idle transcode streams
        console.log(`[TranscodeCache] No active clients. Starting ${timeoutMs / 1000}s idle timeout for cacheKey: ${cacheKey}`);
        active.idleTimeout = setTimeout(() => {
          console.log(`[TranscodeCache] Idle timeout triggered. Cleaning up cacheKey: ${cacheKey}`);
          active.destroy();
          if (activeTranscodes.get(cacheKey) === active) activeTranscodes.delete(cacheKey);
        }, timeoutMs);
      }
    });
    return;
  }

  // Direct proxy (local filesystem serving was removed: it allowed arbitrary file reads)
  try {
    const headers = { 'User-Agent': ua };
    if (req.headers.range) headers['range'] = req.headers.range;

    const response = await fetch(resolvedUrl, { headers, redirect: 'follow' });
    const ct = response.headers.get('content-type') || '';

    if (ct.includes('text/html')) {
      const html = await response.text();
      let code = 'ACCESS_DENIED';
      if (html.includes('Quota exceeded') || html.includes('quotaexceeded')) code = 'QUOTA_EXCEEDED';
      if (html.includes('sign in') || html.includes('Sign in')) code = 'AUTH_REQUIRED';
      res.status(code === 'QUOTA_EXCEEDED' ? 429 : 403)
         .setHeader('Content-Type', 'application/json')
         .json({ error: code });
      return;
    }

    res.status(response.status);
    ['content-type','content-length','content-range','accept-ranges','cache-control'].forEach(h => {
      const v = response.headers.get(h); if (v) res.setHeader(h, v);
    });
    res.setHeader('Accept-Ranges', 'bytes');
    if (response.body) Readable.fromWeb(response.body).pipe(res);
    else res.end();
  } catch (err) {
    console.error('[Stream]', err.message);
    if (!res.headersSent) res.status(500).send(err.message);
  }
});


// Helper to read raw body for POST .torrent uploads
async function readRawBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        return reject(new Error('Payload too large'));
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', err => reject(err));
  });
}

// ─── /api/torrent/info ─────────────────────────────────────────────────────────
app.all('/api/torrent/info', async (req, res) => {
  res.setHeader('Content-Type', 'application/json');

  try {
    let torrentSource;
    if (req.method === 'POST') {
      const buffer = await readRawBody(req, 10 * 1024 * 1024); // .torrent files
      if (!buffer || buffer.length === 0) {
        res.status(400).json({ error: 'Empty POST body' });
        return;
      }
      torrentSource = buffer;
    } else {
      const { torrentUrl } = req.query;
      if (!torrentUrl) {
        res.status(400).json({ error: 'Missing torrentUrl parameter' });
        return;
      }
      torrentSource = torrentUrl;
    }

    const requestedHash = extractInfoHash(torrentSource);

    // Remember the exact source even when the metadata fast path answers, so a
    // later stream request (or one after a process restart) can re-add with
    // the original trackers and peer hints instead of a bare infoHash.
    if (requestedHash && typeof torrentSource === 'string') {
      loadTorrentSources();
      const normalized = torrentSource.startsWith('magnet:') ? ensureMagnetTrackers(torrentSource) : torrentSource;
      if (torrentSources.get(requestedHash) !== normalized) {
        torrentSources.set(requestedHash, normalized);
        persistTorrentSources();
      }
    }

    // Fast path: if we have seen this torrent before, answer immediately with the
    // cached file list instead of waiting on P2P metadata resolution.
    const cached = getCachedTorrentMeta(requestedHash);
    if (cached) {
      console.log(`[TorrentInfo] Cache hit for ${requestedHash} — returning instantly`);
      const requestedLower = requestedHash.toLowerCase();
      if (!activeTorrents.has(requestedLower) && !pendingTorrentAdds.has(requestedLower)) {
        void addTorrent(torrentSource).catch(() => {});
      }
      res.json({
        name: cached.name,
        infoHash: cached.infoHash || requestedHash,
        duration: cached.duration || 0,
        probes: cached.probes || null,
        files: cached.files,
        cached: true,
        metaSource: 'meta-cache'
      });
      return;
    }

    const requestedHashLower = requestedHash ? requestedHash.toLowerCase() : null;
    const existing = requestedHashLower ? activeTorrents.get(requestedHashLower) : null;

    if (existing && existing.torrent.ready) {
      const torrent = existing.torrent;
      const files = torrent.files.map((file, idx) => ({
        name: file.name,
        path: file.path,
        length: file.length,
        index: idx
      }));
      const payload = {
        name: torrent.name,
        infoHash: torrent.infoHash,
        duration: 0,
        files,
        metaSource: torrent._rawstreamMeta?.source || 'p2p',
        metaMs: torrent._rawstreamMeta?.ms ?? null
      };
      saveTorrentMeta(torrent.infoHash, payload);
      res.json(payload);
      return;
    }

    // Not cached and not already being added — start background add and tell
    // the client to poll /api/torrent/status and retry.
    if (requestedHashLower && !pendingTorrentAdds.has(requestedHashLower)) {
      void addTorrent(torrentSource).catch(() => {
        // Background add may fail; client will retry on next info request.
      });
    }
    res.status(202).json({ status: 'adding', infoHash: requestedHashLower });
  } catch (err) {
    console.error('[TorrentInfo Error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── /api/torrent/status ───────────────────────────────────────────────────────
app.get('/api/torrent/status', (req, res) => {
  res.setHeader('Content-Type', 'application/json');

  const { infoHash } = req.query;
  if (!infoHash) {
    res.status(400).json({ error: 'Missing infoHash parameter' });
    return;
  }

  const hash = infoHash.toLowerCase();
  const entry = activeTorrents.get(hash);
  if (!entry) {
    // Metadata may still be resolving for a stream request that is already in
    // flight. Tell the client it is being added instead of 404 so it does not
    // tear down the request that is doing the work.
    if (pendingTorrentAdds.has(hash)) {
      res.status(202).json({ status: 'adding', infoHash: hash });
      return;
    }
    loadTorrentSources();
    if (torrentSources.has(hash) || getCachedTorrentMeta(hash)) {
      const hasStreamingTorrent = [...activeTorrents.values()].some((v) => (v.torrent?._activeStreamCount || 0) > 0);
      if (!hasStreamingTorrent || req.query.ensure === '1') {
        void addTorrent(torrentSources.get(hash) || hash).catch(() => {});
      }
      res.status(202).json({ status: 'adding', infoHash: hash });
      return;
    }
    res.status(404).json({ status: 'not_active', error: 'Torrent not active or cached' });
    return;
  }

  const { torrent } = entry;
  // Refresh idle timer only while resolving metadata / requested via ensure=1;
  // passive status polls must not keep an idle torrent swarming 24/7.
  if (!torrent.ready || req.query.ensure === '1') {
    entry.lastAccessed = Date.now();
  }
  // If an actively requested torrent (ensure=1) currently has scarce peers, nudge trackers
  // immediately (rate-limited to once every 10s per torrent).
  if (req.query.ensure === '1' && torrent.ready && !torrent.destroyed && !torrent.done) {
    const currentPeers = Number(torrent.numPeers || (Array.isArray(torrent.wires) ? torrent.wires.length : 0));
    const sinceLast = Date.now() - (torrent._lastForcedAnnounceAt || 0);
    if (currentPeers <= 2 && sinceLast > 10000) {
      torrent._lastForcedAnnounceAt = Date.now();
      console.log(`[TorrentStatus] ensure=1 with ${currentPeers} peer(s) — re-announcing: ${torrent.name}`);
      reannounceTorrent(torrent, { enrichIfLowPeers: true, reason: 'ensure=1' });
    }
  }

  const wires = Array.isArray(torrent.wires) ? torrent.wires : [];
  const numSeeds = wires.filter((w) => w && w.isSeeder).length;
  const numPeers = Number(torrent.numPeers || wires.length || 0);
  const numLeechers = Math.max(0, numPeers - numSeeds);
  const downloadSpeed = Number(torrent.downloadSpeed || 0);
  const uploadSpeed = Number(torrent.uploadSpeed || 0);
  // 1 Mbps = 1,000,000 bits/s. Speeds are bytes/s; *8 converts to bits/s.
  const bytesPerSecToMbps = (bytesPerSec) => +(bytesPerSec * 8 / 1e6).toFixed(3);

  // Piece map (webtor-style): total pieces, pieces on disk, + downsampled
  // per-cell fill 0..1 for rendering. `torrent.bitfield.get(i)` = piece i
  // verified/cached. Downsample to N cells so we never send 1-2k booleans.
  const pieces = Array.isArray(torrent.pieces) ? torrent.pieces : [];
  const pieceCount = pieces.length || 0;
  const bitfield = torrent.bitfield;
  const hasPiece = (i) => { try { return !!(bitfield && bitfield.get(i)); } catch (e) { return false; } };
  let piecesDownloaded = 0;
  for (let i = 0; i < pieceCount; i += 1) if (hasPiece(i)) piecesDownloaded += 1;
  const PIECE_MAP_CELLS = 48;
  const pieceMap = [];
  if (pieceCount > 0) {
    const cells = Math.max(1, Math.min(PIECE_MAP_CELLS, pieceCount));
    for (let j = 0; j < cells; j += 1) {
      const start = Math.floor(j * pieceCount / cells);
      const end = Math.max(start + 1, Math.floor((j + 1) * pieceCount / cells));
      let haveCount = 0;
      let size = 0;
      for (let i = start; i < end && i < pieceCount; i += 1) { size += 1; if (hasPiece(i)) haveCount += 1; }
      pieceMap.push(size ? +(haveCount / size).toFixed(3) : 0);
    }
  }

  res.json({
    name: torrent.name,
    infoHash: torrent.infoHash,
    downloadSpeed,
    uploadSpeed,
    downloadSpeedMbps: bytesPerSecToMbps(downloadSpeed),
    uploadSpeedMbps: bytesPerSecToMbps(uploadSpeed),
    numPeers,
    numSeeds,
    numSeeders: numSeeds,
    numLeechers,
    progress: torrent.progress,
    downloaded: torrent.downloaded,
    uploaded: torrent.uploaded || 0,
    length: torrent.length,
    pieceCount,
    piecesDownloaded,
    pieceMap,
    // Diagnostic: where this process resolved the piece metadata from and how
    // long it took (helps distinguish a cache hit from slow P2P discovery).
    metaSource: torrent._rawstreamMeta?.source || null,
    metaMs: torrent._rawstreamMeta?.ms ?? null
  });
});

// ─── /api/torrent/prefetch ─────────────────────────────────────────────────────
// Warm the pieces around a position the user is dragging/seek-ing to, so the
// real stream request finds data already on disk. Fire-and-forget, low
// priority: it never downloads a torrent that is not already active.
app.get('/api/torrent/prefetch', (req, res) => {
  res.setHeader('Content-Type', 'application/json');

  const hash = String(req.query.infoHash || '').toLowerCase();
  const idx = parseInt(req.query.fileIndex || '0', 10) || 0;
  const time = parseFloat(req.query.time);
  let duration = parseFloat(req.query.duration);

  if (!/^[a-f0-9]{40}$/.test(hash) || !Number.isFinite(time) || time < 0) {
    res.status(400).json({ error: 'Invalid prefetch parameters' });
    return;
  }

  const entry = activeTorrents.get(hash);
  if (!entry || !entry.torrent || !entry.torrent.ready) {
    res.status(202).json({ status: 'not_ready' });
    return;
  }

  const torrent = entry.torrent;
  const file = torrent.files[idx];
  if (!file) {
    res.status(404).json({ error: 'File not found' });
    return;
  }

  if (!Number.isFinite(duration) || duration <= 0) {
    duration = Number(getCachedTorrentMeta(hash)?.duration || 0);
  }
  if (!Number.isFinite(duration) || duration <= 0) {
    res.status(202).json({ status: 'unknown_duration' });
    return;
  }

  entry.lastAccessed = Date.now();
  const ratio = Math.min(0.999, Math.max(0, time / duration));
  const byteOffset = Math.floor(file.length * ratio);
  const pieceLength = torrent.pieceLength || 1;
  const center = Math.floor(((file.offset || 0) + byteOffset) / pieceLength);
  const windowPieces = Math.ceil((8 * 1024 * 1024) / pieceLength);
  const lastPiece = torrent.pieces.length - 1;
  const start = Math.max(0, center - windowPieces);
  const end = Math.min(lastPiece, center + windowPieces);

  try {
    torrent.select(start, end, 8);
  } catch (e) { /* selection races are harmless */ }

  console.log(`[TorrentPrefetch] ${hash} @ ${time.toFixed(1)}s -> pieces ${start}-${end}`);
  res.json({ ok: true, start, end });
});

// ─── /api/torrent/reset ─────────────────────────────────────────────────────────
app.get('/api/torrent/reset', (req, res) => {
  res.setHeader('Content-Type', 'application/json');

  const { infoHash } = req.query;
  if (!infoHash || !/^[a-fA-F0-9]{40}$/.test(infoHash)) {
    res.status(400).json({ error: 'Missing or invalid infoHash' });
    return;
  }

  const entry = activeTorrents.get(infoHash.toLowerCase());
  if (!entry) {
    res.status(404).json({ error: 'Torrent not active or cached' });
    return;
  }

  try {
    entry.torrent.destroy({ destroyStore: true });
    activeTorrents.delete(infoHash.toLowerCase());
    // A full reset should also forget the cached .torrent metadata, otherwise
    // the next load silently reuses it and no longer tests the cold path.
    try { fs.unlinkSync(torrentCacheFile(infoHash)); } catch (e) { /* not cached */ }
    res.json({ success: true });
  } catch (err) {
    console.error('[TorrentReset Error]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── /api/torrent/stream ───────────────────────────────────────────────────────
app.get('/api/torrent/stream', async (req, res) => {

  const { infoHash, fileIndex } = req.query;
  if (!infoHash) {
    res.status(400).send('Missing infoHash parameter');
    return;
  }

  const idx = parseInt(fileIndex || '0', 10);
  console.log('[TorrentStream] Request:', { infoHash, fileIndex: idx });

  try {
    const hash = infoHash.toLowerCase();
    const isFfmpeg = req.headers['x-rawstream-ffmpeg'] === '1';
    const isProbe = req.headers['x-rawstream-probe'] === '1';
    let entry = activeTorrents.get(hash);
    let torrent = entry?.torrent;

    if (!torrent || !torrent.ready) {
      // Torrent not active or not yet ready.
      if (!pendingTorrentAdds.has(hash)) {
        void addTorrent(infoHash).catch(() => {
          // Background add may fail; client will retry on next stream request.
        });
      }

      // FFmpeg/ffprobe cannot handle a 202 JSON response — they need actual
      // video data. Wait for the torrent to become ready (bounded timeout so
      // we don't block forever on a dead swarm). Browser clients get 202 and
      // retry via /api/torrent/status polling.
      if (isFfmpeg || isProbe) {
        const waitStart = Date.now();
        // Probe needs more time to download first pieces for moov detection
        const maxWait = isProbe ? 60000 : 30000;
        while (Date.now() - waitStart < maxWait) {
          await new Promise((r) => setTimeout(r, 500));
          entry = activeTorrents.get(hash);
          torrent = entry?.torrent;
          if (torrent && torrent.ready) break;
        }
        if (!torrent || !torrent.ready) {
          res.status(503).send('Torrent not ready — no peers or metadata timeout');
          return;
        }
      } else {
        // Wait briefly for cold/re-adding torrents so <video> receives actual media bytes
        // instead of an immediate 202 JSON payload that fires MEDIA_ERR_SRC_NOT_SUPPORTED.
        const waitStart = Date.now();
        let clientClosed = false;
        req.on('close', () => { clientClosed = true; });
        while (!clientClosed && Date.now() - waitStart < 15000) {
          await new Promise((r) => setTimeout(r, 250));
          entry = activeTorrents.get(hash);
          torrent = entry?.torrent;
          if (torrent && torrent.ready) break;
        }
        if (clientClosed) return;
        if (!torrent || !torrent.ready) {
          res.status(202).json({ status: 'adding', infoHash: hash });
          return;
        }
      }
    }

    const file = torrent.files[idx];
    if (!file) {
      console.error('[TorrentStream] File not found:', { infoHash, idx, files: torrent.files.map((f, i) => ({ i, name: f.name })) });
      res.status(404).send('File not found in torrent');
      return;
    }
    console.log('[TorrentStream] Serving file:', file.name, 'length:', file.length);
    // NOTE: deliberately do NOT call file.select() here. It selects every piece
    // of the file, so the server starts downloading the whole multi-GB torrent
    // even though the client only asked for a small range. The bounded sliding
    // window below selects only the pieces actually needed.

    entry = activeTorrents.get(hash);
    if (entry) entry.lastAccessed = Date.now();
    let streamCountHeld = false;
    if (!isProbe) {
      torrent._activeStreamCount = (torrent._activeStreamCount || 0) + 1;
      streamCountHeld = true;
      if (typeof torrent.setMaxListeners === 'function') torrent.setMaxListeners(60);
      syncUploadThrottle();
      syncStreamWakeLock();
      focusActiveTorrent(torrent);
      ensureFocusTimer(torrent);
    }
    const releaseStreamCount = () => {
      if (!streamCountHeld) return;
      streamCountHeld = false;
      const curEntry = activeTorrents.get(hash);
      if (curEntry) curEntry.lastAccessed = Date.now();
      torrent._activeStreamCount = Math.max(0, (torrent._activeStreamCount || 1) - 1);
      if (torrent._activeStreamCount === 0 && torrent._focusTimer) {
        clearInterval(torrent._focusTimer);
        torrent._focusTimer = null;
      }
      syncUploadThrottle();
      syncStreamWakeLock();
    };
    res.once('finish', releaseStreamCount);
    res.once('close', releaseStreamCount);

    // We rely on file.createReadStream() below to automatically select and download
    // only the active range of pieces at maximum priority on-demand.

    res.setHeader('Accept-Ranges', 'bytes');
    // Allow client-side Service Worker to cache byte-range responses for seek-back
    res.setHeader('Cache-Control', 'private, max-age=300');
    const mimeTypes = {
      '.mp4': 'video/mp4',
      '.mkv': 'video/x-matroska',
      '.avi': 'video/x-msvideo',
      '.webm': 'video/webm',
      '.mov': 'video/quicktime',
      '.mp3': 'audio/mpeg',
      '.m4a': 'audio/mp4',
      '.aac': 'audio/aac',
      '.ogg': 'audio/ogg',
      '.srt': 'text/plain; charset=utf-8',
      '.vtt': 'text/vtt; charset=utf-8'
    };
    const ext = path.extname(file.name).toLowerCase();
    const contentType = mimeTypes[ext] || 'application/octet-stream';
    res.setHeader('Content-Type', contentType);

    // ── Range handling ────────────────────────────────────────────────────────
    // A browser opens a video with `Range: bytes=0-` and seeks with
    // `Range: bytes=<offset>-`. WebTorrent's FileIterator selects the *entire*
    // requested range for download, so honouring an open-ended range literally
    // makes the server queue the whole (multi-GB) remainder. On a free host
    // that exhausts disk/bandwidth and the worker dies (502) or playback stalls.
    //
    // Browsers are therefore served bounded chunks and re-request the next
    // chunk as they play. FFmpeg/ffprobe (tagged with a custom header) need a
    // continuous stream, so they keep the full range but get a bounded sliding
    // download window instead.
    const clientUa = String(req.headers['user-agent'] || '');
    const isTvClient = /Web0S|WebOS|SmartTV|NetCast|Tizen|Colt\/|Android\sTV|BRAVIA|GoogleTV|JioSphere|JioPages|AFT[A-Z0-9]|SHIELD/i.test(clientUa);
    const isMobileClient = !isTvClient && /iPhone|iPad|iPod|CriOS|FxiOS|Android|Mobile|AppleCoreMedia/i.test(clientUa);
    // Disable Node's 5-minute requestTimeout on long-lived media streams.
    if (typeof req.setTimeout === 'function') req.setTimeout(0);
    if (typeof res.setTimeout === 'function') res.setTimeout(0);
    // Keep initial moov/head probes compact on mobile tunnels while giving sequential playback/seeks 8MB to avoid per-3MB TTFB roundtrips.
    const MAX_BROWSER_CHUNK = 8 * 1024 * 1024;
    const MAX_MOBILE_PROBE_CHUNK = 4 * 1024 * 1024;
    const MAX_INITIAL_BROWSER_CHUNK = isMobileClient ? 4 * 1024 * 1024 : 8 * 1024 * 1024;
    const LOOKAHEAD_BYTES = isMobileClient ? 32 * 1024 * 1024 : 64 * 1024 * 1024;
    // ffprobe is advisory (codecs/duration): it must never out-prioritise the
    // bytes the player is waiting for, or a cold start slows down while the
    // probe downloads its own copy of the first pieces.
    // Probe needs HIGH priority for first pieces (moov atom) to detect duration.
    // If probe runs at low priority, it can't read moov and returns duration=0,
    // which breaks the watchdog's stall detection.
    const priorityHigh = isProbe ? 300 : 255;
    const priorityLow = isProbe ? 20 : 10;
    const lookaheadBytes = isProbe ? 8 * 1024 * 1024 : LOOKAHEAD_BYTES;

    const rangeHeader = req.headers.range;
    let start = 0;
    let requestedEnd = file.length - 1;
    let explicitEnd = false;

    if (rangeHeader) {
      const parts = rangeHeader.replace(/bytes=/, '').split('-');
      const parsedStart = parseInt(parts[0], 10);
      if (Number.isFinite(parsedStart)) start = parsedStart;
      if (parts[1] !== undefined && parts[1] !== '') {
        const parsedEnd = parseInt(parts[1], 10);
        if (Number.isFinite(parsedEnd)) { requestedEnd = parsedEnd; explicitEnd = true; }
      }
    }

    if (start < 0) start = 0;
    if (start >= file.length) {
      res.status(416);
      res.setHeader('Content-Range', `bytes */${file.length}`);
      res.end();
      return;
    }
    requestedEnd = Math.min(requestedEnd, file.length - 1);
    if (requestedEnd < start) requestedEnd = file.length - 1;

    const fileOffset = file.offset || 0;
    const pieceLength = torrent.pieceLength || 1;
    const lastPiece = torrent.pieces.length - 1;
    const fileStartPiece = Math.max(0, Math.floor(fileOffset / pieceLength));
    const fileEndPiece = Math.max(0, Math.min(lastPiece, Math.floor((fileOffset + file.length - 1) / pieceLength)));
    const fileExt = path.extname(file.name).toLowerCase();
    const needsEndPieces = ['.mp4', '.mkv', '.avi', '.mov', '.webm'].includes(fileExt);
    const indexNeededToStart = ['.mp4', '.mov'].includes(fileExt);
    const endPieceMissing = !(torrent.bitfield && torrent.bitfield.get(fileEndPiece));

    // Check MP4 faststart layout before committing Content-Range / Content-Length so
    // non-faststart MP4s finish the opening bytes=0- quickly and seek straight to moov.
    // iOS WebKit (AVFoundation) sends explicit end = file.length - 1 instead of open-ended bytes=0-.
    const isFullOpenRange = !explicitEnd || requestedEnd >= file.length - 1;
    let moovEndPiece = null;
    const isMp4OrMov = ['.mp4', '.mov'].includes(fileExt);
    const isInitialRequest = !rangeHeader || (start === 0 && isFullOpenRange);

    if (isMp4OrMov && isInitialRequest && start === 0) {
      if (torrent._rsMp4Layout) {
        const layout = torrent._rsMp4Layout;
        if (!layout.faststart && layout.moovOffset != null && layout.moovOffset > 64 * 1024) {
          moovEndPiece = Math.max(0, Math.min(fileEndPiece, Math.floor((fileOffset + layout.moovOffset) / pieceLength)));
          console.log(`[TorrentStream] Cached MP4 layout: moov at byte ${layout.moovOffset}, piece ${moovEndPiece}`);
        }
      } else {
        console.log('[TorrentStream] No cached MP4 layout — reading header to check for faststart...');
        const headerBuf = await new Promise((resolve) => {
          readTorrentRange(torrent, fileOffset, 64 * 1024, resolve);
        });
        if (headerBuf) {
          const layout = parseMp4Layout(headerBuf);
          if (layout) {
            torrent._rsMp4Layout = layout;
            if (!layout.faststart && layout.moovOffset != null && layout.moovOffset > 64 * 1024) {
              moovEndPiece = Math.max(0, Math.min(fileEndPiece, Math.floor((fileOffset + layout.moovOffset) / pieceLength)));
              console.log(`[TorrentStream] MP4 layout detected: moov at byte ${layout.moovOffset}, piece ${moovEndPiece} (NOT faststart)`);
            } else if (layout.faststart) {
              console.log('[TorrentStream] MP4 is faststart (moov at front)');
            }
          }
        }
      }
    }

    let servedEnd = requestedEnd;
    if (rangeHeader && !isFfmpeg) {
      const isOpenInitial = start === 0 && isFullOpenRange;
      const layout = torrent._rsMp4Layout;
      const probeCutoff = layout?.faststart && layout?.moovEnd > 0 ? layout.moovEnd : 4 * 1024 * 1024;
      // Smart TV hardware media pipelines (LG NetCast/webOS, Tizen, Android TV)
      // often treat a capped 206 EOF on an open-ended `bytes=X-` request as
      // premature End-of-Stream or seek failure. Stream open-ended TV requests
      // continuously using a sliding WebTorrent window, capping only non-faststart
      // initial `bytes=0-` so they can jump straight to the trailing moov atom.
      const keepUncappedTvStream = isTvClient && !isProbe && isFullOpenRange && (!isOpenInitial || moovEndPiece == null);
      if (!keepUncappedTvStream) {
        let chunkCap = (isMobileClient && start > 0 && start < probeCutoff)
          ? MAX_MOBILE_PROBE_CHUNK
          : (isTvClient && start > 0 ? 24 * 1024 * 1024 : MAX_BROWSER_CHUNK);
        if (isOpenInitial && moovEndPiece != null) {
          chunkCap = 512 * 1024;
        } else if (isOpenInitial) {
          if (layout?.faststart && layout?.moovEnd > 0) {
            // Send full moov atom + short lead-in so large moov headers (e.g. 8.9MB) are not truncated.
            chunkCap = Math.min(12 * 1024 * 1024, Math.max(2 * 1024 * 1024, layout.moovEnd + 256 * 1024));
          } else {
            chunkCap = MAX_INITIAL_BROWSER_CHUNK;
          }
        } else if (isFullOpenRange && layout?.faststart && layout?.moovEnd > start && start < 256 * 1024) {
          // Bound secondary near-0 moov reads (e.g. bytes=534- or 4096-) cleanly to moov remainder.
          chunkCap = Math.min(12 * 1024 * 1024, Math.max(MAX_MOBILE_PROBE_CHUNK, (layout.moovEnd - start) + 128 * 1024));
        }
        const wantsWholeRest = !explicitEnd || (requestedEnd - start + 1) > chunkCap;
        if (wantsWholeRest) {
          servedEnd = Math.min(requestedEnd, start + chunkCap - 1);
        }
      }
    }

    const absStart = fileOffset + start;
    const absServedEnd = fileOffset + servedEnd;
    const startPiece = Math.max(0, Math.min(lastPiece, Math.floor(absStart / pieceLength)));
    const servedEndPiece = Math.max(startPiece, Math.min(lastPiece, Math.floor(absServedEnd / pieceLength)));
    if (!isProbe) {
      torrent._lastRequestedRange = { startPiece, servedEndPiece };
    }

    // Verify requested pieces already on disk before FileIterator asks slow peers.
    const preVerifyEnd = Math.min(servedEndPiece, startPiece + 16);
    const preVerified = await verifyRangePiecesFromDisk(torrent, startPiece, preVerifyEnd, 5);
    if (preVerified > 0) {
      console.log(`[TorrentStream] Pre-verified ${preVerified} cached piece(s) from disk for range [${startPiece}..${preVerifyEnd}]`);
    }
    if (torrent.destroyed) {
      res.setHeader('Retry-After', '3');
      return res.status(503).json({ error: 'Torrent reloaded, please retry', retryAfter: 3 });
    }

    if (rangeHeader) {
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${servedEnd}/${file.length}`);
      res.setHeader('Content-Length', servedEnd - start + 1);
      console.log(`[TorrentStream] Range stream: bytes ${start}-${servedEnd}/${file.length}${isFfmpeg ? ' (ffmpeg)' : ''}${servedEnd !== requestedEnd ? ' [capped]' : ''}`);
    } else {
      res.status(200);
      res.setHeader('Content-Length', file.length - start);
      console.log(`[TorrentStream] Full stream from byte ${start}${isFfmpeg ? ' (ffmpeg)' : ''}`);
    }

    // Create the read stream FIRST and drop FileIterator's whole-file selection
    // when using a bounded window, BEFORE applying our high-priority playback
    // window. Otherwise torrent._deselect() wipes out the pieces we just selected!
    const useBoundedWindow = isFfmpeg || (isTvClient && servedEnd === requestedEnd && (servedEnd - start + 1) > 32 * 1024 * 1024);
    const stream = file.createReadStream({ start, end: servedEnd });

    if (useBoundedWindow) {
      // FileIterator selected the whole [startPiece..servedEndPiece] range at
      // priority 1. For FFmpeg that range is the entire remainder of the file,
      // so drop it and rely on the bounded window below plus the iterator's
      // on-demand critical reads.
      try {
        if (typeof torrent._deselect === 'function') {
          torrent._deselect(startPiece, servedEndPiece, true);
        }
      } catch (err) { /* private API; harmless if unavailable */ }
    }

    // If MP4 has moov at end, serve directly instead of redirecting to transcode.
    // Modern browsers can fetch the moov atom from the end via range requests.
    if (moovEndPiece != null && start === 0) {
      console.log('[TorrentStream] Non-faststart MP4 detected — prioritizing moov window for fast start');
      try {
        const moovWindowStart = Math.max(0, moovEndPiece - 2);
        const moovWindowEnd = Math.min(fileEndPiece, Math.max(moovEndPiece + 2, Math.floor((fileOffset + (torrent._rsMp4Layout?.moovOffset || 0) + 16 * 1024 * 1024) / pieceLength)));
        torrent.select(moovWindowStart, moovWindowEnd, priorityHigh);
        console.log(`[TorrentStream] Prioritized moov window pieces ${moovWindowStart}-${moovWindowEnd} for non-faststart MP4`);
      } catch (err) {
        console.error('[TorrentStream] Failed to select moov window:', err.message);
      }
    }

    // ── Prioritize first pieces for immediate playback start ──────────────────────
    if (start === 0 && !isFfmpeg && !isProbe) {
      const firstPiecesToPrioritize = Math.min(5, servedEndPiece - startPiece + 1);
      for (let i = 0; i < firstPiecesToPrioritize; i++) {
        const pieceIdx = startPiece + i;
        if (pieceIdx <= servedEndPiece) {
          try {
            torrent.select(pieceIdx, pieceIdx, priorityHigh);
          } catch (err) {
            // Ignore selection errors
          }
        }
      }
      console.log(`[TorrentStream] Prioritized first ${firstPiecesToPrioritize} pieces (${startPiece}-${startPiece + firstPiecesToPrioritize - 1}) for immediate playback`);
    }

    // Bounded sliding window of pieces kept ahead of the read cursor.
    let windowStart = startPiece;
    let windowEnd = Math.min(
      servedEndPiece,
      Math.max(startPiece, Math.floor((absStart + lookaheadBytes) / pieceLength))
    );
    const reqRangeId = `${Date.now()}_${Math.random()}`;
    if (!torrent._activeRangeMap) torrent._activeRangeMap = new Map();
    if (!isProbe) {
      torrent._activeRangeMap.set(reqRangeId, { from: startPiece, to: windowEnd });
    }
    const selectedRanges = [];
    try {
      const activeFroms = [...torrent._activeRangeMap.values()].map((r) => r.from);
      const minActiveFrom = activeFroms.length > 0 ? Math.min(...activeFroms) : startPiece;
      const isLeadingRange = isProbe || startPiece <= minActiveFrom + 1;
      const immediatePriority = isLeadingRange ? priorityHigh : priorityLow;
      const immediateEnd = Math.min(servedEndPiece, Math.floor((absStart + 8 * 1024 * 1024) / pieceLength));
      torrent.select(startPiece, immediateEnd, immediatePriority);
      selectedRanges.push([startPiece, immediateEnd]);
      if (!isProbe && isLeadingRange && typeof torrent.critical === 'function') {
        let firstMissing = startPiece;
        if (torrent.bitfield) {
          for (let p = startPiece; p <= servedEndPiece; p++) {
            if (!torrent.bitfield.get(p)) {
              firstMissing = p;
              break;
            }
          }
        }
        torrent.critical(firstMissing, Math.min(servedEndPiece, firstMissing + 2));
      }
      if (windowEnd > immediateEnd) {
        torrent.select(immediateEnd + 1, windowEnd, priorityLow);
        selectedRanges.push([immediateEnd + 1, windowEnd]);
      }
    } catch (err) {
      console.error('[TorrentStream] Failed to select lookahead range:', err.message);
    }

    try {
      // The container header is only useful on (near-)initial requests; a
      // mid-file seek does not need it and it would compete with the seek.
      if (start < 8 * 1024 * 1024) {
        torrent.select(fileStartPiece, Math.min(lastPiece, fileStartPiece + 8), priorityHigh);
      }
      if (!isProbe && needsEndPieces && endPieceMissing && start === 0) {
        if (indexNeededToStart) {
          scheduleMp4LayoutCheck(torrent, fileOffset, file.length, fileEndPiece, priorityHigh);
        } else {
          const tailStart = Math.max(0, fileEndPiece - 4);
          setTimeout(() => {
            try {
              if (torrent.destroyed) return;
              if (torrent.bitfield && torrent.bitfield.get(fileEndPiece)) return;
              torrent.select(tailStart, fileEndPiece, 100);
            } catch (e) { /* torrent may be gone */ }
          }, 1200);
        }
      }
    } catch (err) {
      console.error('[TorrentStream] Failed to select index pieces:', err.message);
    }

    let bytesRead = 0;
    let headersFlushed = false;
    let timedOut = false;
    let firstByteTimer = null;
    const clearFirstByteTimer = () => {
      if (firstByteTimer) {
        clearTimeout(firstByteTimer);
        firstByteTimer = null;
      }
    };
    const flushStreamHeaders = () => {
      if (headersFlushed || timedOut || res.headersSent) return;
      headersFlushed = true;
      try { res.flushHeaders(); } catch (e) { /* headers already sent */ }
    };

    if (!isFfmpeg && !isProbe) {
      // Fail fast before Cloudflare's hard 100s origin timeout (HTTP 524).
      // Hold off flushing 206 headers until the first byte actually arrives:
      // an empty 206 video/mp4 body makes Chrome throw fatal code=4 Format error,
      // whereas 503 + Retry-After lets the player retry cleanly.
      firstByteTimer = setTimeout(() => {
        if (bytesRead === 0 && !headersFlushed && !res.writableEnded) {
          timedOut = true;
          console.log(`[TorrentStream] No data after 25s for range ${start}-${servedEnd} — returning 503 to prevent 524/empty 206.`);
          try { stream.destroy(); } catch (e) {}
          if (!res.headersSent) {
            res.status(503);
            res.setHeader('Retry-After', '3');
            res.removeHeader('Content-Range');
            res.removeHeader('Content-Length');
            res.json({ error: 'Piece timeout waiting for peers', retryable: true });
          } else {
            try { res.destroy(); } catch (e) {}
          }
        }
      }, 25000);
    }

    let lastTouchAt = Date.now();
    stream.on('data', (chunk) => {
      if (timedOut) return;
      if (bytesRead === 0) {
        clearFirstByteTimer();
        flushStreamHeaders();
      }
      bytesRead += chunk.length;
      const nowTouch = Date.now();
      if (nowTouch - lastTouchAt >= 30000) {
        lastTouchAt = nowTouch;
        const curEntry = activeTorrents.get(hash);
        if (curEntry) curEntry.lastAccessed = nowTouch;
      }
      const absPos = absStart + bytesRead;
      const curPiece = Math.floor(absPos / pieceLength);
      const nextEnd = Math.min(servedEndPiece, Math.floor((absPos + lookaheadBytes) / pieceLength));
      try {
        if (nextEnd > windowEnd) {
          torrent.select(windowEnd + 1, nextEnd, priorityLow);
          windowEnd = nextEnd;
        }
        // Slide the window for browsers too, not just FFmpeg. Without this,
        // every seek leaves its pieces selected at high priority, so after a
        // few seeks the torrent is downloading stale ranges instead of the
        // one the player is waiting on.
        const nextStart = Math.max(startPiece, curPiece - 1);
        if (nextStart > windowStart) {
          torrent.deselect(windowStart, nextStart - 1);
          windowStart = nextStart;
        }
        if (!isProbe && torrent._activeRangeMap) {
          torrent._activeRangeMap.set(reqRangeId, { from: windowStart, to: windowEnd });
        }
      } catch (err) { /* ignore selection races */ }
    });

    stream.on('end', clearFirstByteTimer);
    stream.on('error', (err) => {
      clearFirstByteTimer();
      if (err.message && err.message.includes('prematurely')) return;
      console.error('[TorrentStream Range Error]', err.message);
      if (!res.writableEnded) res.destroy(err);
    });

    // For FFmpeg/ffprobe, flush headers immediately; for browsers, headers are
    // flushed on the first `data` chunk above so we never send an empty 206 MP4.
    if (isFfmpeg || isProbe) {
      flushStreamHeaders();
    }

    stream.pipe(res);

    req.on('close', () => {
      clearFirstByteTimer();
      stream.destroy();
      if (torrent._activeRangeMap) torrent._activeRangeMap.delete(reqRangeId);
      // Only drop selection ranges when no other active HTTP stream on this torrent
      // still needs them — preventing short probes/checks from cancelling opening moov pieces.
      const otherRanges = torrent._activeRangeMap ? [...torrent._activeRangeMap.values()] : [];
      const isCoveredByOther = (piece) => otherRanges.some((r) => piece >= r.from && piece <= r.to);
      try {
        if (otherRanges.length === 0) {
          for (const [from, to] of selectedRanges) {
            if (to >= from) torrent.deselect(from, to);
          }
          if (windowEnd >= windowStart) torrent.deselect(windowStart, windowEnd);
        } else {
          // Deselect only sub-ranges outside remaining concurrent requests
          for (const [from, to] of selectedRanges) {
            let runStart = null;
            for (let p = from; p <= to; p++) {
              if (!isCoveredByOther(p)) {
                if (runStart === null) runStart = p;
              } else if (runStart !== null) {
                torrent.deselect(runStart, p - 1);
                runStart = null;
              }
            }
            if (runStart !== null) torrent.deselect(runStart, to);
          }
        }

        const prevAhead = torrent._readaheadSelection;
        if (prevAhead && prevAhead.end >= prevAhead.start && otherRanges.length === 0) {
          torrent.deselect(prevAhead.start, prevAhead.end);
          torrent._readaheadSelection = null;
        }
        if (!isProbe && !isFfmpeg && !torrent.destroyed) {
          const cursorPos = absStart + bytesRead;
          const aheadStart = Math.max(fileStartPiece, Math.min(fileEndPiece, Math.floor(cursorPos / pieceLength)));
          const aheadEnd = Math.min(fileEndPiece, Math.floor((cursorPos + LOOKAHEAD_BYTES) / pieceLength));
          if (aheadEnd >= aheadStart) {
            torrent.select(aheadStart, aheadEnd, priorityLow);
            torrent._readaheadSelection = { start: aheadStart, end: aheadEnd };
          }
          // If the opening header pieces still haven't finished when a 25s timeout closes,
          // keep high + critical priority on them so the retry succeeds instead of stalling at <100%.
          if (start < 8 * 1024 * 1024 && torrent.bitfield && !torrent.bitfield.get(fileStartPiece)) {
            const headEnd = Math.min(fileEndPiece, fileStartPiece + 4);
            torrent.select(fileStartPiece, headEnd, priorityHigh);
            if (typeof torrent.critical === 'function') {
              torrent.critical(fileStartPiece, Math.min(headEnd, fileStartPiece + 2));
            }
          }
        }
      } catch (e) { /* torrent may be destroyed */ }
    });


  } catch (err) {
    console.error('[TorrentStream Error]', err.message);
    if (!res.headersSent) {
      res.status(500).send(err.message);
    }
  }
});

// ─── User Database & History Manager ──────────────────────────────────────────
// Local JSON files are the fast path. When DATABASE_URL points at Supabase
// Postgres, the same documents are mirrored to a durable table and restored on
// boot, so backend restarts no longer wipe accounts or sessions.
const DATA_DIR = fs.existsSync('/data') ? '/data/rawstream' : path.join(process.cwd(), 'data');
const STORE_DOCUMENTS = ['users.json', 'sessions.json', 'history.json', 'torrent-meta.json'];

// Sessions persist for 30 days after login (regardless of activity). Admin
// tokens are more valuable, so they get a shorter 7-day absolute lifetime.
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ADMIN_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Supabase (or any Postgres) connection. Never expose this value to the browser.
const DATABASE_URL = (process.env.DATABASE_URL || process.env.SUPABASE_DB_URL || '').trim();
const DB = {
  configured: Boolean(DATABASE_URL),
  connected: false,
  lastError: null
};
let dbPool = null;

if (DATABASE_URL) {
  let isLocalDatabase = false;
  try {
    const host = new URL(DATABASE_URL).hostname;
    isLocalDatabase = ['localhost', '127.0.0.1', '::1'].includes(host);
  } catch (e) {
    console.warn('[Storage] DATABASE_URL is not a valid URL:', e.message);
  }
  dbPool = new Pool({
    connectionString: DATABASE_URL,
    max: 3,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    application_name: 'rawstream',
    ssl: isLocalDatabase ? undefined : { rejectUnauthorized: false }
  });
  dbPool.on('error', (err) => {
    DB.connected = false;
    DB.lastError = err.message;
    console.error('[Storage] Postgres pool error:', err.message);
  });
}

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

for (const filename of STORE_DOCUMENTS) {
  const localPath = path.join(DATA_DIR, filename);
  if (!fs.existsSync(localPath)) {
    fs.writeFileSync(localPath, '{}');
  }
}

function readJsonFile(filename, fallback = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(DATA_DIR, filename), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (e) {
    return fallback;
  }
}

function writeJsonFile(filename, value) {
  fs.writeFileSync(path.join(DATA_DIR, filename), JSON.stringify(value, null, 2));
}

async function ensureDatabaseSchema() {
  // Keep these documents out of Supabase's public schema so the anon Data API
  // key can never read password hashes or session tokens.
  await dbPool.query('CREATE SCHEMA IF NOT EXISTS rawstream_private');
  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS rawstream_private.documents (
      key TEXT PRIMARY KEY,
      content JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await dbPool.query('REVOKE ALL ON SCHEMA rawstream_private FROM PUBLIC');
  await dbPool.query('REVOKE ALL ON TABLE rawstream_private.documents FROM PUBLIC');
}

async function upsertDocument(key, content) {
  await dbPool.query(
    `INSERT INTO rawstream_private.documents (key, content, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE
       SET content = EXCLUDED.content, updated_at = now()`,
    [key, typeof content === 'string' ? content : JSON.stringify(content)]
  );
}

async function initDatabase() {
  if (!dbPool) {
    console.log('[Storage] DATABASE_URL not set — accounts are local to this container only.');
    return;
  }

  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await ensureDatabaseSchema();
      const { rows } = await dbPool.query('SELECT key, content FROM rawstream_private.documents');
      const remote = new Map(rows.map(row => [row.key, row.content]));
      let restored = 0;
      let migrated = 0;

      for (const filename of STORE_DOCUMENTS) {
        const localPath = path.join(DATA_DIR, filename);
        if (remote.has(filename)) {
          const content = remote.get(filename);
          if (content && typeof content === 'object') {
            fs.writeFileSync(localPath, JSON.stringify(content, null, 2));
            restored++;
          }
        } else {
          // First deploy with a database: seed it from whatever local data exists.
          await upsertDocument(filename, readJsonFile(filename, {}));
          migrated++;
        }
      }

      DB.connected = true;
      DB.lastError = null;
      console.log(`[Storage] Supabase connected — restored ${restored} document(s), migrated ${migrated}.`);
      return;
    } catch (err) {
      lastError = err;
      console.warn(`[Storage] Supabase connection attempt ${attempt}/3 failed: ${err.message}`);
      if (attempt < 3) {
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
    }
  }

  DB.connected = false;
  DB.lastError = lastError?.message || 'Unknown database error';
  console.error('[Storage] Supabase unavailable — falling back to local files. Accounts will not survive a restart until the database reconnects.');
}

await initDatabase();

// Serialize writes per document so an older save can never overwrite a newer one.
const dbWriteChains = new Map();
function queueDocumentWrite(filename, content) {
  if (!dbPool) return Promise.resolve(false);
  const previous = dbWriteChains.get(filename) || Promise.resolve();
  const next = previous.then(async () => {
    try {
      await upsertDocument(filename, content);
      DB.connected = true;
      DB.lastError = null;
      return true;
    } catch (err) {
      DB.connected = false;
      DB.lastError = err.message;
      console.error(`[Storage] Failed to persist ${filename} to Postgres:`, err.message);
      return false;
    }
  });
  dbWriteChains.set(filename, next);
  return next;
}

function saveUsers(users) {
  writeJsonFile('users.json', users);
  return queueDocumentWrite('users.json', users);
}

let _historyWriteTimer = null;
function saveHistories(histories, { immediate = false } = {}) {
  writeJsonFile('history.json', histories);
  if (!dbPool) return Promise.resolve(false);
  if (_historyWriteTimer) {
    clearTimeout(_historyWriteTimer);
    _historyWriteTimer = null;
  }
  if (immediate) {
    return queueDocumentWrite('history.json', histories);
  }
  // History progress updates are frequent; collapse them into one remote write.
  _historyWriteTimer = setTimeout(() => {
    _historyWriteTimer = null;
    void queueDocumentWrite('history.json', histories);
  }, 600);
  return Promise.resolve(false);
}

function loadPersistedSessions() {
  return readJsonFile('sessions.json', {});
}

function saveSessions() {
  try {
    const obj = {};
    for (const [token, session] of activeSessions.entries()) {
      obj[token] = session;
    }
    writeJsonFile('sessions.json', obj);
    return queueDocumentWrite('sessions.json', obj);
  } catch (e) {
    console.error('[Sessions] Failed to persist sessions:', e.message);
    return Promise.resolve(false);
  }
}

function evictExpiredSessions() {
  const now = Date.now();
  let evicted = 0;
  for (const [token, session] of activeSessions.entries()) {
    const ttl = session.isAdmin ? ADMIN_SESSION_TTL_MS : SESSION_TTL_MS;
    if (now - session.loginTime > ttl) {
      activeSessions.delete(token);
      evicted++;
    }
  }
  if (evicted > 0) {
    console.log(`[Sessions] Evicted ${evicted} expired session(s).`);
    void saveSessions();
  }
}

// Each successful login mints a new token but the old one stays valid for 30
// days. Without a cap, a single account can accumulate hundreds of live tokens
// (and every one is a credential if localStorage is ever read). Keep the newest
// N per username; older devices get logged out.
const MAX_SESSIONS_PER_USER = 10;
function pruneSessionsForUser(username, keep = MAX_SESSIONS_PER_USER) {
  const matching = [];
  for (const [token, session] of activeSessions.entries()) {
    if (session.username === username) matching.push([token, session]);
  }
  if (matching.length <= keep) return 0;
  matching.sort((a, b) => (b[1].loginTime || 0) - (a[1].loginTime || 0));
  let removed = 0;
  for (const [token] of matching.slice(keep)) {
    activeSessions.delete(token);
    removed++;
  }
  if (removed > 0) {
    console.log(`[Sessions] Pruned ${removed} stale session(s) for "${username}" (kept newest ${keep}).`);
  }
  return removed;
}

// Boot: restore sessions from disk, evicting any that are already expired
const activeSessions = new Map(); // key: sessionToken, value: { username, isAdmin, loginTime }
{
  const persisted = loadPersistedSessions();
  const now = Date.now();
  let loaded = 0;
  for (const [token, session] of Object.entries(persisted)) {
    const ttl = session.isAdmin ? ADMIN_SESSION_TTL_MS : SESSION_TTL_MS;
    if (now - session.loginTime <= ttl) {
      activeSessions.set(token, session);
      loaded++;
    }
  }
  if (loaded > 0) {
    console.log(`[Sessions] Restored ${loaded} active session(s) from ${DB.connected ? 'Supabase' : 'disk'}.`);
  }
}

// Evict expired sessions once a day
setInterval(evictExpiredSessions, 24 * 60 * 60 * 1000);

if (process.env.NODE_ENV === 'test') {
  activeSessions.set('devtoken', {
    username: 'tester',
    isAdmin: true,
    loginTime: Date.now()
  });
}

const SCRYPT_KEYLEN = 64;

// New passwords use scrypt (memory-hard) instead of a single SHA-256. Existing
// SHA-256 accounts still verify and are transparently upgraded on next login.
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const passwordHash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
  return { salt, passwordHash, passwordAlgo: 'scrypt' };
}

function constantTimeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function upgradeUserPassword(user, password) {
  const { salt, passwordHash, passwordAlgo } = hashPassword(password);
  user.salt = salt;
  user.passwordHash = passwordHash;
  user.passwordAlgo = passwordAlgo;
  delete user.password;
  const users = getUsers();
  users[user.username] = user;
  void saveUsers(users);
}

const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function generateRecoveryKey() {
  const bytes = crypto.randomBytes(12);
  let raw = '';
  for (let i = 0; i < 12; i += 1) {
    raw += RECOVERY_ALPHABET[bytes[i] % RECOVERY_ALPHABET.length];
  }
  return `RAW-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

function normalizeRecoveryKey(key) {
  return typeof key === 'string' ? key.toUpperCase().replace(/[^A-Z0-9]/g, '') : '';
}

function hashRecoveryKey(key) {
  const normalized = normalizeRecoveryKey(key);
  const { salt, passwordHash, passwordAlgo } = hashPassword(normalized);
  return { recoverySalt: salt, recoveryHash: passwordHash, recoveryAlgo: passwordAlgo };
}

function verifyRecoveryKey(user, key) {
  const normalized = normalizeRecoveryKey(key);
  if (!normalized || normalized.length < 8 || normalized.length > 64) return false;
  if (user?.recoveryAlgo === 'scrypt' && user.recoverySalt && user.recoveryHash) {
    const computed = crypto.scryptSync(normalized, user.recoverySalt, SCRYPT_KEYLEN).toString('hex');
    return constantTimeEqualHex(computed, user.recoveryHash);
  }
  return false;
}

function verifyPassword(user, password) {
  if (typeof password !== 'string' || password.length === 0 || password.length > 4096) return false;

  if (user.passwordAlgo === 'scrypt' && user.salt && user.passwordHash) {
    const computed = crypto.scryptSync(password, user.salt, SCRYPT_KEYLEN).toString('hex');
    return constantTimeEqualHex(computed, user.passwordHash);
  }
  if (user.salt && user.passwordHash) {
    const computed = crypto.createHash('sha256').update(password + user.salt).digest('hex');
    if (constantTimeEqualHex(computed, user.passwordHash)) {
      upgradeUserPassword(user, password);
      return true;
    }
    return false;
  }
  if (user.password) {
    // Legacy unsalted SHA-256 -> scrypt.
    const computedOld = crypto.createHash('sha256').update(password).digest('hex');
    if (constantTimeEqualHex(user.password, computedOld)) {
      upgradeUserPassword(user, password);
      return true;
    }
  }
  return false;
}

function getUsers() {
  return readJsonFile('users.json', {});
}

function getHistories() {
  return readJsonFile('history.json', {});
}

async function syncAdminUser() {
  const adminUsername = (process.env.ADMIN_USERNAME || 'admin').trim();
  let adminPassword = (process.env.ADMIN_PASSWORD || '').trim();
  const isProdLike = process.env.NODE_ENV === 'production' || !!process.env.RAILWAY_ENVIRONMENT;
  if (!adminPassword || adminPassword === 'admin') {
    if (isProdLike) {
      // Never run a public deployment with a guessable admin password. The admin
      // account is locked with a random password until ADMIN_PASSWORD is set.
      console.error('[AdminSync] ADMIN_PASSWORD is missing or insecure in production — admin login is DISABLED until you set a strong ADMIN_PASSWORD.');
      adminPassword = crypto.randomBytes(24).toString('hex');
    } else {
      console.warn('[AdminSync] Using default admin/admin (development only).');
      adminPassword = 'admin';
    }
  } else if (isProdLike && adminPassword.length < 12) {
    // Do not lock the operator out, but make the risk impossible to miss.
    console.warn(`[AdminSync] ADMIN_PASSWORD is only ${adminPassword.length} characters. Use at least 12 mixed characters; the login endpoint throttles guesses but a weak password is still guessable offline.`);
  }

  const users = getUsers();
  const previousAdmin = users[adminUsername];
  const passwordChanged = !!previousAdmin && !verifyPassword(previousAdmin, adminPassword);
  const { salt, passwordHash, passwordAlgo } = hashPassword(adminPassword);

  users[adminUsername] = {
    username: adminUsername,
    salt: salt,
    passwordHash: passwordHash,
    passwordAlgo,
    isAdmin: true,
    createdAt: previousAdmin?.createdAt || Date.now()
  };
  await saveUsers(users);

  // Rotating ADMIN_PASSWORD must also revoke tokens minted under the old one,
  // otherwise a leaked bearer token survives the exact incident response that
  // should kill it.
  if (passwordChanged) {
    let revoked = 0;
    for (const [token, session] of activeSessions.entries()) {
      if (session.username === adminUsername) {
        activeSessions.delete(token);
        revoked++;
      }
    }
    if (revoked > 0) await saveSessions();
    console.log(`[AdminSync] Admin password changed; revoked ${revoked} existing admin session(s).`);
  }

  console.log(`[AdminSync] Admin user "${adminUsername}" synchronized successfully.`);
}

// Perform initial sync of admin user
await syncAdminUser();

function authenticateToken(req) {
  const customHeader = req.headers['x-auth-token'];
  const authHeader = req.headers['authorization'];
  const token = customHeader || (authHeader && authHeader.split(' ')[1]);
  if (!token) return null;
  const session = activeSessions.get(token);
  if (session) {
    return session.username;
  }
  return null;
}

function authenticateAdmin(req) {
  const customHeader = req.headers['x-auth-token'];
  const authHeader = req.headers['authorization'];
  const token = customHeader || (authHeader && authHeader.split(' ')[1]);
  if (!token) return null;
  const session = activeSessions.get(token);
  if (session && session.isAdmin) {
    if (Date.now() - (session.loginTime || 0) > ADMIN_SESSION_TTL_MS) {
      activeSessions.delete(token);
      void saveSessions();
      return null;
    }
    return session;
  }
  return null;
}

function getRequestToken(req) {
  const customHeader = req.headers['x-auth-token'];
  const authHeader = req.headers['authorization'];
  return customHeader || (authHeader && authHeader.split(' ')[1]) || null;
}

// ─── Auth brute-force throttling ─────────────────────────────────────────────
// In-memory counters keyed by client IP and by username. A reverse proxy may
// terminate TLS in front of the app, so req.ip resolves the real client through the trusted
// proxy hop. Five failures in fifteen minutes locks both buckets for the rest
// of the window. This is not a WAF, but it makes guessing ADMIN_PASSWORD over
// HTTP impractical.
const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_IP_MAX_FAILURES = 5;
const AUTH_USER_MAX_FAILURES = 20; // higher so an attacker cannot trivially lock the admin account
const authFailures = new Map(); // key -> { count, first, blockedUntil }

function clientIp(req) {
  // Express resolves this through the trusted proxy hop configured above.
  if (req.ip) return req.ip;
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',').pop().trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function authThrottleKeys(req, username) {
  const ip = clientIp(req);
  const user = String(username || '').trim().toLowerCase().slice(0, 64);
  return [`ip:${ip}`, `user:${user}`];
}

function authThrottleRemainingMs(keys) {
  const now = Date.now();
  let remaining = 0;
  for (const key of keys) {
    const entry = authFailures.get(key);
    if (entry && entry.blockedUntil > now) {
      remaining = Math.max(remaining, entry.blockedUntil - now);
    }
  }
  return remaining;
}

function recordAuthFailure(keys) {
  const now = Date.now();
  for (const key of keys) {
    const entry = authFailures.get(key) || { count: 0, first: now, blockedUntil: 0 };
    if (now - entry.first > AUTH_WINDOW_MS) {
      entry.count = 0;
      entry.first = now;
      entry.blockedUntil = 0;
    }
    entry.count += 1;
    const limit = key.startsWith('ip:') ? AUTH_IP_MAX_FAILURES : AUTH_USER_MAX_FAILURES;
    if (entry.count >= limit) {
      entry.blockedUntil = now + AUTH_WINDOW_MS;
    }
    authFailures.set(key, entry);
  }
}

function clearAuthFailures(keys) {
  for (const key of keys) authFailures.delete(key);
}

// Keep the throttle map bounded; unref so it never holds the process open.
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of authFailures.entries()) {
    const expiredBlock = !entry.blockedUntil || entry.blockedUntil < now;
    if (expiredBlock && now - entry.first > AUTH_WINDOW_MS * 2) {
      authFailures.delete(key);
    }
  }
}, 30 * 60 * 1000).unref?.();

// A successful login must take roughly as long whether or not the username
// exists, otherwise response timing leaks valid admin usernames.
const DUMMY_USER = hashPassword(crypto.randomBytes(32).toString('hex'));

// Account creation is cheap for us and expensive to abuse; cap it per IP.
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const REGISTER_MAX_PER_IP = 10;
const registerAttempts = new Map(); // ip -> { count, first }

function registerThrottleRemainingMs(req) {
  const ip = clientIp(req);
  const entry = registerAttempts.get(ip);
  if (!entry) return 0;
  if (Date.now() - entry.first > REGISTER_WINDOW_MS) {
    registerAttempts.delete(ip);
    return 0;
  }
  return entry.count >= REGISTER_MAX_PER_IP
    ? REGISTER_WINDOW_MS - (Date.now() - entry.first)
    : 0;
}

function recordRegisterAttempt(req) {
  const ip = clientIp(req);
  const now = Date.now();
  const entry = registerAttempts.get(ip);
  if (!entry || now - entry.first > REGISTER_WINDOW_MS) {
    registerAttempts.set(ip, { count: 1, first: now });
  } else {
    entry.count += 1;
  }
}

// ─── Auth Endpoints ───────────────────────────────────────────────────────────
app.post('/api/auth/register', async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  try {
    const throttleMs = registerThrottleRemainingMs(req);
    if (throttleMs > 0) {
      res.setHeader('Retry-After', String(Math.ceil(throttleMs / 1000)));
      res.status(429).json({ error: 'Too many accounts created from this address. Try again later.' });
      return;
    }

    const raw = await readRawBody(req);
    const { username, password } = JSON.parse(raw.toString() || '{}');

    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      res.status(400).json({ error: 'Username and password are required' });
      return;
    }

    const cleanUsername = username.trim();
    if (cleanUsername.length < 3 || cleanUsername.length > 20 || !/^[a-zA-Z0-9_]+$/.test(cleanUsername)) {
      res.status(400).json({ error: 'Username must be alphanumeric (plus underscores) and between 3-20 characters' });
      return;
    }

    const adminUsername = (process.env.ADMIN_USERNAME || 'admin').trim();
    if (cleanUsername.toLowerCase() === adminUsername.toLowerCase()) {
      res.status(400).json({ error: 'Username is reserved' });
      return;
    }

    const users = getUsers();
    if (users[cleanUsername]) {
      res.status(400).json({ error: 'Username already exists' });
      return;
    }

    if (typeof password !== 'string' || password.length < 6 || password.length > 4096) {
      res.status(400).json({ error: 'Password must be between 6 and 4096 characters' });
      return;
    }

    const { salt, passwordHash, passwordAlgo } = hashPassword(password);
    const recoveryKey = generateRecoveryKey();
    const { recoverySalt, recoveryHash, recoveryAlgo } = hashRecoveryKey(recoveryKey);

    users[cleanUsername] = {
      username: cleanUsername,
      salt,
      passwordHash,
      passwordAlgo,
      recoverySalt,
      recoveryHash,
      recoveryAlgo,
      createdAt: Date.now(),
      isAdmin: false
    };
    await saveUsers(users);

    recordRegisterAttempt(req);

    const token = crypto.randomBytes(32).toString('hex');
    activeSessions.set(token, {
      username: cleanUsername,
      isAdmin: false,
      loginTime: Date.now()
    });
    pruneSessionsForUser(cleanUsername, MAX_SESSIONS_PER_USER);
    await saveSessions();

    res.json({ success: true, token, username: cleanUsername, isAdmin: false, recoveryKey });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  try {
    const raw = await readRawBody(req);
    const { username, password } = JSON.parse(raw.toString() || '{}');

    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      res.status(400).json({ error: 'Username and password are required' });
      return;
    }

    const cleanUsername = username.trim();
    if (cleanUsername.length === 0 || cleanUsername.length > 64) {
      res.status(400).json({ error: 'Invalid username or password' });
      return;
    }

    const throttleKeys = authThrottleKeys(req, cleanUsername);
    const throttleMs = authThrottleRemainingMs(throttleKeys);
    if (throttleMs > 0) {
      res.setHeader('Retry-After', String(Math.ceil(throttleMs / 1000)));
      res.status(429).json({ error: 'Too many failed sign-in attempts. Try again in a few minutes.' });
      return;
    }

    const users = getUsers();
    const user = users[cleanUsername];

    // Always run the scrypt comparison, even for unknown users, so response
    // timing does not reveal whether a username (e.g. "admin") exists.
    const passwordOk = user ? verifyPassword(user, password) : verifyPassword(DUMMY_USER, password);

    if (!user || !passwordOk) {
      recordAuthFailure(throttleKeys);
      res.status(401).json({ error: 'Invalid username or password' });
      return;
    }

    clearAuthFailures(throttleKeys);

    const token = crypto.randomBytes(32).toString('hex');
    activeSessions.set(token, {
      username: user.username,
      isAdmin: !!user.isAdmin,
      loginTime: Date.now()
    });
    pruneSessionsForUser(user.username, MAX_SESSIONS_PER_USER);
    await saveSessions();

    res.json({
      success: true,
      token,
      username: user.username,
      isAdmin: !!user.isAdmin,
      hasRecoveryKey: !!user.isAdmin || !!user.recoveryHash
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const authHeader = req.headers['authorization'];
  const token = req.headers['x-auth-token'] || (authHeader && authHeader.split(' ')[1]);
  if (token) {
    activeSessions.delete(token);
    await saveSessions();
  }
  res.json({ success: true });
});

app.get('/api/auth/me', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const session = activeSessions.get(token);
  if (!session) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const users = getUsers();
  const hasRecoveryKey = !!session.isAdmin || !!users?.[session.username]?.recoveryHash;
  res.json({ username: session.username, isAdmin: !!session.isAdmin, hasRecoveryKey });
});

app.post('/api/auth/recovery-key', async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  const session = token ? activeSessions.get(token) : null;
  if (!session) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  if (session.isAdmin) {
    res.status(400).json({ error: 'Admin password is managed by server environment' });
    return;
  }
  const users = getUsers();
  const user = users[session.username];
  if (!user) {
    res.status(404).json({ error: 'User not found' });
    return;
  }
  const recoveryKey = generateRecoveryKey();
  Object.assign(user, hashRecoveryKey(recoveryKey));
  users[user.username] = user;
  await saveUsers(users);
  res.json({ success: true, recoveryKey });
});

app.post('/api/auth/reset-password', async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  try {
    const raw = await readRawBody(req);
    const { username, recoveryKey, newPassword } = JSON.parse(raw.toString() || '{}');
    if (typeof username !== 'string' || typeof recoveryKey !== 'string' || typeof newPassword !== 'string') {
      res.status(400).json({ error: 'Username, recovery key, and new password are required' });
      return;
    }
    const cleanUsername = username.trim();
    if (!cleanUsername || cleanUsername.length > 64) {
      res.status(400).json({ error: 'Invalid username or recovery key' });
      return;
    }
    const throttleKeys = authThrottleKeys(req, cleanUsername);
    const throttleMs = authThrottleRemainingMs(throttleKeys);
    if (throttleMs > 0) {
      res.setHeader('Retry-After', String(Math.ceil(throttleMs / 1000)));
      res.status(429).json({ error: 'Too many failed attempts. Please try again later.' });
      return;
    }
    if (newPassword.length < 6 || newPassword.length > 4096) {
      res.status(400).json({ error: 'Password must be between 6 and 4096 characters' });
      return;
    }
    const adminUsername = (process.env.ADMIN_USERNAME || 'admin').trim();
    if (cleanUsername.toLowerCase() === adminUsername.toLowerCase()) {
      res.status(403).json({ error: 'Invalid username or recovery key' });
      return;
    }

    const users = getUsers();
    const user = users[cleanUsername];
    if (!user || user.isAdmin || !verifyRecoveryKey(user, recoveryKey)) {
      recordAuthFailure(throttleKeys);
      res.status(401).json({ error: 'Invalid username or recovery key' });
      return;
    }
    clearAuthFailures(throttleKeys);
    const nextRecoveryKey = generateRecoveryKey();
    Object.assign(user, hashPassword(newPassword), hashRecoveryKey(nextRecoveryKey));
    delete user.password;
    users[user.username] = user;
    await saveUsers(users);

    for (const [tok, sess] of activeSessions.entries()) {
      if (sess?.username === user.username) activeSessions.delete(tok);
    }
    await saveSessions();

    res.json({
      success: true,
      recoveryKey: nextRecoveryKey,
      message: 'Password updated. Save your new recovery key.'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Admin Dashboard Endpoints ────────────────────────────────────────────────
app.get('/api/admin/status', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const adminSession = authenticateAdmin(req);
  if (!adminSession) {
    res.status(403).json({ error: 'Forbidden: Admin access required' });
    return;
  }

  const uniqueUsers = new Set();
  for (const session of activeSessions.values()) {
    uniqueUsers.add(session.username);
  }

  const systemStats = {
    system: {
      platform: os.platform(),
      release: os.release(),
      uptime: os.uptime(),
      loadAvg: os.loadavg(),
      totalMem: os.totalmem(),
      freeMem: os.freemem(),
      nodeMem: process.memoryUsage(),
      nodeUptime: process.uptime()
    },
    activeUsers: uniqueUsers.size,
    activeSessions: activeSessions.size,
    activeTorrents: activeTorrents.size
  };

  res.json(systemStats);
});

app.get('/api/admin/users', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const adminSession = authenticateAdmin(req);
  if (!adminSession) {
    res.status(403).json({ error: 'Forbidden: Admin access required' });
    return;
  }

  const users = getUsers();
  const histories = getHistories();
  const usersList = Object.keys(users).map(username => {
    const u = users[username];
    return {
      username: u.username,
      isAdmin: !!u.isAdmin,
      createdAt: u.createdAt,
      historyCount: (histories[username] || []).length
    };
  });

  res.json(usersList);
});

app.get('/api/admin/torrents', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const adminSession = authenticateAdmin(req);
  if (!adminSession) {
    res.status(403).json({ error: 'Forbidden: Admin access required' });
    return;
  }

  const torrentsList = [];
  for (const [infoHash, entry] of activeTorrents.entries()) {
    const { torrent, lastAccessed } = entry;
    torrentsList.push({
      name: torrent.name,
      infoHash: torrent.infoHash,
      downloadSpeed: torrent.downloadSpeed,
      uploadSpeed: torrent.uploadSpeed,
      numPeers: torrent.numPeers,
      progress: torrent.progress,
      downloaded: torrent.downloaded,
      length: torrent.length,
      lastAccessed
    });
  }

  res.json(torrentsList);
});

app.delete('/api/admin/torrents/:infoHash', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const adminSession = authenticateAdmin(req);
  if (!adminSession) {
    res.status(403).json({ error: 'Forbidden: Admin access required' });
    return;
  }

  const infoHash = req.params.infoHash.toLowerCase();
  const entry = activeTorrents.get(infoHash);
  if (!entry) {
    res.status(404).json({ error: 'Torrent not found' });
    return;
  }

  console.log('[AdminAudit]', JSON.stringify({
    at: new Date().toISOString(),
    by: adminSession.username,
    ip: clientIp(req),
    action: 'purge-torrent',
    target: infoHash
  }));

  entry.torrent.destroy({ destroyStore: true }, () => {
    activeTorrents.delete(infoHash);
    res.json({ success: true, message: 'Torrent purged successfully' });
  });
});

app.delete('/api/admin/users/:username', async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const adminSession = authenticateAdmin(req);
  if (!adminSession) {
    res.status(403).json({ error: 'Forbidden: Admin access required' });
    return;
  }

  const targetUser = req.params.username.trim();
  const adminUsername = (process.env.ADMIN_USERNAME || 'admin').trim();

  if (targetUser.toLowerCase() === adminSession.username.toLowerCase() || targetUser.toLowerCase() === adminUsername.toLowerCase()) {
    res.status(400).json({ error: 'Cannot delete the active admin account' });
    return;
  }

  const users = getUsers();
  if (!users[targetUser]) {
    res.status(404).json({ error: 'User not found' });
    return;
  }

  delete users[targetUser];
  await saveUsers(users);

  const histories = getHistories();
  delete histories[targetUser];
  await saveHistories(histories, { immediate: true });

  for (const [token, session] of activeSessions.entries()) {
    if (session.username.toLowerCase() === targetUser.toLowerCase()) {
      activeSessions.delete(token);
    }
  }
  await saveSessions();

  console.log('[AdminAudit]', JSON.stringify({
    at: new Date().toISOString(),
    by: adminSession.username,
    ip: clientIp(req),
    action: 'delete-user',
    target: targetUser
  }));

  res.json({ success: true, message: `User ${targetUser} deleted successfully` });
});

// List live sessions without exposing the bearer tokens themselves. The client
// only needs enough detail to recognise devices and to know which one is "this".
app.get('/api/admin/sessions', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const adminSession = authenticateAdmin(req);
  if (!adminSession) {
    res.status(403).json({ error: 'Forbidden: Admin access required' });
    return;
  }

  const currentToken = getRequestToken(req);
  const sessions = [];
  for (const [token, session] of activeSessions.entries()) {
    sessions.push({
      username: session.username,
      isAdmin: !!session.isAdmin,
      loginTime: session.loginTime,
      current: token === currentToken
    });
  }
  sessions.sort((a, b) => (b.loginTime || 0) - (a.loginTime || 0));
  res.json({ total: sessions.length, sessions });
});

// Revoke sessions. With no query, every session except the caller's is dropped;
// with ?username=name, only that user's other sessions are dropped.
app.delete('/api/admin/sessions', async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const adminSession = authenticateAdmin(req);
  if (!adminSession) {
    res.status(403).json({ error: 'Forbidden: Admin access required' });
    return;
  }

  const currentToken = getRequestToken(req);
  const targetUsername = typeof req.query.username === 'string'
    ? req.query.username.trim().toLowerCase()
    : '';

  let revoked = 0;
  for (const [token, session] of activeSessions.entries()) {
    if (token === currentToken) continue;
    if (targetUsername && session.username.toLowerCase() !== targetUsername) continue;
    activeSessions.delete(token);
    revoked++;
  }
  await saveSessions();

  console.log('[AdminAudit]', JSON.stringify({
    at: new Date().toISOString(),
    by: adminSession.username,
    ip: clientIp(req),
    action: 'revoke-sessions',
    target: targetUsername || 'all-other-sessions',
    revoked
  }));

  res.json({ success: true, revoked });
});

// ─── History Endpoints ────────────────────────────────────────────────────────
app.get('/api/history', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const username = authenticateToken(req);
  if (!username) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const histories = getHistories();
  const userHistory = histories[username] || [];
  res.json(userHistory);
});

app.post('/api/history', async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const username = authenticateToken(req);
  if (!username) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  try {
    const raw = await readRawBody(req);
    const parsed = JSON.parse(raw.toString() || '{}');
    const videoObj = parsed.videoObj || (parsed.id ? parsed : null);

    if (!videoObj || !videoObj.id) {
      res.status(400).json({ error: 'Invalid history payload' });
      return;
    }

    const histories = getHistories();
    let userHistory = histories[username] || [];

    // Find if there is an existing entry to preserve progress
    const existing = userHistory.find(item => item.id === videoObj.id);
    const mergedVideoObj = { ...videoObj };
    if (existing) {
      if (mergedVideoObj.currentTime === undefined || mergedVideoObj.currentTime === null || mergedVideoObj.currentTime === 0) {
        mergedVideoObj.currentTime = existing.currentTime;
      }
      if (mergedVideoObj.duration === undefined || mergedVideoObj.duration === null || mergedVideoObj.duration === 0) {
        mergedVideoObj.duration = existing.duration;
      }
    }

    // Remove existing duplicates
    userHistory = userHistory.filter(item => item.id !== videoObj.id);
    
    // Add to top of stack
    userHistory.unshift(mergedVideoObj);
    
    // Cap size at 50 entries
    if (userHistory.length > 50) {
      userHistory.pop();
    }

    histories[username] = userHistory;
    saveHistories(histories);

    res.json(userHistory);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/history', async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const username = authenticateToken(req);
  if (!username) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const histories = getHistories();
  histories[username] = [];
  await saveHistories(histories, { immediate: true });
  res.json([]);
});

app.delete('/api/history/:id', async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const username = authenticateToken(req);
  if (!username) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  const id = req.params.id;
  const histories = getHistories();
  let userHistory = histories[username] || [];
  userHistory = userHistory.filter(item => item.id !== id);
  histories[username] = userHistory;
  await saveHistories(histories, { immediate: true });
  res.json(userHistory);
});

app.put('/api/history/:id', async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const username = authenticateToken(req);
  if (!username) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  try {
    const id = req.params.id;
    const raw = await readRawBody(req);
    const { title, currentTime, duration } = JSON.parse(raw.toString() || '{}');

    if (title === undefined && currentTime === undefined && duration === undefined) {
      res.status(400).json({ error: 'At least one field (title, currentTime, duration) is required' });
      return;
    }

    const histories = getHistories();
    const userHistory = histories[username] || [];
    const item = userHistory.find(item => item.id === id);
    if (item) {
      if (title !== undefined) item.title = title;
      if (currentTime !== undefined) item.currentTime = currentTime;
      if (duration !== undefined) item.duration = duration;
      histories[username] = userHistory;
      saveHistories(histories);
    }
    res.json(userHistory);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── /api/config ───────────────────────────────────────────────────────────────
// Exposes safe runtime config to the frontend.
// Vite build-time env vars (VITE_*) don't work in Docker since the build runs
// before the host injects env vars. This endpoint reads them at runtime instead.
app.get('/api/config', (_req, res) => {
  res.json({
    googleClientId: process.env.VITE_GOOGLE_CLIENT_ID || process.env.GOOGLE_CLIENT_ID || '',
    storage: DB.connected ? 'supabase' : 'local'
  });
});

// ─── Serve Vite frontend ───────────────────────────────────────────────────────
const distPath = path.join(__dirname, 'dist');
app.use(express.static(distPath));
app.get('/{*path}', (_req, res) => res.sendFile(path.join(distPath, 'index.html')));


// ─── Start ─────────────────────────────────────────────────────────────────────
initTools().then(() => {
  cleanCacheDir();
  cleanWebTorrentTempDir();
  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n🚀 RawStream running at http://localhost:${PORT}\n`);
  });
  httpServer.requestTimeout = 0;
  httpServer.keepAliveTimeout = 65000;
  httpServer.headersTimeout = 66000;

  // Start HTTPS on port 3443 using Tailscale certs (bypasses tailscale serve)
  const certPath = path.join(CERTS_DIR, 'abhisheks-macbook-air.tail01d1f3.ts.net.crt');
  const keyPath = path.join(CERTS_DIR, 'abhisheks-macbook-air.tail01d1f3.ts.net.key');
  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    try {
      const httpsOptions = {
        key: fs.readFileSync(keyPath),
        cert: fs.readFileSync(certPath),
      };
      const httpsServer = https.createServer(httpsOptions, app);
      httpsServer.requestTimeout = 0;
      httpsServer.keepAliveTimeout = 65000;
      httpsServer.headersTimeout = 66000;
      httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
        console.log(`\n🔒 RawStream HTTPS running at https://localhost:${HTTPS_PORT} (Tailscale cert)\n`);
      });
    } catch (err) {
      console.error('Failed to start HTTPS server:', err.message);
    }
  } else {
    console.warn(`HTTPS certs not found at ${certPath} / ${keyPath}. Skipping HTTPS on port ${HTTPS_PORT}.`);
  }
}).catch(err => {
  console.error('Startup failed:', err);
  process.exit(1);
});
