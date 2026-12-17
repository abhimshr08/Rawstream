import React from 'react';

/**
 * Derive a truthful, plain-language loading stage from torrent status or loader text.
 */
function resolveStageText({ isTorrent, torrentStats, loaderMessage }) {
  if (!isTorrent) {
    return loaderMessage || 'Starting stream';
  }
  if (!torrentStats || torrentStats.status === 'adding') {
    return 'Finding peers';
  }
  const peers = Number(torrentStats.numPeers ?? 0);
  const pieces = Number(torrentStats.piecesDownloaded ?? 0);
  if (peers === 0 && pieces === 0) {
    return 'Finding peers';
  }
  if (!torrentStats.name && torrentStats.metaSource !== 'disk') {
    return 'Fetching metadata';
  }
  if (pieces < 2) {
    return peers > 0 ? `Buffering opening frames (${peers} peers)` : 'Buffering opening frames';
  }
  return loaderMessage || 'Starting stream';
}

/**
 * Cinema film-leader countdown dial for #player-loader.
 */
export default function FilmLeaderLoader({ isTorrent = false, torrentStats = null, loaderMessage = '', reduceMotion = false }) {
  const stage = resolveStageText({ isTorrent, torrentStats, loaderMessage });

  return (
    <div id="player-loader" className={`player-loader film-leader ${reduceMotion ? 'is-reduced' : ''}`} role="status" aria-live="polite">
      <div className="film-leader-dial" aria-hidden="true">
        <svg viewBox="0 0 80 80" className="film-leader-svg">
          <circle cx="40" cy="40" r="34" className="film-leader-ring" />
          <line x1="40" y1="4" x2="40" y2="76" className="film-leader-cross" />
          <line x1="4" y1="40" x2="76" y2="40" className="film-leader-cross" />
        </svg>
        <svg viewBox="0 0 80 80" className="film-leader-sweep-svg">
          <path d="M40 40 L40 6 A34 34 0 0 1 74 40 Z" className="film-leader-sweep" />
        </svg>
        <span className="film-leader-mark tabular">●</span>
      </div>
      <span className="film-leader-stage">{stage}</span>
    </div>
  );
}
