import React, { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Play } from 'lucide-react';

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

const CARD_PALETTES = [
  'linear-gradient(145deg, #1E1B4B 0%, #4338CA 52%, #0EA5E9 100%)', // Deep Indigo -> Cyan
  'linear-gradient(145deg, #4C0519 0%, #9F1239 50%, #F97316 100%)', // Crimson -> Amber
  'linear-gradient(145deg, #064E3B 0%, #0D9488 55%, #38BDF8 100%)', // Emerald -> Sky
  'linear-gradient(145deg, #3B0764 0%, #7E22CE 55%, #EC4899 100%)', // Violet -> Rose
  'linear-gradient(145deg, #0F172A 0%, #1D4ED8 55%, #818CF8 100%)', // Midnight -> Periwinkle
  'linear-gradient(145deg, #451A03 0%, #B45309 55%, #FBBF24 100%)', // Espresso -> Gold
];

function getPaletteForTitle(title = '') {
  let hash = 0;
  for (let i = 0; i < title.length; i += 1) {
    hash = (hash * 31 + title.charCodeAt(i)) | 0;
  }
  return CARD_PALETTES[Math.abs(hash) % CARD_PALETTES.length];
}

function cleanDisplayTitle(raw = '') {
  return raw
    .replace(/\.(mp4|mkv|avi|mov|webm)$/i, '')
    .replace(/[._]+/g, ' ')
    .trim() || 'Untitled stream';
}

/**
 * Cylindrical 3D film-strip carousel when browsing, morphing smoothly into
 * a flat horizontal film-strip rail once a movie is clicked and playing.
 */
export default function FilmStripRail({
  list = [],
  currentVideoId = null,
  isPlayerActive = false,
  reduceMotion = false,
  onSelect,
}) {
  const items = Array.isArray(list) ? list.slice(0, 12) : [];
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    if (currentVideoId && items.length > 0) {
      const idx = items.findIndex((it) => it.id === currentVideoId);
      if (idx >= 0) setActiveIndex(idx);
    }
  }, [currentVideoId, items.length]);

  useEffect(() => {
    if (activeIndex >= items.length && items.length > 0) {
      setActiveIndex(0);
    }
  }, [activeIndex, items.length]);

  if (items.length === 0) return null;

  const isFlat = Boolean(isPlayerActive || reduceMotion);

  const stepCarousel = (delta) => {
    setActiveIndex((prev) => (prev + delta + items.length) % items.length);
  };

  const handleCardClick = (item, idx) => {
    setActiveIndex(idx);
    onSelect(item);
  };

  return (
    <section
      className={`film-strip-section ${isFlat ? 'is-flat' : 'is-cylindrical'}`}
      aria-labelledby="continue-watching-heading"
    >
      <div className="film-strip-header">
        <h3 id="continue-watching-heading">Continue watching</h3>
      </div>

      {!isFlat ? (
        <div className="cylinder-stage" role="region" aria-label="Continue watching carousel">
          <div className="cylinder-wing cylinder-wing-left" aria-hidden="true" />
          <div className="cylinder-wing cylinder-wing-right" aria-hidden="true" />

          <button
            type="button"
            className="cylinder-nav-btn cylinder-nav-prev"
            aria-label="Previous title"
            onClick={() => stepCarousel(-1)}
          >
            <ChevronLeft size={20} />
          </button>

          <div className="cylinder-viewport" role="list">
            {items.map((item, idx) => {
              // Shortest signed circular offset from activeIndex
              let offset = idx - activeIndex;
              const half = Math.floor(items.length / 2);
              if (offset > half) offset -= items.length;
              if (offset < -half) offset += items.length;

              const absOffset = Math.abs(offset);
              const isVisible = absOffset <= 2;
              const pct = item.duration > 0 && item.progress > 0
                ? Math.min(100, Math.max(4, Math.round((item.progress / item.duration) * 100)))
                : 0;
              const resumeStr = formatResume(item.progress);
              const isActive = currentVideoId ? item.id === currentVideoId : offset === 0;
              const displayTitle = cleanDisplayTitle(item.title);

              const translateX = offset * 245;
              const translateZ = absOffset * -135;
              const rotateY = offset * -28;
              const scale = offset === 0 ? 1 : Math.max(0.76, 1 - absOffset * 0.11);
              const opacity = !isVisible ? 0 : offset === 0 ? 1 : Math.max(0.55, 1 - absOffset * 0.22);

              return (
                <button
                  key={item.id}
                  type="button"
                  role="listitem"
                  aria-hidden={!isVisible}
                  tabIndex={isVisible ? 0 : -1}
                  className={`film-frame cylinder-card ${offset === 0 ? 'is-center' : ''} ${isActive ? 'is-active' : ''}`}
                  style={{
                    '--card-bg': getPaletteForTitle(item.title),
                    transform: `translate3d(${translateX}px, 0, ${translateZ}px) rotateY(${rotateY}deg) scale(${scale})`,
                    opacity,
                    zIndex: 20 - absOffset,
                    pointerEvents: isVisible ? 'auto' : 'none',
                  }}
                  onClick={() => handleCardClick(item, idx)}
                >
                  <span className="cylinder-sprockets-top" aria-hidden="true" />
                  <span className="cylinder-card-body">
                    <span className="cylinder-source-pill">{sourceLabel(item.service)}</span>
                    <span className="cylinder-card-title">{displayTitle}</span>
                  </span>
                  <span className="cylinder-card-footer">
                    <span className="cylinder-play-circle" aria-hidden="true">
                      <Play size={14} fill="currentColor" />
                    </span>
                    <span className="cylinder-meta-col">
                      <span className="cylinder-meta-text">
                        {resumeStr ? `Resume ${resumeStr}` : (formatDate(item.lastWatchedAt || item.createdAt) || 'Ready to play')}
                      </span>
                      <span className="cylinder-progress-track" aria-hidden="true">
                        <span className="cylinder-progress-fill" style={{ width: `${pct}%` }} />
                      </span>
                    </span>
                  </span>
                  <span className="cylinder-sprockets-bottom" aria-hidden="true" />
                </button>
              );
            })}
          </div>

          <button
            type="button"
            className="cylinder-nav-btn cylinder-nav-next"
            aria-label="Next title"
            onClick={() => stepCarousel(1)}
          >
            <ChevronRight size={20} />
          </button>
        </div>
      ) : (
        <div className="film-strip-track is-unrolled" role="list">
          <div className="film-strip-sprockets" aria-hidden="true" />
          <div className="film-strip-frames">
            {items.map((item, idx) => {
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
                  onClick={() => handleCardClick(item, idx)}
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
      )}
    </section>
  );
}
