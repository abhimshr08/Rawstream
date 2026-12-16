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
  'linear-gradient(145deg, #1E1B4B 0%, #4338CA 52%, #0EA5E9 100%)',
  'linear-gradient(145deg, #4C0519 0%, #9F1239 50%, #F97316 100%)',
  'linear-gradient(145deg, #064E3B 0%, #0D9488 55%, #38BDF8 100%)',
  'linear-gradient(145deg, #3B0764 0%, #7E22CE 55%, #EC4899 100%)',
  'linear-gradient(145deg, #0F172A 0%, #1D4ED8 55%, #818CF8 100%)',
  'linear-gradient(145deg, #451A03 0%, #B45309 55%, #FBBF24 100%)',
];

function getPaletteForTitle(title = '') {
  let hash = 0;
  for (let i = 0; i < title.length; i += 1) {
    hash = (hash * 31 + title.charCodeAt(i)) | 0;
  }
  return CARD_PALETTES[Math.abs(hash) % CARD_PALETTES.length];
}

export function cleanMovieTitle(raw = '') {
  let t = raw
    .replace(/\.(mp4|mkv|avi|mov|webm|m4v|ts)$/i, '')
    .replace(/[._]+/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .trim();

  // Strip everything from release year or common scene/codec tags onward
  const cut = t.search(/\b(19\d{2}|20\d{2}|2160p|1080p|720p|480p|4k|webrip|web-dl|bluray|bdrip|hdrip|brrip|x264|x265|hevc|h264|aac|ddp|dts|10bit|yts|rarbg)\b/i);
  if (cut > 2) {
    t = t.slice(0, cut);
  }
  t = t.replace(/[-–—\s]+$/g, '').trim();
  return t || raw.replace(/\.(mp4|mkv|avi|mov|webm)$/i, '').replace(/[._]+/g, ' ').trim() || 'Untitled stream';
}

const POSTER_CACHE_KEY = 'rawstream_poster_cache_v1';

function readPosterCache() {
  try {
    return JSON.parse(localStorage.getItem(POSTER_CACHE_KEY) || '{}');
  } catch {
    return {};
  }
}

function writePosterCache(cache) {
  try {
    localStorage.setItem(POSTER_CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Large 3D Cylindrical Film-Strip Carousel for "Continue watching".
 * Displays clean movie titles, fetches open-API/in-torrent poster art when available,
 * and unrolls/hides when a movie is clicked and starts playing.
 */
export default function FilmStripRail({
  list = [],
  currentVideoId = null,
  isPlayerActive = false,
  reduceMotion = false,
  activeTorrentInfo = null,
  apiBaseUrl = '',
  onSelect,
}) {
  const items = Array.isArray(list) ? list.slice(0, 12) : [];
  const [activeIndex, setActiveIndex] = useState(0);
  const [posters, setPosters] = useState(() => readPosterCache());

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

  // Fetch open-API (Wikipedia/Wikimedia) or in-torrent poster images for visible items
  useEffect(() => {
    if (items.length === 0) return undefined;
    let cancelled = false;

    const loadPosters = async () => {
      const cache = readPosterCache();
      let updated = false;

      for (const item of items.slice(0, 8)) {
        const cleanTitle = cleanMovieTitle(item.title);
        if (!cleanTitle || cleanTitle === 'Untitled stream' || /^broken/i.test(cleanTitle)) continue;

        // 1. Prefer an image file inside the active torrent if infoHash matches
        if (activeTorrentInfo?.infoHash && item.originalUrl?.toLowerCase().includes(activeTorrentInfo.infoHash.toLowerCase())) {
          const imgFile = (activeTorrentInfo.files || []).find((f) => /\.(png|jpe?g|webp)$/i.test(f.name || ''));
          if (imgFile) {
            const torrentImg = `${apiBaseUrl}/api/torrent/stream?infoHash=${encodeURIComponent(activeTorrentInfo.infoHash)}&fileIndex=${imgFile.index}`;
            if (cache[cleanTitle] !== torrentImg) {
              cache[cleanTitle] = torrentImg;
              updated = true;
            }
            continue;
          }
        }

        if (cache[cleanTitle] !== undefined) continue;

        try {
          const candidates = [`${cleanTitle} (film)`, cleanTitle];
          let foundUrl = '';
          for (const query of candidates) {
            const res = await fetch(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(query)}`);
            if (!res.ok) continue;
            const data = await res.json();
            const thumb = data?.originalimage?.source || data?.thumbnail?.source || '';
            if (thumb) {
              foundUrl = thumb;
              break;
            }
          }
          cache[cleanTitle] = foundUrl; // cache empty string too so we don't re-fetch misses
          updated = true;
        } catch {
          // Ignore network errors and keep gradient fallback
        }
      }

      if (updated && !cancelled) {
        writePosterCache(cache);
        setPosters({ ...cache });
      }
    };

    loadPosters();
    return () => { cancelled = true; };
  }, [items.map((i) => i.title).join('|'), activeTorrentInfo?.infoHash]);

  if (items.length === 0) return null;

  const isFlat = Boolean(isPlayerActive || reduceMotion);

  const stepCarousel = (delta) => {
    setActiveIndex((prev) => (prev + delta + items.length) % items.length);
  };

  const handleCardClick = (item, idx, offset) => {
    if (!isFlat && offset !== 0) {
      // Rotate side card smoothly into center first, just like elevenlabs.io/music
      setActiveIndex(idx);
      return;
    }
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
          {/* Unified frosted off-white wing band behind the center card */}
          <div className="cylinder-wing-band" aria-hidden="true" />

          {items.length > 1 && (
            <button
              type="button"
              className="cylinder-nav-btn cylinder-nav-prev"
              aria-label="Previous title"
              onClick={() => stepCarousel(-1)}
            >
              <ChevronLeft size={20} />
            </button>
          )}

          <div className="cylinder-viewport" role="list">
            {items.map((item, idx) => {
              let offset = idx - activeIndex;
              const half = Math.floor(items.length / 2);
              if (offset > half) offset -= items.length;
              if (offset < -half) offset += items.length;

              const absOffset = Math.abs(offset);
              const isVisible = absOffset <= 1;
              const pct = item.duration > 0 && item.progress > 0
                ? Math.min(100, Math.max(4, Math.round((item.progress / item.duration) * 100)))
                : 0;
              const resumeStr = formatResume(item.progress);
              const isActive = currentVideoId ? item.id === currentVideoId : offset === 0;
              const displayTitle = cleanMovieTitle(item.title);
              const posterUrl = posters[displayTitle] || '';

              // Full-bleed ElevenLabs hero cylindrical geometry: 500px center card, wide 100vw spread
              const isMobile = typeof window !== 'undefined' && window.innerWidth <= 640;
              const translateX = offset * (isMobile ? 255 : 580);
              const translateZ = absOffset * (isMobile ? -110 : -180);
              const rotateY = offset * -50;
              const scale = offset === 0 ? 1 : 0.9;
              const opacity = isVisible ? 1 : 0;

              const cardBackground = posterUrl
                ? `linear-gradient(180deg, rgba(15, 23, 42, 0.14) 0%, rgba(15, 23, 42, 0.86) 100%), url("${posterUrl}") center/cover no-repeat`
                : getPaletteForTitle(displayTitle);

              return (
                <button
                  key={item.id}
                  type="button"
                  role="listitem"
                  aria-hidden={!isVisible}
                  tabIndex={isVisible ? 0 : -1}
                  className={`film-frame cylinder-card ${offset === 0 ? 'is-center' : 'is-side'} ${isActive ? 'is-active' : ''}`}
                  style={{
                    '--card-bg': cardBackground,
                    transform: `translate3d(${translateX}px, 0, ${translateZ}px) rotateY(${rotateY}deg) scale(${scale})`,
                    opacity,
                    zIndex: 20 - absOffset,
                    pointerEvents: isVisible ? 'auto' : 'none',
                  }}
                  onClick={() => handleCardClick(item, idx, offset)}
                >
                  <span className="cylinder-sprockets-top" aria-hidden="true" />
                  <span className="cylinder-card-body">
                    <span className="cylinder-source-pill">{sourceLabel(item.service)}</span>
                    <span className="cylinder-card-title">{displayTitle}</span>
                  </span>
                  <span className="cylinder-card-footer">
                    <span className="cylinder-play-circle" aria-hidden="true">
                      <Play size={18} fill="currentColor" />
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

          {items.length > 1 && (
            <button
              type="button"
              className="cylinder-nav-btn cylinder-nav-next"
              aria-label="Next title"
              onClick={() => stepCarousel(1)}
            >
              <ChevronRight size={20} />
            </button>
          )}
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
                  <span className="film-frame-title">{cleanMovieTitle(item.title)}</span>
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
