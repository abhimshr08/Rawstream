import React from 'react';

function sourceLabel(service) {
  switch ((service || '').toLowerCase()) {
    case 'torrent':
      return 'Torrent';
    case 'google':
      return 'Google Drive';
    case 'onedrive':
      return 'OneDrive';
    default:
      return 'Direct link';
  }
}

function formatDate(ts) {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  } catch {
    return '';
  }
}

function formatResume(seconds) {
  const s = Math.floor(Number(seconds) || 0);
  if (s <= 0) return '';
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

/**
 * Horizontal scroll-snap film-strip rail for "Continue watching".
 * Typographic cards with sprocket-hole edges and pointer liquid-glass sheen on hover devices.
 */
export default function FilmStripRail({ list = [], currentVideoId = null, onSelect }) {
  if (!Array.isArray(list) || list.length === 0) return null;

  const handlePointerMove = (e) => {
    const card = e.currentTarget;
    const rect = card.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 100;
    const y = ((e.clientY - rect.top) / Math.max(1, rect.height)) * 100;
    card.style.setProperty('--pointer-x', `${x.toFixed(1)}%`);
    card.style.setProperty('--pointer-y', `${y.toFixed(1)}%`);
  };

  return (
    <section className="film-strip-section" aria-labelledby="continue-watching-heading">
      <div className="film-strip-header">
        <h3 id="continue-watching-heading">Continue watching</h3>
      </div>
      <div className="film-strip-track" role="list">
        <div className="film-strip-sprockets" aria-hidden="true" />
        <div className="film-strip-frames">
          {list.slice(0, 12).map((item) => {
            const pct = item.duration > 0 && item.progress > 0
              ? Math.min(100, Math.max(2, Math.round((item.progress / item.duration) * 100)))
              : 0;
            const resumeStr = formatResume(item.progress);
            const isActive = currentVideoId && item.id === currentVideoId;
            return (
              <button
                key={item.id}
                type="button"
                role="listitem"
                className={`film-frame ${isActive ? 'is-active' : ''}`}
                onPointerMove={handlePointerMove}
                onClick={() => onSelect(item)}
              >
                <span className="film-frame-title">{item.title || 'Untitled stream'}</span>
                <span className="film-frame-meta">
                  <span>{sourceLabel(item.service)}</span>
                  {resumeStr && <span className="tabular">{`Resume ${resumeStr}`}</span>}
                  {!resumeStr && formatDate(item.lastWatchedAt || item.createdAt) && (
                    <span className="tabular">{formatDate(item.lastWatchedAt || item.createdAt)}</span>
                  )}
                </span>
                <span className="film-frame-progress" aria-hidden="true">
                  <span className="film-frame-progress-fill" style={{ width: `${pct}%` }} />
                </span>
              </button>
            );
          })}
        </div>
        <div className="film-strip-sprockets" aria-hidden="true" />
      </div>
    </section>
  );
}
