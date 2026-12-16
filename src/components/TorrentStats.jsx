import React, { useEffect, useRef, useState } from 'react';
import LiveProgressBar from './LiveProgressBar';

export default function TorrentStats({ stats, duration = 0 }) {
  const speedHistoryRef = useRef([]);
  const [speedSamples, setSpeedSamples] = useState([]);

  const rawDownloadSpeed = Number(stats?.downloadSpeed ?? stats?.speed ?? 0);

  useEffect(() => {
    if (!stats) return;
    const next = [...speedHistoryRef.current, rawDownloadSpeed].slice(-24);
    speedHistoryRef.current = next;
    setSpeedSamples(next);
  }, [rawDownloadSpeed, stats?.progress, stats?.numPeers]);

  if (!stats) return null;

  const formatBytes = (bytes, decimals = 2) => {
    if (bytes === 0 || isNaN(bytes)) return '0 Bytes';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
  };

  const progressPercent = stats.progress !== undefined
    ? (stats.progress * 100).toFixed(1)
    : '0.0';

  // ── full live tracking ────────────────────────────────────────────────────
  const downloadSpeed = Number(stats.downloadSpeed ?? stats.speed ?? 0);
  const uploadSpeed = Number(stats.uploadSpeed ?? 0);
  const numPeers = Number(stats.numPeers ?? stats.peers ?? 0);
  const numSeeds = Number(stats.numSeeds ?? stats.numSeeders ?? 0);
  const numLeechers = Number(stats.numLeechers ?? Math.max(0, numPeers - numSeeds));
  const downloaded = Number(stats.downloaded ?? 0);
  const uploaded = Number(stats.uploaded ?? 0);
  const length = Number(stats.length ?? 0);
  const downloadSpeedMbps = stats.downloadSpeedMbps ?? +(downloadSpeed * 8 / 1e6).toFixed(3);
  const uploadSpeedMbps = stats.uploadSpeedMbps ?? +(uploadSpeed * 8 / 1e6).toFixed(3);
  // "You" = this peer's own contribution
  const youProgress = length > 0 ? Math.min(100, (downloaded / length) * 100).toFixed(1) : progressPercent;

  // ── Buffering analysis ────────────────────────────────────────────────────
  // Needed bitrate = file length / duration (bytes/sec)
  // Estimate contiguous buffered seconds from the start of pieceMap so
  // scattered mid-file pieces don't masquerade as contiguous opening buffer.
  const neededBitrate = duration > 0 && length > 0 ? length / duration : 0;
  let contiguousFraction = 0;
  if (Array.isArray(stats.pieceMap) && stats.pieceMap.length > 0) {
    const cellWeight = 1 / stats.pieceMap.length;
    for (const fill of stats.pieceMap) {
      const f = Number(fill) || 0;
      if (f >= 0.99) {
        contiguousFraction += cellWeight;
      } else {
        contiguousFraction += f * cellWeight;
        break;
      }
    }
  }
  const bufferedSeconds = neededBitrate > 0
    ? (Array.isArray(stats.pieceMap) && stats.pieceMap.length > 0 && duration > 0
        ? Math.floor(contiguousFraction * duration)
        : Math.floor(downloaded / neededBitrate))
    : 0;
  const isSlow = neededBitrate > 0 && downloadSpeed > 0 && downloadSpeed < neededBitrate && bufferedSeconds < 120;
  const neededKBs = neededBitrate > 0 ? (neededBitrate / 1024).toFixed(1) : 0;
  const downloadKBs = downloadSpeed > 0 ? (downloadSpeed / 1024).toFixed(1) : 0;

  // Visual telemetry calculations (Swarm Donut + Speed Sparkline)
  const totalSwarm = Math.max(1, numSeeds + numLeechers);
  const seedRatio = numSeeds / totalSwarm;
  const donutRadius = 22;
  const donutCirc = 2 * Math.PI * donutRadius;
  const seedDash = (seedRatio * donutCirc).toFixed(2);

  const samples = speedSamples.length > 1 ? speedSamples : [0, downloadSpeed];
  const maxSample = Math.max(neededBitrate * 1.25, ...samples, 1024);
  const sparkPoints = samples
    .map((val, idx) => {
      const x = (idx / Math.max(1, samples.length - 1)) * 160;
      const y = 42 - Math.min(1, Math.max(0, val / maxSample)) * 36;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  const sparkArea = `0,44 ${sparkPoints} 160,44`;
  const thresholdY = neededBitrate > 0
    ? (42 - Math.min(1, Math.max(0, neededBitrate / maxSample)) * 36).toFixed(1)
    : null;

  return (
    <div id="torrent-stats-card" className="torrent-stats-card stats-card glass-panel" style={{ marginTop: '1.25rem' }}>
      <div className="stats-header telemetry-header">
        <div className="telemetry-title-group">
          <span className="status-indicator live"></span>
          <div className="telemetry-heading-stack">
            <h4>Torrent Streaming Active</h4>
            <span id="torrent-name" className="telemetry-filename truncate" title={stats.name || 'Torrent file'}>
              {stats.name || 'Awaiting file metadata...'}
            </span>
          </div>
        </div>
        {bufferedSeconds > 0 && (
          <span className="telemetry-ready-pill">
            {bufferedSeconds}s ready
          </span>
        )}
      </div>

      <LiveProgressBar
        progress={stats.progress ?? 0}
        label="Cache"
        valueText={`${progressPercent}%`}
        speed={`↓ ${formatBytes(downloadSpeed)}/s · ↑ ${formatBytes(uploadSpeed)}/s`}
        peers={numPeers}
        seeds={numSeeds}
        pieceMap={stats.pieceMap}
        piecesDownloaded={stats.piecesDownloaded}
        pieceCount={stats.pieceCount}
      />

      {isSlow && (
        <div className="buffering-warning" style={{
          marginTop: '0.75rem',
          padding: '0.75rem 1rem',
          background: 'rgba(245, 158, 11, 0.14)',
          border: '1px solid rgba(245, 158, 11, 0.35)',
          borderRadius: '14px',
          color: '#B45309',
          fontSize: '0.85rem',
          lineHeight: '1.5'
        }}>
          <strong>Buffering:</strong> {bufferedSeconds} s contiguous ready, downloading at {downloadKBs} KB/s, need about {neededKBs} KB/s
          {bufferedSeconds < 60 && (
            <>
              <br />
              <button
                type="button"
                style={{
                  marginTop: '0.5rem',
                  padding: '0.4rem 0.85rem',
                  background: '#F59E0B',
                  color: '#fff',
                  border: 'none',
                  borderRadius: '999px',
                  cursor: 'pointer',
                  fontSize: '0.8rem',
                  fontWeight: 600
                }}
                onClick={() => {
                  window.dispatchEvent(new CustomEvent('rawstream-buffer-wait', { detail: 60 }));
                }}
              >
                Start when 60 s are buffered
              </button>
            </>
          )}
        </div>
      )}

      <div className="telemetry-visual-grid">
        {/* 1. Live Speed Sparkline */}
        <div className="telemetry-tile">
          <div className="telemetry-tile-top">
            <span className="stat-label">Throughput</span>
            <span id="torrent-speed" className="stat-value">
              {formatBytes(downloadSpeed)}/s · {downloadSpeedMbps} Mbps
            </span>
          </div>
          <svg viewBox="0 0 160 46" className="telemetry-sparkline" aria-hidden="true">
            <defs>
              <linearGradient id="sparkFill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#6366F1" stopOpacity="0.34" />
                <stop offset="100%" stopColor="#6366F1" stopOpacity="0.02" />
              </linearGradient>
            </defs>
            {thresholdY && (
              <line
                x1="0" y1={thresholdY} x2="160" y2={thresholdY}
                stroke="#F59E0B" strokeWidth="1" strokeDasharray="3 3" opacity="0.75"
              />
            )}
            <polygon points={sparkArea} fill="url(#sparkFill)" />
            <polyline
              fill="none"
              stroke="#4F46E5"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              points={sparkPoints}
            />
          </svg>
          <div className="telemetry-tile-sub">
            <span>Upload: <strong id="torrent-upload-speed">{formatBytes(uploadSpeed)}/s · {uploadSpeedMbps} Mbps</strong></span>
          </div>
        </div>

        {/* 2. Swarm Health Donut */}
        <div className="telemetry-tile telemetry-swarm-tile">
          <div className="telemetry-donut-wrap">
            <svg viewBox="0 0 56 56" className="telemetry-donut" aria-hidden="true">
              <circle cx="28" cy="28" r={donutRadius} fill="none" stroke="rgba(99, 102, 241, 0.16)" strokeWidth="5.5" />
              <circle
                cx="28" cy="28" r={donutRadius}
                fill="none"
                stroke="#10B981"
                strokeWidth="5.5"
                strokeLinecap="round"
                strokeDasharray={`${seedDash} ${donutCirc.toFixed(2)}`}
                transform="rotate(-90 28 28)"
              />
            </svg>
            <div className="telemetry-donut-center">
              <strong id="torrent-peers">{numPeers} peers</strong>
            </div>
          </div>
          <div className="telemetry-swarm-meta">
            <span className="stat-label">Swarm Health</span>
            <div className="telemetry-chip-row">
              <span className="telemetry-chip seed">Seeders <strong id="torrent-seeds">{numSeeds}</strong></span>
              <span className="telemetry-chip leech">Leechers <strong id="torrent-leechers">{numLeechers}</strong></span>
            </div>
          </div>
        </div>

        {/* 3. Cache & Contribution */}
        <div className="telemetry-tile">
          <div className="telemetry-tile-top">
            <span className="stat-label">Cache</span>
            <span id="torrent-progress" className="stat-value">{progressPercent}%</span>
          </div>
          <div className="telemetry-cache-val" id="torrent-downloaded">
            {formatBytes(downloaded)} / {formatBytes(length)}
          </div>
          <div className="telemetry-tile-sub">
            <span>You: <strong id="torrent-you">{formatBytes(downloaded)} ↓ · {formatBytes(uploaded)} ↑ · {youProgress}%</strong></span>
          </div>
        </div>
      </div>
    </div>
  );
}
