import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Play } from 'lucide-react';
import { createCylinderEngine, paintPosterCanvas } from '../utils/cylinderRenderer';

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
  ['#0F172A', '#1E293B'],
  ['#172554', '#1E1B4B'],
  ['#18181B', '#27272A'],
  ['#0F2922', '#134E4A'],
  ['#2E1065', '#1E1B4B'],
  ['#292524', '#1C1917'],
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
    // Ignore quota errors
  }
}

/**
 * Full-viewport WebGL 3D Cylindrical Carousel matching ElevenLabs Music geometry.
 * True curved cylinder projection on desktop & mobile with touch swipe, wing arrows,
 * open-API poster textures, and interactive Play overlay.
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
  const items = useMemo(() => (Array.isArray(list) ? list.slice(0, 12) : []), [list]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [posters, setPosters] = useState(() => readPosterCache());
  const canvasRef = useRef(null);
  const engineRef = useRef(null);
  const hitBoxesRef = useRef([]);
  const prevBtnRef = useRef(null);
  const nextBtnRef = useRef(null);
  const scrollPosRef = useRef(0);
  const targetIndexRef = useRef(0);
  const touchStartXRef = useRef(null);
  const loadedImgsRef = useRef(new Map());

  useEffect(() => {
    targetIndexRef.current = activeIndex;
  }, [activeIndex]);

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

  // Fetch Wikipedia/Wikimedia CORS-enabled poster URLs or in-torrent images
  useEffect(() => {
    if (items.length === 0) return undefined;
    let cancelled = false;

    const loadPosters = async () => {
      const cache = readPosterCache();
      let updated = false;

      for (const item of items.slice(0, 12)) {
        const cleanTitle = cleanMovieTitle(item.title);
        if (!cleanTitle || cleanTitle === 'Untitled stream' || /^broken/i.test(cleanTitle)) continue;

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
          cache[cleanTitle] = foundUrl;
          updated = true;
        } catch {
          // Ignore network errors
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

  const isFlat = Boolean(isPlayerActive || reduceMotion);

  // Initialize WebGL cylinder engine & continuous spring render loop
  useEffect(() => {
    if (isFlat || items.length === 0) return undefined;
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    const engine = createCylinderEngine(canvas);
    if (!engine) return undefined;
    engineRef.current = engine;

    let alive = true;
    const offscreen = document.createElement('canvas');

    const uploadCard = (idx, isCenter) => {
      const item = items[idx];
      if (!item) return;
      const title = cleanMovieTitle(item.title);
      const url = posters[title] || '';
      const img = url ? loadedImgsRef.current.get(url) : null;
      paintPosterCanvas(offscreen, {
        title,
        img,
        fallbackColors: getPaletteForTitle(title),
        isCenter,
      });
      engine.uploadTexture(idx, offscreen);
    };

    // Upload initial textures and kick off async CORS image loads
    items.forEach((item, idx) => {
      const title = cleanMovieTitle(item.title);
      const url = posters[title] || '';
      uploadCard(idx, idx === targetIndexRef.current);

      if (url && !loadedImgsRef.current.has(url)) {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
          loadedImgsRef.current.set(url, img);
          if (alive) uploadCard(idx, idx === targetIndexRef.current);
        };
        img.src = url;
      }
    });

    // Re-bake poster titles once Instrument Sans finishes downloading so WebGL matches DOM
    document.fonts?.ready?.then(() => {
      if (!alive) return;
      items.forEach((_, idx) => uploadCard(idx, idx === targetIndexRef.current));
    });

    let rafId = 0;
    let lastTime = performance.now();
    const draw = (now) => {
      if (document.hidden) {
        rafId = 0;
        return;
      }

      const dt = Math.min(0.35, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;

      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.floor(rect.width * dpr));
      const h = Math.max(1, Math.floor(rect.height * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }

      // Frame-rate independent circular spring interpolation toward targetIndex
      const n = items.length;
      let diff = targetIndexRef.current - scrollPosRef.current;
      if (n > 1) {
        const half = n / 2;
        while (diff > half) diff -= n;
        while (diff < -half) diff += n;
      }
      const alpha = 1 - Math.exp(-12 * dt);
      scrollPosRef.current += diff * alpha;
      if (Math.abs(diff) < 0.002) scrollPosRef.current = targetIndexRef.current;
      if (n > 0) {
        scrollPosRef.current = ((scrollPosRef.current % n) + n) % n;
      }

      const cssW = rect.width || 1200;
      const isMobile = cssW <= 640;

      // 6-slot 360° ring (60° spacing = Math.PI/3) so back-facing cards render behind in the gaps
      const res = engine.renderFrame({
        width: w,
        height: h,
        radius: isMobile ? 1.12 : 1.22,
        camZ: isMobile ? 2.74 : 3.35,
        fovDeg: isMobile ? 46 : 26,
        cardArc: isMobile ? 0.56 : 0.62,
        cardHeight: isMobile ? 0.72 : 0.76,
        slotAngle: Math.PI / 3,
        scrollPos: scrollPosRef.current,
        cards: items,
      });
      hitBoxesRef.current = res.hitBoxes;

      // Position < and > arrows dynamically dead-center between the posters on any monitor width
      if (!isMobile) {
        if (prevBtnRef.current) {
          prevBtnRef.current.style.left = `${(res.leftArrowPct * 100).toFixed(2)}%`;
          prevBtnRef.current.style.right = 'auto';
        }
        if (nextBtnRef.current) {
          nextBtnRef.current.style.left = `${(res.rightArrowPct * 100).toFixed(2)}%`;
          nextBtnRef.current.style.right = 'auto';
        }
      } else {
        if (prevBtnRef.current) {
          prevBtnRef.current.style.left = '0.4rem';
          prevBtnRef.current.style.right = 'auto';
        }
        if (nextBtnRef.current) {
          nextBtnRef.current.style.left = 'auto';
          nextBtnRef.current.style.right = '0.4rem';
        }
      }

      rafId = requestAnimationFrame(draw);
    };

    const onVis = () => {
      if (!document.hidden && !rafId) {
        lastTime = performance.now();
        rafId = requestAnimationFrame(draw);
      }
    };

    document.addEventListener('visibilitychange', onVis);
    rafId = requestAnimationFrame(draw);

    return () => {
      alive = false;
      if (rafId) cancelAnimationFrame(rafId);
      document.removeEventListener('visibilitychange', onVis);
      engine.destroy();
      engineRef.current = null;
    };
  }, [isFlat, items, posters]);

  // Re-bake textures when activeIndex changes so bottom padding shifts cleanly
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine || isFlat || items.length === 0) return;
    let alive = true;
    const offscreen = document.createElement('canvas');
    items.forEach((item, idx) => {
      const title = cleanMovieTitle(item.title);
      const url = posters[title] || '';
      const img = url ? loadedImgsRef.current.get(url) : null;
      paintPosterCanvas(offscreen, {
        title,
        img,
        fallbackColors: getPaletteForTitle(title),
        isCenter: idx === activeIndex,
      });
      engine.uploadTexture(idx, offscreen);
    });
  }, [activeIndex, isFlat, items, posters]);

  if (items.length === 0) return null;

  const stepCarousel = (delta) => {
    setActiveIndex((prev) => (prev + delta + items.length) % items.length);
  };

  const activeItem = items[activeIndex] || items[0];
  const activePct = activeItem?.duration > 0 && activeItem?.progress > 0
    ? Math.min(100, Math.max(4, Math.round((activeItem.progress / activeItem.duration) * 100)))
    : 0;
  const activeResume = formatResume(activeItem?.progress);

  const handleCanvasClick = (e) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const clickX = (e.clientX - rect.left) / Math.max(1, rect.width);

    const hit = hitBoxesRef.current.find((b) => clickX >= b.minX && clickX <= b.maxX);
    if (!hit) return;

    if (Math.abs(hit.delta) < 0.25) {
      onSelect(items[hit.idx]);
    } else {
      setActiveIndex(hit.idx);
    }
  };

  const handleTouchStart = (e) => {
    touchStartXRef.current = e.touches?.[0]?.clientX ?? null;
  };

  const handleTouchEnd = (e) => {
    if (touchStartXRef.current === null || items.length <= 1) return;
    const endX = e.changedTouches?.[0]?.clientX ?? touchStartXRef.current;
    const dx = endX - touchStartXRef.current;
    touchStartXRef.current = null;
    if (Math.abs(dx) > 40) {
      stepCarousel(dx < 0 ? 1 : -1);
    }
  };

  return (
    <section
      className={`film-strip-section ${isFlat ? 'is-flat' : 'is-cylindrical'}`}
      aria-label="Continue watching"
    >
      {!isFlat ? (
        <div
          className="cylinder-stage cylinder-webgl-stage"
          role="region"
          aria-label="Continue watching carousel"
          onTouchStart={handleTouchStart}
          onTouchEnd={handleTouchEnd}
        >
          <canvas
            ref={canvasRef}
            className="cylinder-webgl-canvas"
            onClick={handleCanvasClick}
          />

          {/* Center interactive Play + progress overlay aligned to bottom of center card */}
          {activeItem && (
            <button
              type="button"
              className="cylinder-center-overlay"
              aria-label={`Play ${cleanMovieTitle(activeItem.title)}`}
              onClick={() => onSelect(activeItem)}
            >
              <span className="cylinder-play-circle" aria-hidden="true">
                <Play size={18} fill="currentColor" />
              </span>
              <span className="cylinder-meta-col">
                {activeResume && <span className="cylinder-meta-text">{`Resume ${activeResume}`}</span>}
                <span className="cylinder-progress-track" aria-hidden="true">
                  <span className="cylinder-progress-fill" style={{ width: `${activePct}%` }} />
                </span>
              </span>
            </button>
          )}

          {items.length > 1 && (
            <>
              <button
                ref={prevBtnRef}
                type="button"
                className="cylinder-nav-btn cylinder-nav-prev"
                aria-label="Previous title"
                onClick={() => stepCarousel(-1)}
              >
                <ChevronLeft size={22} />
              </button>
              <button
                ref={nextBtnRef}
                type="button"
                className="cylinder-nav-btn cylinder-nav-next"
                aria-label="Next title"
                onClick={() => stepCarousel(1)}
              >
                <ChevronRight size={22} />
              </button>
            </>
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
                  onClick={() => {
                    setActiveIndex(idx);
                    onSelect(item);
                  }}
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
