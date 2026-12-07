import React from 'react';
import LiveProgressBar from './LiveProgressBar';

export default function TorrentStats({ stats }) {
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

  return (
    <div id="torrent-stats-card" className="torrent-stats-card glass-panel" style={{ marginTop: '1.25rem' }}>
      <div className="stats-header">
        <span className="status-indicator live"></span>
        <h4>Torrent Streaming Active</h4>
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
      <div className="stats-grid">
        <div className="stat-item">
          <span className="stat-label">File Name</span>
          <span id="torrent-name" className="stat-value truncate" title={stats.name || 'Torrent file'}>
            {stats.name || 'Awaiting file metadata...'}
          </span>
        </div>
        <div className="stat-item">
          <span className="stat-label">Download Speed</span>
          <span id="torrent-speed" className="stat-value">
            {formatBytes(downloadSpeed)}/s · {downloadSpeedMbps} Mbps
          </span>
        </div>
        <div className="stat-item">
          <span className="stat-label">Upload Speed</span>
          <span id="torrent-upload-speed" className="stat-value">
            {formatBytes(uploadSpeed)}/s · {uploadSpeedMbps} Mbps
          </span>
        </div>
        <div className="stat-item">
          <span className="stat-label">Active Peers</span>
          <span id="torrent-peers" className="stat-value">
            {numPeers} peers
          </span>
        </div>
        <div className="stat-item">
          <span className="stat-label">Seeders</span>
          <span id="torrent-seeds" className="stat-value">
            {numSeeds}
          </span>
        </div>
        <div className="stat-item">
          <span className="stat-label">Leechers</span>
          <span id="torrent-leechers" className="stat-value">
            {numLeechers}
          </span>
        </div>
        <div className="stat-item">
          <span className="stat-label">Cache</span>
          <span id="torrent-progress" className="stat-value">
            {progressPercent}%
          </span>
        </div>
        <div className="stat-item">
          <span className="stat-label">Downloaded</span>
          <span id="torrent-downloaded" className="stat-value">
            {formatBytes(downloaded)} / {formatBytes(length)}
          </span>
        </div>
        <div className="stat-item">
          <span className="stat-label">You</span>
          <span id="torrent-you" className="stat-value">
            {formatBytes(downloaded)} ↓ · {formatBytes(uploaded)} ↑ · {youProgress}%
          </span>
        </div>
      </div>
    </div>
  );
}
