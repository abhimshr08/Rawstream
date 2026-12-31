import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Play } from 'lucide-react';
import gsap from 'gsap';
import { useGSAP } from '@gsap/react';
import { createCylinderEngine, paintPosterCanvas } from '../utils/cylinderRenderer';
import {
  cleanMovieTitle,
  readPosterCache,
  writePosterCache,
  invalidatePosterCacheEntry,
  resolvePosterForItem,
  auditPosterCoverage,
} from '../utils/posterResolver';

export { cleanMovieTitle };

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
  const openingRef = useRef({ active: false, startTime: 0, item: null, idx: -1, fallbackTimer: null });
  const [isOpening, setIsOpening] = useState(false);
  const [webglUnsupported, setWebglUnsupported] = useState(false);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const loadedImgsRef = useRef(new Map());
  const failedUrlsRef = useRef(new Set());
  const [, setLoadedTick] = useState(0);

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

  // Expose live missing-poster diagnostic check on window & audit automatically whenever items/posters update
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    window.__RAWSTREAM_CHECK_POSTERS__ = () =>
      auditPosterCoverage(items, posters, loadedImgsRef.current);
    const report = auditPosterCoverage(items, posters, loadedImgsRef.current);
    if (report.missingCount > 0) {
      console.info(
        `[RawStream Posters] Checking ${report.missingCount}/${report.total} missing title poster(s):`,
        report.missingTitles
      );
    }
    return () => {
      delete window.__RAWSTREAM_CHECK_POSTERS__;
    };
  }, [items, posters]);

  // Automatically check every title missing a poster and resolve via torrent files, Wikipedia, iTunes & TVMaze in parallel
  useEffect(() => {
    if (items.length === 0) return undefined;
    let cancelled = false;

    const loadMissingPosters = async () => {
      const cache = readPosterCache();
      const missingItems = items.slice(0, 12).filter((item) => {
        const cleanTitle = cleanMovieTitle(item.title);
        if (!cleanTitle || cleanTitle === 'Untitled stream' || /^broken/i.test(cleanTitle)) {
          return false;
        }
        const existingUrl = cache[cleanTitle];
        return !existingUrl || failedUrlsRef.current.has(existingUrl);
      });

      if (missingItems.length === 0) return;

      await Promise.allSettled(
        missingItems.map(async (item) => {
          const result = await resolvePosterForItem(item, {
            activeTorrentInfo,
            apiBaseUrl,
          });
          if (cancelled || !result.cleanTitle || !result.url || failedUrlsRef.current.has(result.url)) {
            return;
          }
          const latestCache = readPosterCache();
          if (latestCache[result.cleanTitle] !== result.url) {
            latestCache[result.cleanTitle] = result.url;
            writePosterCache(latestCache);
            setPosters((prev) => ({ ...prev, [result.cleanTitle]: result.url }));
          }
        })
      );
    };

    loadMissingPosters();
    return () => {
      cancelled = true;
    };
  }, [items.map((i) => i.title).join('|'), activeTorrentInfo?.infoHash, apiBaseUrl]);

  const isFlat = Boolean(isPlayerActive || reduceMotion || webglUnsupported);

  // Initialize WebGL cylinder engine & continuous spring render loop (only rebuild on layout/list change)
  useEffect(() => {
    if (isFlat || items.length === 0) return undefined;
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    const engine = createCylinderEngine(canvas);
    if (!engine) {
      setWebglUnsupported(true);
      return undefined;
    }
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

    items.forEach((_, idx) => uploadCard(idx, idx === targetIndexRef.current));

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
      let openProgress = 0;
      let openingIdx = -1;
      const openState = openingRef.current;
      if (openState.active) {
        openProgress = Math.min(1, Math.max(0.001, (now - openState.startTime) / 680));
        openingIdx = openState.idx;
      }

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
        openProgress,
        openingIdx,
      });
      hitBoxesRef.current = res.hitBoxes;

      if (openState.active && openProgress >= 1) {
        const chosen = openState.item;
        if (openState.fallbackTimer) clearTimeout(openState.fallbackTimer);
        openingRef.current = { active: false, startTime: 0, item: null, idx: -1, fallbackTimer: null };
        setIsOpening(false);
        onSelectRef.current?.(chosen);
        return;
      }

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
      if (openingRef.current.fallbackTimer) clearTimeout(openingRef.current.fallbackTimer);
      openingRef.current = { active: false, startTime: 0, item: null, idx: -1, fallbackTimer: null };
      document.removeEventListener('visibilitychange', onVis);
      engine.destroy();
      engineRef.current = null;
    };
  }, [isFlat, items]);

  // Load newly discovered poster URLs and re-bake textures cleanly without destroying WebGL
  useEffect(() => {
    const engine = engineRef.current;
    if (!engine || isFlat || items.length === 0) return undefined;
    let alive = true;
    const offscreen = document.createElement('canvas');

    const bakeCard = (idx) => {
      const item = items[idx];
      const activeEngine = engineRef.current;
      if (!item || !activeEngine) return;
      const title = cleanMovieTitle(item.title);
      const url = posters[title] || '';
      const img = url ? loadedImgsRef.current.get(url) : null;
      paintPosterCanvas(offscreen, {
        title,
        img,
        fallbackColors: getPaletteForTitle(title),
        isCenter: idx === targetIndexRef.current,
      });
      activeEngine.uploadTexture(idx, offscreen);
    };

    items.forEach((item, idx) => {
      const title = cleanMovieTitle(item.title);
      const url = posters[title] || '';
      bakeCard(idx);

      if (url && !loadedImgsRef.current.has(url) && !failedUrlsRef.current.has(url)) {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
          loadedImgsRef.current.set(url, img);
          if (!alive) return;
          bakeCard(idx);
          setLoadedTick((n) => n + 1);
        };
        img.onerror = () => {
          failedUrlsRef.current.add(url);
          invalidatePosterCacheEntry(title);
          console.warn(`[RawStream Posters] Image failed to load for "${title}": ${url}`);
          if (alive) {
            setPosters((prev) => {
              if (!prev[title]) return prev;
              const next = { ...prev };
              delete next[title];
              return next;
            });
          }
        };
        img.src = url;
      }
    });

    return () => {
      alive = false;
    };
  }, [activeIndex, isFlat, items, posters]);

  const railSectionRef = useRef(null);

  useGSAP(() => {
    if (reduceMotion || isPlayerActive || items.length === 0) return;
    gsap.fromTo(
      '.cylinder-stage, .film-strip-track',
      { scale: 0.97, opacity: 0 },
      { scale: 1, opacity: 1, duration: 0.55, ease: 'power3.out', clearProps: 'transform,opacity' }
    );
  }, { scope: railSectionRef, dependencies: [isPlayerActive, items.length, reduceMotion] });

  if (items.length === 0) return null;

  const stepCarousel = (delta) => {
    if (openingRef.current.active) return;
    setActiveIndex((prev) => (prev + delta + items.length) % items.length);
  };

  const triggerOpenTransition = (item, idx) => {
    if (!item || openingRef.current.active) return;
    if (isFlat || reduceMotion || !engineRef.current) {
      onSelect?.(item);
      return;
    }
    const targetIdx = typeof idx === 'number' && idx >= 0 ? idx : activeIndex;
    setActiveIndex(targetIdx);
    targetIndexRef.current = targetIdx;
    scrollPosRef.current = targetIdx;
    const fallbackTimer = setTimeout(() => {
      if (!openingRef.current.active) return;
      const chosen = openingRef.current.item;
      openingRef.current = { active: false, startTime: 0, item: null, idx: -1, fallbackTimer: null };
      setIsOpening(false);
      onSelectRef.current?.(chosen);
    }, 840);
    openingRef.current = {
      active: true,
      startTime: performance.now(),
      item,
      idx: targetIdx,
      fallbackTimer,
    };
    setIsOpening(true);
  };

  const activeItem = items[activeIndex] || items[0];
  const activePct = activeItem?.duration > 0 && activeItem?.progress > 0
    ? Math.min(100, Math.max(4, Math.round((activeItem.progress / activeItem.duration) * 100)))
    : 0;
  const activeResume = formatResume(activeItem?.progress);

  const handleCanvasClick = (e) => {
    if (openingRef.current.active) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const clickX = (e.clientX - rect.left) / Math.max(1, rect.width);

    const hit = hitBoxesRef.current.find((b) => clickX >= b.minX && clickX <= b.maxX);
    if (!hit) return;

    if (Math.abs(hit.delta) < 0.25) {
      triggerOpenTransition(items[hit.idx], hit.idx);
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
      ref={railSectionRef}
      className={`film-strip-section ${isFlat ? 'is-flat' : 'is-cylindrical'}`}
      aria-label="Continue watching"
    >
      {!isFlat ? (
        <div
          className={`cylinder-stage cylinder-webgl-stage ${isOpening ? 'is-opening' : ''}`}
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
              onClick={() => triggerOpenTransition(activeItem, activeIndex)}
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
        <div
          className="film-strip-track is-unrolled"
          role="list"
          style={!isPlayerActive ? { width: 'fit-content', maxWidth: '100%', margin: '0 auto', borderRadius: '20px', padding: '0.85rem 1rem' } : undefined}
        >
          <div className="film-strip-sprockets" aria-hidden="true" />
          <div className="film-strip-frames" style={!isPlayerActive ? { justifyContent: 'center' } : undefined}>
            {items.map((item, idx) => {
              const cleanTitle = cleanMovieTitle(item.title);
              const posterUrl = posters[cleanTitle] || '';
              const [c0, c1] = getPaletteForTitle(cleanTitle);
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
                  style={{
                    minHeight: isPlayerActive ? '120px' : '270px',
                    borderRadius: '16px',
                    background: `linear-gradient(155deg, ${c0}, ${c1})`,
                    color: '#fff',
                    justifyContent: 'flex-end',
                  }}
                  onClick={() => {
                    setActiveIndex(idx);
                    onSelect(item);
                  }}
                >
                  {posterUrl && (
                    <img
                      src={posterUrl}
                      alt=""
                      aria-hidden="true"
                      style={{
                        position: 'absolute',
                        inset: 0,
                        width: '100%',
                        height: '100%',
                        objectFit: 'cover',
                        pointerEvents: 'none',
                      }}
                    />
                  )}
                  <span
                    aria-hidden="true"
                    style={{
                      position: 'absolute',
                      inset: 0,
                      background: 'linear-gradient(180deg, rgba(15,23,42,0.18) 0%, rgba(15,23,42,0.88) 100%)',
                      pointerEvents: 'none',
                    }}
                  />
                  {!isPlayerActive && (
                    <span
                      aria-hidden="true"
                      style={{
                        position: 'relative',
                        zIndex: 1,
                        alignSelf: 'center',
                        marginBottom: 'auto',
                        marginTop: 'auto',
                        width: '46px',
                        height: '46px',
                        borderRadius: '999px',
                        background: 'rgba(255,255,255,0.18)',
                        backdropFilter: 'blur(8px)',
                        border: '1px solid rgba(255,255,255,0.32)',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        color: '#fff',
                      }}
                    >
                      <Play size={18} fill="currentColor" />
                    </span>
                  )}
                  <span className="film-frame-title" style={{ position: 'relative', zIndex: 1, color: '#fff' }}>
                    {cleanTitle}
                  </span>
                  <span className="film-frame-meta" style={{ position: 'relative', zIndex: 1, color: 'rgba(255,255,255,0.78)' }}>
                    <span>{sourceLabel(item.service)}</span>
                    {resumeStr && <span className="tabular">{`Resume ${resumeStr}`}</span>}
                    {!resumeStr && formatDate(item.lastWatchedAt || item.createdAt) && (
                      <span className="tabular">{formatDate(item.lastWatchedAt || item.createdAt)}</span>
                    )}
                  </span>
                  <span className="film-frame-progress" aria-hidden="true" style={{ position: 'relative', zIndex: 1 }}>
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
