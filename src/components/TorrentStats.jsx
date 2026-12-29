import React, { useState, useRef } from 'react';
import { Layers, User, Pause, ChevronDown, ChevronUp } from 'lucide-react';
import gsap from 'gsap';
import { useGSAP } from '@gsap/react';

gsap.registerPlugin(useGSAP);

export default function TorrentStats({ stats, duration = 0, isPlaying = true }) {
  const [showDetails, setShowDetails] = useState(false);
  const cardRef = useRef(null);

  useGSAP(() => {
    if (!cardRef.current) return;
    gsap.fromTo(
      cardRef.current,
      { y: 12, opacity: 0 },
      { y: 0, opacity: 1, duration: 0.4, ease: 'power2.out', clearProps: 'transform,opacity' }
    );
  }, { dependencies: [Boolean(stats)] });

  if (!stats) return null;

  const formatBytes = (bytes, decimals = 2) => {
    if (bytes === 0 || isNaN(bytes)) return '0 Bytes';
    const k = 1024;
    const dm = decimals < 0 ? 0 : decimals;
    const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
  };

  const progress = Number(stats.progress ?? 0);
  const progressPercent = (progress * 100).toFixed(1);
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
  const youProgress = length > 0 ? Math.min(100, (downloaded / length) * 100).toFixed(1) : progressPercent;

  // Estimate contiguous buffered seconds from pieceMap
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

  // Clean human-readable flow states (no noisy numbers)
  const isCached = progress >= 0.99;
  const isPausedState = !isPlaying && (bufferedSeconds > 0 || progress > 0.01);

  const sourceTitle = isCached ? 'Vault' : 'Swarm';
  const sourceSubtitle = isCached
    ? 'stored'
    : (numSeeds > 0 || numPeers > 0 ? 'connected' : 'searching');

  let flowState = 'flowing';
  let flowLabel = 'Streaming smoothly';
  if (isCached && !isPlaying) {
    flowState = 'paused';
    flowLabel = 'Cached & ready';
  } else if (downloadSpeed <= 0 && numPeers === 0 && !isCached) {
    flowState = 'buffering';
    flowLabel = 'Finding peers';
  } else if (!isCached && downloadSpeed < 2048 && !isPlaying) {
    flowState = 'buffering';
    flowLabel = 'Slow peers — waiting';
  } else if (isSlow) {
    flowState = 'buffering';
    flowLabel = 'Buffering ahead';
  } else if (isPausedState) {
    flowState = 'paused';
    flowLabel = 'Paused';
  } else if (!isPlaying) {
    flowState = 'buffering';
    flowLabel = 'Starting stream';
  } else if (isCached) {
    flowState = 'flowing';
    flowLabel = 'Cached & playing';
  }

  return (
    <div ref={cardRef} id="torrent-stats-card" className="torrent-stats-card stats-card glass-panel flow-card" style={{ marginTop: '1.25rem' }}>
      <div className="flow-card-top">
        <div className="flow-title-row">
          <span className={`status-indicator ${isPausedState ? 'paused' : 'live'}`}></span>
          <span id="torrent-name" className="flow-filename truncate" title={stats.name || 'Torrent file'}>
            {stats.name || 'Preparing stream...'}
          </span>
        </div>
        <button
          type="button"
          className="flow-details-toggle"
          onClick={() => setShowDetails((prev) => !prev)}
          aria-expanded={showDetails}
        >
          <span>{showDetails ? 'Hide details' : 'Details'}</span>
          {showDetails ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
      </div>

      {/* Clean Animated Flow Pipeline */}
      <div className={`flow-pipeline is-${flowState}`} aria-label={`${sourceTitle} ${sourceSubtitle} to You: ${flowLabel}`}>
        <div className="flow-node flow-node-source">
          <Layers size={15} className="flow-node-icon" aria-hidden="true" />
          <span className="flow-node-title">{sourceTitle}</span>
          <span className="flow-node-sub">{sourceSubtitle}</span>
        </div>

        <div className="flow-track flow-track-left" aria-hidden="true">
          <span className="flow-line" />
        </div>

        <div className="flow-status-pill">
          {isPausedState && <Pause size={12} fill="currentColor" aria-hidden="true" />}
          <span>{flowLabel}</span>
        </div>

        <div className="flow-track flow-track-right" aria-hidden="true">
          <span className="flow-line" />
          <span className="flow-arrow" />
        </div>

        <div className="flow-node flow-node-dest">
          <User size={15} className="flow-node-icon" aria-hidden="true" />
          <span className="flow-node-title">You</span>
        </div>
      </div>

      {/* Subtle number-free cache ribbon */}
      <div className="flow-ribbon" aria-hidden="true">
        <div className="flow-ribbon-fill" style={{ width: `${Math.min(100, Math.max(2, progress * 100))}%` }} />
      </div>

      {isSlow && bufferedSeconds < 60 && (
        <div className="buffering-warning flow-buffer-action">
          <span>Connection is catching up — you can wait until a smooth buffer is ready.</span>
          <button
            type="button"
            className="flow-wait-btn"
            onClick={() => {
              window.dispatchEvent(new CustomEvent('rawstream-buffer-wait', { detail: 60 }));
            }}
          >
            Start when ready
          </button>
        </div>
      )}

      {showDetails && (
        <div className="flow-details-drawer">
          <div className="flow-detail-chip">
            <span>Download</span>
            <strong id="torrent-speed">{formatBytes(downloadSpeed)}/s · {downloadSpeedMbps} Mbps</strong>
          </div>
          <div className="flow-detail-chip">
            <span>Upload</span>
            <strong id="torrent-upload-speed">{formatBytes(uploadSpeed)}/s · {uploadSpeedMbps} Mbps</strong>
          </div>
          <div className="flow-detail-chip">
            <span>Swarm</span>
            <strong id="torrent-peers">{numPeers} peers (<span id="torrent-seeds">{numSeeds}</span> seeds · <span id="torrent-leechers">{numLeechers}</span> leech)</strong>
          </div>
          <div className="flow-detail-chip">
            <span>Cache</span>
            <strong id="torrent-progress">{progressPercent}%</strong> · <span id="torrent-downloaded">{formatBytes(downloaded)} / {formatBytes(length)}</span>
          </div>
          <div className="flow-detail-chip">
            <span>You</span>
            <strong id="torrent-you">{formatBytes(downloaded)} ↓ · {formatBytes(uploaded)} ↑ · {youProgress}%</strong>
          </div>
        </div>
      )}
    </div>
  );
}
