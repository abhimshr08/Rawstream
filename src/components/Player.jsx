import React, { useState, useEffect, useRef } from 'react';
import { Play, AlertTriangle, FileVideo, Check, Share2 } from 'lucide-react';
import Controls from './Controls';
import { getHlsMode, setHlsMode, buildHlsPlaylistUrl } from '../hlsSource';
import { appendHevcQuery } from '../utils/mediaCapabilities';
import FilmLeaderLoader from './FilmLeaderLoader';

const convertSrtToVtt = (srtText) => {
  let vtt = 'WEBVTT\n\n' + srtText;
  vtt = vtt.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return vtt;
};

// ─── Fullscreen helpers ───────────────────────────────────────────────────────
// iPhone Safari exposes neither Element.requestFullscreen nor
// document.fullscreenElement, and older Android/WebKit builds only expose the
// prefixed variants. These wrappers normalise all of them, and callers fall
// back to an in-page "immersive" mode when no native API is available.
const getNativeFullscreenElement = () =>
  document.fullscreenElement ||
  document.webkitFullscreenElement ||
  document.webkitCurrentFullScreenElement ||
  document.msFullscreenElement ||
  null;

const requestNativeFullscreen = (element) => {
  const fn =
    element.requestFullscreen ||
    element.webkitRequestFullscreen ||
    element.webkitRequestFullScreen ||
    element.msRequestFullscreen ||
    element.webkitEnterFullscreen ||
    element.webkitEnterFullScreen;
  if (!fn) return Promise.reject(new Error('Fullscreen API unavailable'));
  try {
    return Promise.resolve(fn.call(element));
  } catch (err) {
    return Promise.reject(err);
  }
};

const exitNativeFullscreen = () => {
  const fn =
    document.exitFullscreen ||
    document.webkitExitFullscreen ||
    document.msExitFullscreen;
  if (!fn) return Promise.resolve();
  try {
    return Promise.resolve(fn.call(document));
  } catch (err) {
    return Promise.reject(err);
  }
};

const languageMap = {
  'eng': 'English',
  'ara': 'Arabic',
  'chi': 'Chinese',
  'zho': 'Chinese',
  'cze': 'Czech',
  'ces': 'Czech',
  'dan': 'Danish',
  'dut': 'Dutch',
  'nld': 'Dutch',
  'fin': 'Finnish',
  'fre': 'French',
  'fra': 'French',
  'ger': 'German',
  'deu': 'German',
  'gre': 'Greek',
  'ell': 'Greek',
  'heb': 'Hebrew',
  'hin': 'Hindi',
  'hun': 'Hungarian',
  'ind': 'Indonesian',
  'ita': 'Italian',
  'jpn': 'Japanese',
  'kor': 'Korean',
  'nor': 'Norwegian',
  'pol': 'Polish',
  'por': 'Portuguese',
  'rum': 'Romanian',
  'ron': 'Romanian',
  'rus': 'Russian',
  'spa': 'Spanish',
  'swe': 'Swedish',
  'tha': 'Thai',
  'tur': 'Turkish',
  'vie': 'Vietnamese',
  'tam': 'Tamil',
  'tel': 'Telugu',
  'mal': 'Malayalam',
  'kan': 'Kannada',
  
  'en': 'English',
  'ar': 'Arabic',
  'zh': 'Chinese',
  'cs': 'Czech',
  'da': 'Danish',
  'nl': 'Dutch',
  'fi': 'Finnish',
  'fr': 'French',
  'de': 'German',
  'el': 'Greek',
  'he': 'Hebrew',
  'hi': 'Hindi',
  'hu': 'Hungarian',
  'id': 'Indonesian',
  'it': 'Italian',
  'ja': 'Japanese',
  'ko': 'Korean',
  'no': 'Norwegian',
  'pl': 'Polish',
  'pt': 'Portuguese',
  'ro': 'Romanian',
  'ru': 'Russian',
  'es': 'Spanish',
  'sv': 'Swedish',
  'th': 'Thai',
  'tr': 'Turkish',
  'vi': 'Vietnamese',
  'ta': 'Tamil',
  'te': 'Telugu',
  'ml': 'Malayalam',
  'kn': 'Kannada'
};

const getLanguageLabel = (filename) => {
  if (!filename) return 'Unknown';
  
  // Remove extension
  const nameWithoutExt = filename.replace(/\.[^/.]+$/, "");
  const lowercaseName = nameWithoutExt.toLowerCase();
  
  // Split into tokens
  const tokens = lowercaseName.split(/[^a-z0-9]/i);
  
  let language = null;
  let langTokenIndex = -1;
  
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (languageMap[token]) {
      language = languageMap[token];
      langTokenIndex = i;
      break;
    }
  }
  
  if (!language) {
    const langNames = Object.values(languageMap);
    for (const name of langNames) {
      if (lowercaseName.includes(name.toLowerCase())) {
        language = name;
        break;
      }
    }
  }
  
  if (!language) {
    return nameWithoutExt.split(/[-_.]/).map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
  }
  
  const descriptors = [];
  tokens.forEach((token, idx) => {
    if (idx === langTokenIndex) return;
    if (token === 'srt' || token === 'vtt' || token === 'hi') return;
    
    if (token.length > 1) {
      descriptors.push(token.charAt(0).toUpperCase() + token.slice(1));
    }
  });
  
  if (descriptors.length > 0) {
    return `${language} (${descriptors.join(' ')})`;
  }
  
  return language;
};

export default function Player({
  currentVideo,
  session,
  mediaDuration,
  setMediaDuration,
  needsTranscode,
  vcodec,
  acodec,
  selectedQuality,
  setSelectedQuality,
  historyList,
  authenticatedFetch,
  addToast,
  logDebug,
  playerLoading,
  playerLoaderMessage,
  onRecoverTorrent,
  googleAuth,            // { token, loading, error, requestToken, clearToken }
  onSyncProgress,
  onTorrentStats,          // Added callback for client-side stats
  torrentInfo,
  torrentStats = null,
  onPlayingChange,
  apiBaseUrl = '',
  brokenMp4Index = false,
  disableFx = false
}) {
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const visualizerRef = useRef(null);
  const playerRef = useRef(null);

  // Player State
  const [isPlaying, setIsPlaying] = useState(false);
  useEffect(() => {
    onPlayingChange?.(isPlaying);
  }, [isPlaying, onPlayingChange]);
  const [isBuffering, setIsBuffering] = useState(false);
  const [loaderMessage, setLoaderMessage] = useState('');
  const [bufferPercent, setBufferPercent] = useState(0);
  const [cachedRanges, setCachedRanges] = useState([]);
  const [showPlaceholder, setShowPlaceholder] = useState(true);
  const [videoError, setVideoError] = useState(null);
  // Mirror of the <video> element's actual media state. The idle placeholder
  // must never be driven by a stale boolean alone: currentSrc/readyState are
  // the source of truth for whether the stage is genuinely empty.
  const [attachedMediaSrc, setAttachedMediaSrc] = useState('');
  const [videoReadyState, setVideoReadyState] = useState(0);
  const [torrentReady, setTorrentReady] = useState(false);
  const [shareCopied, setShareCopied] = useState(false);
  const [forceTranscodeForId, setForceTranscodeForId] = useState(null);
  const forceServerTranscode = !!currentVideo?.id && forceTranscodeForId === currentVideo.id;
  const setForceServerTranscode = (enabled) => {
    setForceTranscodeForId(enabled && currentVideo?.id ? currentVideo.id : null);
  };
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isImmersive, setIsImmersive] = useState(false);
  const [isTheater, setIsTheater] = useState(false);
  const fullscreenActive = isFullscreen || isImmersive;
  const isImmersiveRef = useRef(false);
  const manualImmersiveExitRef = useRef(false);
  const lastLandscapeRef = useRef(null);
  useEffect(() => { isImmersiveRef.current = isImmersive; }, [isImmersive]);
  const [useEmbed, setUseEmbed] = useState(false);
  const [webtorrentLoaded, setWebtorrentLoaded] = useState(false);

  // HLS mode (opt-in / automatic on TV browsers). hlsActive is true while the
  // <video> is actually driven by an HLS playlist; the ref mirrors it so event
  // handlers and seek helpers see the current value without re-binding.
  const [hlsEnabled, setHlsEnabled] = useState(() => getHlsMode() === 'on');
  const [hlsActive, setHlsActive] = useState(false);
  const hlsRef = useRef(null);
  const hlsActiveRef = useRef(false);
  const hlsFallbackRef = useRef(false);

  // Idle is a *derived* condition, never a standalone flag: the stage is only
  // empty when there is no selected stream, no attached media source, no
  // playable frames, and playback is not active. This prevents a stale
  // placeholder from covering a video that is already playing (e.g. after an
  // account switch).
  const hasActiveMedia =
    !!currentVideo?.streamUrl ||
    !!attachedMediaSrc ||
    isPlaying ||
    videoReadyState >= 2;
  const isIdleStage = showPlaceholder && !hasActiveMedia && !videoError && !playerLoading;
  const showIdlePlaceholder = isIdleStage;
  const isTvBrowser = typeof navigator !== 'undefined' && (
    /SmartTV|Tizen|WebOS|Web0S|LG\sBrowser|LG\sTV|JioSphere|Jio\sSphere|JioPages|Jio\sPages|SamsungTV|SonyTV|AppleTV|Panasonic|Philips|Viera|Roku|Opera\sTV|NetCast|Colt\/|DuneHD|Vizio|Android\sTV|BRAVIA|GoogleTV|AFT[A-Z0-9]|SHIELD/i.test(navigator.userAgent)
  );
  
  const isStaticHost = typeof window !== 'undefined' && (
    window.location.hostname.endsWith('.github.io') ||
    window.location.hostname.endsWith('.netlify.app') ||
    window.location.hostname.endsWith('.vercel.app') ||
    window.location.hostname.endsWith('.pages.dev')
  );
  
  // Default to server mode on TVs to avoid OOM crashes from client WebTorrent execution.
  // Otherwise, default to P2P mode on static hosts where there is no reliable backend.
  const [torrentPlayerMode, setTorrentPlayerMode] = useState(() => {
    if (isTvBrowser) return 'server';
    return (isStaticHost && !apiBaseUrl) ? 'p2p' : 'server';
  });

  const webtorrentClientRef = useRef(null);
  const webtorrentStatsIntervalRef = useRef(null);
  const serverTorrentWatchdogIntervalRef = useRef(null);
  const serverTorrentWatchdogStateRef = useRef(null);

  const TORRENT_WEBRTC_TRACKERS = [
    'wss://tracker.openwebtorrent.com',
    'wss://tracker.fastcast.nz',
    'wss://tracker.btorrent.xyz',
    'wss://tracker.files.fm'
  ];

  const ensureWebTorrentTrackers = (magnetUri) => {
    if (!magnetUri || !magnetUri.startsWith('magnet:?')) return magnetUri;
    
    const existingTrackers = new Set();
    const trMatches = magnetUri.match(/tr=[^&]*/g) || [];
    for (const match of trMatches) {
      try {
        const decoded = decodeURIComponent(match.slice(3)).toLowerCase();
        existingTrackers.add(decoded);
      } catch (e) {}
    }

    const addedTrackers = [];
    for (const tracker of TORRENT_WEBRTC_TRACKERS) {
      if (!existingTrackers.has(tracker.toLowerCase())) {
        addedTrackers.push(tracker);
      }
    }

    if (addedTrackers.length > 0) {
      const separator = magnetUri.includes('&') || magnetUri.includes('?') ? '&' : '?';
      const trackerParams = addedTrackers.map(t => `tr=${encodeURIComponent(t)}`).join('&');
      return `${magnetUri}${separator}${trackerParams}`;
    }

    return magnetUri;
  };


  // Synchronize native fullscreen changes (standard + WebKit/iOS variants)
  useEffect(() => {
    const handleFullscreenChange = () => {
      const videoEl = videoRef.current;
      const nativeElement = getNativeFullscreenElement();
      const webkitVideoFs = !!(videoEl && videoEl.webkitDisplayingFullscreen);
      setIsFullscreen(!!nativeElement || webkitVideoFs);
      // Native fullscreen replaces the immersive fallback.
      if (nativeElement || webkitVideoFs) {
        setIsImmersive(false);
      } else {
        // Remember that the user left fullscreen so a stray resize does not
        // immediately throw them back into landscape immersive mode.
        manualImmersiveExitRef.current = true;
      }
    };
    const handleWebkitBeginFullscreen = () => {
      setIsFullscreen(true);
      setIsImmersive(false);
    };
    const handleWebkitEndFullscreen = () => {
      setIsFullscreen(false);
      manualImmersiveExitRef.current = true;
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
    document.addEventListener('MSFullscreenChange', handleFullscreenChange);
    const videoEl = videoRef.current;
    if (videoEl) {
      videoEl.addEventListener('webkitbeginfullscreen', handleWebkitBeginFullscreen);
      videoEl.addEventListener('webkitendfullscreen', handleWebkitEndFullscreen);
    }
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener('webkitfullscreenchange', handleFullscreenChange);
      document.removeEventListener('MSFullscreenChange', handleFullscreenChange);
      if (videoEl) {
        videoEl.removeEventListener('webkitbeginfullscreen', handleWebkitBeginFullscreen);
        videoEl.removeEventListener('webkitendfullscreen', handleWebkitEndFullscreen);
      }
    };
  }, []);

  // Listen for Service Worker range-cache updates
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;

    const handleSwMessage = (event) => {
      const { type, ranges, totalSize } = event.data || {};
      if (type === 'RANGE_CACHE_UPDATE' && ranges) {
        // Convert byte ranges to percentage ranges for the progress bar
        if (totalSize && totalSize > 0) {
          const percentRanges = ranges.map(r => ({
            start: (r.start / totalSize) * 100,
            end: (r.end / totalSize) * 100
          }));
          setCachedRanges(percentRanges);
        }
      }
    };

    navigator.serviceWorker.addEventListener('message', handleSwMessage);
    return () => {
      navigator.serviceWorker.removeEventListener('message', handleSwMessage);
    };
  }, []);

  // Clear cached ranges when video changes
  useEffect(() => {
    setCachedRanges([]);
    // Notify the Service Worker to clear cache for the old video
    if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_CACHE' });
    }
  }, [currentVideo?.id]);

  // Global Keyboard Shortcuts — refs filled in after the functions are defined below
  const skipRef = useRef(null);
  const toggleFullscreenRef = useRef(null);
  const toggleTheaterRef = useRef(null);

  // Dynamically load WebTorrent SDK script (CDN) on demand
  useEffect(() => {
    if (currentVideo?.service !== 'torrent' || torrentPlayerMode !== 'p2p') return;
    if (window.WebTorrent) {
      setWebtorrentLoaded(true);
      return;
    }

    let mounted = true;
    const loader = async () => {
      logDebug('[WebTorrent] Loading WebTorrent SDK dynamically via script tag...');
      try {
        await new Promise((resolve, reject) => {
          if (window.WebTorrent) {
            resolve();
            return;
          }
          const script = document.createElement('script');
          script.src = 'https://cdn.jsdelivr.net/npm/webtorrent@1/webtorrent.min.js';
          script.async = true;
          script.onload = () => {
            if (window.WebTorrent) resolve();
            else reject(new Error('WebTorrent constructor not found on window'));
          };
          script.onerror = (e) => reject(new Error('Failed to load script'));
          document.head.appendChild(script);
        });
        if (!mounted) return;
        logDebug('[WebTorrent] WebTorrent SDK loaded successfully.');
        setWebtorrentLoaded(true);
      } catch (err) {
        if (!mounted) return;
        logDebug(`[WebTorrent] Failed to load WebTorrent SDK: ${err.message}. Falling back to server stream.`);
        setWebtorrentLoaded(false);
        setTorrentPlayerMode('server');
        addToast('Browser P2P failed to load WebTorrent SDK. Switching to server mode.', 'warning');
      }
    };

    loader();

    return () => {
      mounted = false;
    };
  }, [currentVideo, torrentPlayerMode]);

  useEffect(() => {
    if (currentVideo?.service !== 'torrent' || torrentPlayerMode !== 'p2p' || webtorrentLoaded) return;
    const fallbackTimer = setTimeout(() => {
      if (!webtorrentLoaded) {
        logDebug('[WebTorrent] SDK did not load in time. Switching to Server Stream mode.');
        addToast('Browser P2P stream unavailable. Switching to Server Stream mode.', 'warning');
        setTorrentPlayerMode('server');
      }
    }, 10000);
    return () => clearTimeout(fallbackTimer);
  }, [currentVideo, torrentPlayerMode, webtorrentLoaded]);

  // Detect genuinely non-native containers/codecs that HTML5 <video> cannot decode.
  // Important: release tags such as "WEB-DL", "BluRay", "DDP", "HDR" or "10bit"
  // describe the source/master, NOT the stream codec. Treating them as codec
  // indicators forced full FFmpeg re-encodes of perfectly playable H.264/AAC MP4s.
  // Codec support is authoritative via /api/probe (meta.videoCodec / audioCodec).
  const isNonNativeFormat = (str) => {
    if (!str) return false;
    const lower = str.toLowerCase();
    // Non-native containers that need transcode/HLS for reliable playback:
    // MKV, AVI, TS/M2TS, FLV, VOB, WMV (all may contain non-native codecs)
    const hasNonNativeContainer = /\.(mkv|avi|ts|m2ts|flv|vob|wmv)(\?|#|$)/.test(lower);
    const hasNonNativeCodec = /\b(hevc|h\.?265|x265|vc-?1|vp6)\b/.test(lower);
    return hasNonNativeContainer || hasNonNativeCodec;
  };

  // Auto-switch to P2P mode when video has forceBrowserP2P flag, OR switch to server transcode mode for non-native MKV/AVI/TS containers
  useEffect(() => {
    if (currentVideo?.forceBrowserP2P && torrentPlayerMode !== 'p2p') {
      logDebug('[WebTorrent] currentVideo.forceBrowserP2P=true — switching to browser P2P mode.');
      setTorrentPlayerMode('p2p');
      return;
    }
    // Non-native video containers (.mkv, .avi, .ts) played via Browser P2P output audio with a black screen or fail with unsupported sources.
    // Auto-switch to server mode so FFmpeg transcodes them to standard MP4 (H.264 + AAC).
    if (currentVideo?.service === 'torrent' && torrentPlayerMode === 'p2p') {
      if (isNonNativeFormat(currentVideo.title) || isNonNativeFormat(currentVideo.streamUrl)) {
        logDebug('[WebTorrent] Non-native container (.mkv/.avi/.ts) detected in P2P mode. Switching to server transcode mode for full video display.');
        setTorrentPlayerMode('server');
      }
    }
  }, [currentVideo, torrentPlayerMode, isStaticHost]);

  // Initialize WebTorrent direct client-side player when mode is p2p
  useEffect(() => {
    if (currentVideo?.service !== 'torrent' || !webtorrentLoaded || torrentPlayerMode !== 'p2p') {
      if (onTorrentStats) onTorrentStats(null);
      return;
    }

    logDebug(`[WebTorrent] Initializing P2P direct stream for infoHash: ${currentVideo.id}`);

    let zeroSpeedTimer;

    // Always destroy previous client before creating a new one to avoid stale torrent state
    if (webtorrentClientRef.current) {
      logDebug('[WebTorrent] Destroying stale client before starting new session...');
      try {
        webtorrentClientRef.current.destroy();
      } catch (e) { /* ignore */ }
      webtorrentClientRef.current = null;
    }

    // Create a fresh client
    if (window.WebTorrent) {
      try {
        webtorrentClientRef.current = new window.WebTorrent();
      } catch (err) {
        logDebug(`[WebTorrent] Client init error: ${err.message}`);
        addToast('Failed to initialize WebTorrent client in browser', 'error');
        return;
      }
    }
    const client = webtorrentClientRef.current;
    if (!client) return;

    // Standardize magnet URI format
    let magnetUri = currentVideo.originalUrl.startsWith('magnet:')
      ? currentVideo.originalUrl
      : `magnet:?xt=urn:btih:${currentVideo.id}`;
    magnetUri = ensureWebTorrentTrackers(magnetUri);

    setIsBuffering(true);
    setLoaderMessage('Connecting to WebRTC torrent swarm...');

    // Setup loading watchdog timer (in case metadata never resolves)
    if (torrentWatchdogRef.current) clearTimeout(torrentWatchdogRef.current);
    torrentWatchdogRef.current = setTimeout(() => {
      logDebug('[Watchdog] Browser P2P failed to load metadata or connect within 45s.');
      addToast('Direct P2P is taking longer than expected. Still connecting to peers...', 'warning');
      setIsBuffering(false);
    }, 45000);

    // Setup an initial peer check timer: if 0 WebRTC peers after 6s, auto fallback to Server Stream
    const peerTimer = setTimeout(() => {
      if (client && client.torrents && client.torrents.length > 0 && client.torrents[0].numPeers === 0 && !isStaticHost) {
        logDebug('[WebTorrent] 0 WebRTC peers found in browser P2P mode after 6s. Auto-switching to Server Stream mode...');
        addToast('Switched to Server Stream mode (0 WebRTC peers in Browser P2P)', 'info');
        setTorrentPlayerMode('server');
      }
    }, 6000);

    try {
      client.add(magnetUri, { announce: TORRENT_WEBRTC_TRACKERS }, (torrent) => {
        logDebug(`[WebTorrent] Metadata parsed successfully. Torrent name: ${torrent.name}`);

        // Metadata successfully resolved, clear watchdog timer
        clearTorrentWatchdog();

        // Find first playable video file
        const file = torrent.files.find(f => {
          const name = f.name.toLowerCase();
          return name.endsWith('.mp4') || name.endsWith('.webm') || name.endsWith('.mkv') ||
                 name.endsWith('.avi') || name.endsWith('.mov') || name.endsWith('.ogv') ||
                 name.endsWith('.m4v') || name.endsWith('.ts');
        });

        if (!file) {
          logDebug('[WebTorrent] No playable video files found in this torrent.');
          setVideoError({ type: 'generic', message: 'No playable video files found in this torrent.' });
          setIsBuffering(false);
          return;
        }

        const ext = file.name.substring(file.name.lastIndexOf('.')).toLowerCase();
        if (isStaticHost && (ext === '.mkv' || ext === '.avi') && torrentPlayerMode === 'p2p') {
          logDebug(`[WebTorrent] ${ext} container loaded in Browser P2P mode on static host. Browsers cannot decode MKV natively.`);
          addToast(`.mkv files require Server Transcode. Please enable Server Stream mode or use http://localhost:3000`, 'warning');
        }

        logDebug(`[WebTorrent] Streaming direct file: ${file.name}`);
        const video = videoRef.current;
        if (video) {
          // Clear previous source
          video.removeAttribute('src');
          video.load();

          const handleRenderError = (err) => {
            const errMsg = err?.message || String(err);
            logDebug(`[WebTorrent] Direct stream call failed: ${errMsg}. Trying Blob URL fallback...`);
            file.getBlobURL((blobErr, url) => {
              if (!blobErr && video) {
                video.src = url;
                video.play().catch(playErr => logDebug(`Play blocked: ${playErr.message}`));
              } else {
                const failMsg = blobErr ? blobErr.message : 'Blob URL fallback failed';
                logDebug(`[WebTorrent] Blob fallback failed: ${failMsg}`);
                logDebug('[WebTorrent] Codec unsupported or WebTorrent streaming failed.');
                addToast('WebTorrent streaming failed. Your browser may not support this format.', 'error');
                setVideoError({ type: 'generic', message: 'Codec unsupported or WebTorrent streaming failed.' });
                setIsBuffering(false);
              }
            });
          };

          try {
            if (typeof file.streamTo === 'function') {
              logDebug('[WebTorrent] Rendering via file.streamTo');
              file.streamTo(video, { autoplay: true, controls: false });
            } else if (typeof file.renderTo === 'function') {
              logDebug('[WebTorrent] Rendering via file.renderTo');
              file.renderTo(video, { autoplay: true, controls: false }, (err) => {
                if (err) handleRenderError(err);
              });
            } else if (typeof file.appendTo === 'function') {
              logDebug('[WebTorrent] Rendering via file.appendTo');
              file.appendTo(video, { autoplay: true, controls: false }, (err) => {
                if (err) handleRenderError(err);
              });
            } else {
              throw new Error('No rendering or streaming method found on WebTorrent file object');
            }
          } catch (renderErr) {
            handleRenderError(renderErr);
          }
        }

        torrent.on('warning', (warning) => {
          logDebug(`[WebTorrent] warning: ${warning?.message || warning}`);
        });

        torrent.on('noPeers', (announceType) => {
          logDebug(`[WebTorrent] noPeers event (${announceType || 'unknown'}).`);
          if (torrent.numPeers === 0) {
            logDebug('[WebTorrent] No WebRTC peers found. Streaming may stall.');
            addToast('No browser peers found. Buffering may stall unless WebRTC seeders connect.', 'warning');
          }
        });

        // Setup a check after 30s if download speed is still 0
        zeroSpeedTimer = setTimeout(() => {
          if (torrent.numPeers === 0 || torrent.downloadSpeed === 0) {
            logDebug('[WebTorrent] Still 0 peers/speed after 30s.');
            addToast('No active download speed. Still searching for peers...', 'warning');
          }
        }, 30000);

        setIsBuffering(false);

        // Periodically push stats update to parent dashboard
        if (webtorrentStatsIntervalRef.current) clearInterval(webtorrentStatsIntervalRef.current);
        webtorrentStatsIntervalRef.current = setInterval(() => {
          if (onTorrentStats) {
            const wires = Array.isArray(torrent.wires) ? torrent.wires : [];
            const numSeeds = wires.filter((w) => w && w.isSeeder).length;
            const numPeers = Number(torrent.numPeers || wires.length || 0);
            const downloadSpeed = Number(torrent.downloadSpeed || 0);
            const uploadSpeed = Number(torrent.uploadSpeed || 0);
            onTorrentStats({
              name: file.name,
              // back-compat aliases
              speed: downloadSpeed,
              peers: numPeers,
              progress: torrent.progress,
              // full tracking
              downloadSpeed,
              uploadSpeed,
              downloadSpeedMbps: +(downloadSpeed * 8 / 1e6).toFixed(3),
              uploadSpeedMbps: +(uploadSpeed * 8 / 1e6).toFixed(3),
              numPeers,
              numSeeds,
              numSeeders: numSeeds,
              numLeechers: Math.max(0, numPeers - numSeeds),
              downloaded: torrent.downloaded || 0,
              uploaded: torrent.uploaded || 0,
              length: torrent.length || 0
            });
          }
        }, 1500);
      });

      client.on('error', (err) => {
        logDebug(`[WebTorrent] Swarm Client error: ${err.message}`);
      });

    } catch (err) {
      logDebug(`[WebTorrent] client.add failed: ${err.message}`);
      setIsBuffering(false);
      logDebug('[WebTorrent] client.add failed.');
      setVideoError({ type: 'generic', message: 'Failed to add torrent client-side.' });
    }

    return () => {
      clearTimeout(peerTimer);
      if (zeroSpeedTimer) clearTimeout(zeroSpeedTimer);
      clearTorrentWatchdog();
      if (webtorrentStatsIntervalRef.current) {
        clearInterval(webtorrentStatsIntervalRef.current);
        webtorrentStatsIntervalRef.current = null;
      }
      if (webtorrentClientRef.current) {
        logDebug('[WebTorrent] Destroying client instance...');
        try {
          webtorrentClientRef.current.destroy(() => {
            webtorrentClientRef.current = null;
          });
        } catch (e) {
          webtorrentClientRef.current = null;
        }
      }
      if (onTorrentStats) onTorrentStats(null);
    };
  }, [currentVideo, webtorrentLoaded, torrentPlayerMode]);

  // Torrent recovery uses the server stream; no external embed fallback.

  const toggleFullscreen = async () => {
    const container = playerRef.current;
    const video = videoRef.current;
    if (!container) return;

    // Exit native fullscreen (standard or iOS video fullscreen) if active.
    if (video && video.webkitDisplayingFullscreen && typeof video.webkitExitFullscreen === 'function') {
      try {
        video.webkitExitFullscreen();
      } catch (err) {
        // webkitendfullscreen handler will sync state.
      }
      return;
    }
    if (getNativeFullscreenElement()) {
      try {
        await exitNativeFullscreen();
      } catch (err) {
        // Nothing else to do; the fullscreenchange handler will sync state.
      }
      return;
    }

    // If user is currently in the CSS immersive fallback and taps the exit button,
    // exit immersive instead of re-entering.
    if (isImmersiveRef.current) {
      manualImmersiveExitRef.current = true;
      setIsImmersive(false);
      return;
    }

    // Only iOS WebKit requires requesting fullscreen on the <video> element directly.
    // On desktop and Android Chrome, fullscreening `container` preserves RawStream's
    // custom controls, full probed duration, and seek bar.
    const isIOS = typeof navigator !== 'undefined' && (
      /iPad|iPhone|iPod/.test(navigator.userAgent || '') ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
    );
    const target = isIOS && video ? video : container;

    // On iOS Safari & Chrome, use native <video>.webkitEnterFullscreen() directly
    // when available so the OS takes over true edge-to-edge landscape fullscreen
    // with no browser toolbar or page header overlap.
    if (isIOS && video && typeof video.webkitEnterFullscreen === 'function' && video.webkitSupportsFullscreen !== false) {
      try {
        video.webkitEnterFullscreen();
        return;
      } catch (err) {
        // Fall through to standard request / immersive fallback if blocked (e.g. metadata not ready).
      }
    }

    // User explicitly tapped fullscreen button → try native fullscreen.
    // If native fails, fall back to immersive.
    try {
      await requestNativeFullscreen(target);
      // Some browsers resolve the promise without actually entering fullscreen.
      if (!getNativeFullscreenElement() && !(video && video.webkitDisplayingFullscreen)) {
        throw new Error('Fullscreen did not start');
      }
    } catch (err) {
      // Fall back to in-page immersive mode when native fullscreen is unavailable.
      manualImmersiveExitRef.current = false; // Allow re-entry if needed
      setIsImmersive(true);
      setShowControls(true);
    }
  };

  const toggleTheater = () => {
    setIsTheater(prev => !prev);
  };

  // Keep shortcut refs always up-to-date so the keydown listener doesn't capture stale closures
  useEffect(() => { skipRef.current = skip; });
  useEffect(() => { toggleFullscreenRef.current = toggleFullscreen; });
  useEffect(() => { toggleTheaterRef.current = toggleTheater; });

  const currentVideoRef = useRef(currentVideo);
  currentVideoRef.current = currentVideo;
  const showResumePromptRef = useRef(false);

  // Register global keyboard shortcuts (capture phase prevents focused <button> Space double-toggle)
  useEffect(() => {
    const handleKeyDown = (e) => {
      const activeEl = document.activeElement;
      const tag = activeEl?.tagName?.toLowerCase() || '';
      const inputType = tag === 'input' ? String(activeEl.type || 'text').toLowerCase() : '';
      const isTextEditable =
        (tag === 'input' && !['range', 'button', 'checkbox', 'radio'].includes(inputType)) ||
        tag === 'textarea' ||
        tag === 'select' ||
        Boolean(activeEl?.isContentEditable);
      if (isTextEditable) return;

      // Don't hijack keys while a modal dialog (Add link, Settings, Shortcuts, Auth) is open.
      if (document.querySelector('[role="dialog"]') && e.key !== 'Escape') return;

      // On TV browsers without fullscreen, let D-pad arrows navigate UI outside the player.
      const isArrowKey = e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown';
      if (isArrowKey && isTvBrowser) {
        const isFocusInPlayer = playerRef.current?.contains(activeEl);
        const isPlayerFullscreen = Boolean(getNativeFullscreenElement() || isImmersiveRef.current);
        if (!isFocusInPlayer && !isPlayerFullscreen) {
          return;
        }
      }

      const video = videoRef.current;
      const activeVideo = currentVideoRef.current;

      switch (e.key) {
        case ' ':
        case 'Spacebar':
          if (!video || (!activeVideo && !video.currentSrc)) return;
          e.preventDefault();
          e.stopPropagation();
          if (showResumePromptRef.current) return;
          if (video.paused) {
            video.play().catch(() => {});
          } else {
            video.pause();
          }
          break;
        case 'ArrowRight':
        case 'MediaFastForward':
        case 'FastForward':
          if (!video || (!activeVideo && !video.currentSrc)) return;
          e.preventDefault();
          e.stopPropagation();
          if (skipRef.current) skipRef.current(e.key === 'ArrowRight' ? 10 : 30);
          break;
        case 'ArrowLeft':
        case 'MediaRewind':
        case 'Rewind':
          if (!video || (!activeVideo && !video.currentSrc)) return;
          e.preventDefault();
          e.stopPropagation();
          if (skipRef.current) skipRef.current(e.key === 'ArrowLeft' ? -10 : -30);
          break;
        case 'MediaPlayPause':
          if (!video || (!activeVideo && !video.currentSrc)) return;
          e.preventDefault();
          e.stopPropagation();
          if (video.paused) video.play().catch(() => {});
          else video.pause();
          break;
        case 'Unidentified': {
          // LG webOS/NetCast and Android TV remotes sometimes fire numeric keyCodes with key='Unidentified'.
          const kc = e.keyCode || e.which;
          if (!video || (!activeVideo && !video.currentSrc)) return;
          if (kc === 415 || kc === 179) {
            e.preventDefault();
            e.stopPropagation();
            if (kc === 415) video.play().catch(() => {});
            else if (video.paused) video.play().catch(() => {});
            else video.pause();
          } else if (kc === 19 || kc === 413) {
            e.preventDefault();
            e.stopPropagation();
            video.pause();
          } else if (kc === 417 || kc === 90 || kc === 228) {
            e.preventDefault();
            e.stopPropagation();
            if (skipRef.current) skipRef.current(kc === 417 ? 30 : 10);
          } else if (kc === 412 || kc === 89 || kc === 227) {
            e.preventDefault();
            e.stopPropagation();
            if (skipRef.current) skipRef.current(kc === 412 ? -30 : -10);
          }
          break;
        }
        case 'ArrowUp':
          if (!video || (!activeVideo && !video.currentSrc)) return;
          e.preventDefault();
          video.volume = Math.min(1, parseFloat((video.volume + 0.1).toFixed(2)));
          break;
        case 'ArrowDown':
          if (!video || (!activeVideo && !video.currentSrc)) return;
          e.preventDefault();
          video.volume = Math.max(0, parseFloat((video.volume - 0.1).toFixed(2)));
          break;
        case 'm':
        case 'M':
          if (!video || (!activeVideo && !video.currentSrc)) return;
          e.preventDefault();
          video.muted = !video.muted;
          break;
        case 'f':
        case 'F':
          if (!video || (!activeVideo && !video.currentSrc)) return;
          e.preventDefault();
          if (toggleFullscreenRef.current) toggleFullscreenRef.current();
          break;
        case 't':
        case 'T':
          if (!video || (!activeVideo && !video.currentSrc)) return;
          e.preventDefault();
          if (toggleTheaterRef.current) toggleTheaterRef.current();
          break;
        case 'Escape':
          if (showResumePromptRef.current) {
            e.preventDefault();
            handleResumePlayback(false); // Treat Escape as "Start Over"
          } else if (isImmersiveRef.current) {
            e.preventDefault();
            manualImmersiveExitRef.current = true;
            setIsImmersive(false);
          }
          break;
        default:
          break;
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, []);

  // Layout State
  const [videoRotation, setVideoRotation] = useState(0);
  const [videoAspect, setVideoAspect] = useState('contain');
  const [videoMirror, setVideoMirror] = useState('none');
  const [showControls, setShowControls] = useState(false);
  const controlsTimeoutRef = useRef(null);

  // Resume Progress State
  const [resumeTime, setResumeTime] = useState(0);
  const [showResumePrompt, setShowResumePrompt] = useState(false);
  showResumePromptRef.current = showResumePrompt;
  const resumeTimeoutRef = useRef(null);

  // Manual Seek Offsets
  const [transcodeStartTime, setTranscodeStartTime] = useState(0);

  // Automatic Torrent Subtitles Loader
  const [torrentSubtitleOptions, setTorrentSubtitleOptions] = useState([]);
  const [torrentSubtitlesLoaded, setTorrentSubtitlesLoaded] = useState(false);

  useEffect(() => {
    if (currentVideo?.service === 'torrent' && torrentInfo && torrentInfo.infoHash?.toLowerCase() === currentVideo.id?.toLowerCase()) {
      // Find all files ending in .srt or .vtt
      const subFiles = (torrentInfo.files || []).filter(f => {
        const name = f.name.toLowerCase();
        return name.endsWith('.srt') || name.endsWith('.vtt');
      });

      // Map to unique labels
      const labelCounts = {};
      const options = subFiles.map(f => {
        let label = getLanguageLabel(f.name);
        if (labelCounts[label]) {
          labelCounts[label]++;
          label = `${label} (${labelCounts[label]})`;
        } else {
          labelCounts[label] = 1;
        }
        return {
          label,
          fileIndex: f.index
        };
      });

      logDebug(`[Player Subtitles] Found ${options.length} subtitle files in torrent.`);
      setTorrentSubtitleOptions(options);
      setTorrentSubtitlesLoaded(true);
    } else {
      setTorrentSubtitleOptions([]);
      setTorrentSubtitlesLoaded(false);
    }
  }, [currentVideo, torrentInfo]);

  // Drag Scrubber states shared
  const isDraggingProgressRef = useRef(false);

  // Waveform Visualizer Animation
  const visualizerAnimRef = useRef(null);

  const ambientIntervalRef = useRef(null);

  // Progress syncing interval
  const syncIntervalRef = useRef(null);

  // Seek Debounce reference
  const seekTimeoutRef = useRef(null);
  const seekPlayTimeoutRef = useRef(null);
  const sourceLoadTimeoutRef = useRef(null);
  const isSeekingRef = useRef(false);
  // Track an in-flight transcoded source load and coalesce rapid seeks.
  const isLoadingSourceRef = useRef(false);
  const pendingSeekRef = useRef(null);
  const pendingAutoplaySrcRef = useRef('');
  const autoplayTimerRef = useRef(null);
  const autoplayListenerRef = useRef(null);
  const lastEffectiveTranscodeRef = useRef(false);
  const probedDurationKeyRef = useRef('');

  // Torrent Recovery tracking refs
  const recoveryAttemptsRef = useRef(0);
  const recoveryTimeRef = useRef(0);
  const lastVideoIdRef = useRef(null);
  const lastExplicitSeekRef = useRef({ time: 0, at: 0 });
  const tvZeroResetCountRef = useRef(0);
  const endedAtRef = useRef(0);
  const loadedSourceKeyRef = useRef('');
  const lastStreamUrlRef = useRef(null);
  const lastNeedsTranscodeRef = useRef(needsTranscode);
  const lastQualityRef = useRef(selectedQuality);
  const lastVcodecRef = useRef(vcodec);
  const lastAcodecRef = useRef(acodec);
  const lastUseEmbedRef = useRef(false);
  const lastHlsEnabledRef = useRef(hlsEnabled);
  const initialRetryCountRef = useRef(0); // limit initial-load retries
  const resumePromptedKeyRef = useRef(null);
  const sourceLoadStartedAtRef = useRef(0);
  // Stream reconnects are cheap (one range request), so give a sleeping/waking
  // free-tier backend several attempts before surfacing an error.
  const MAX_STREAM_RECONNECT_ATTEMPTS = 6;
  const torrentWatchdogRef = useRef(null);
  const wasTorrentReadyRef = useRef(false);
  const bufferingTimerRef = useRef(null);
  const recoveryRetryTimerRef = useRef(null);
  const recoveryListenersRef = useRef(null);
  const isRecoveringRef = useRef(false);
  const lastRecoveryAtRef = useRef(0);
  const stablePlaybackTimerRef = useRef(null);

  const cancelPendingBuffering = () => {
    if (bufferingTimerRef.current) {
      clearTimeout(bufferingTimerRef.current);
      bufferingTimerRef.current = null;
    }
  };

  const clearBuffering = () => {
    cancelPendingBuffering();
    setIsBuffering(false);
  };

  const scheduleBuffering = (video, delayMs = 600) => {
    // Always schedule buffering check - don't return early based on readyState
    // The readyState >= 3 check is done in the timeout callback instead
    cancelPendingBuffering();
    bufferingTimerRef.current = setTimeout(() => {
      const current = videoRef.current;
      bufferingTimerRef.current = null;
      if (!current) {
        setIsBuffering(false);
        return;
      }
      // Show buffering if: seeking, OR readyState < 3, OR no buffered ranges
      const hasBufferedRanges = current.buffered && current.buffered.length > 0;
      const hasValidBuffer = hasBufferedRanges ? current.buffered.end(current.buffered.length - 1) > 0 : false;
      setIsBuffering(current.readyState < 3 || current.seeking || !hasValidBuffer);
    }, delayMs);
  };

  const clearTorrentWatchdog = () => {
    if (torrentWatchdogRef.current) {
      logDebug('[Watchdog] Clearing torrent loading watchdog timer.');
      clearTimeout(torrentWatchdogRef.current);
      torrentWatchdogRef.current = null;
    }
  };

  const clearServerTorrentWatchdog = () => {
    if (serverTorrentWatchdogIntervalRef.current) {
      logDebug('[Watchdog] Clearing server torrent watchdog interval.');
      clearInterval(serverTorrentWatchdogIntervalRef.current);
      serverTorrentWatchdogIntervalRef.current = null;
    }
    serverTorrentWatchdogStateRef.current = null;
  };

  useEffect(() => {
    if (mediaDuration > 0) {
      logDebug(`[Player] mediaDuration resolved to ${mediaDuration}s. Clearing watchdog.`);
      clearTorrentWatchdog();
    }
  }, [mediaDuration]);

  const clearTorrentRecoveryRetry = () => {
    if (recoveryRetryTimerRef.current) {
      clearTimeout(recoveryRetryTimerRef.current);
      recoveryRetryTimerRef.current = null;
    }
    const listeners = recoveryListenersRef.current;
    if (listeners) {
      try { listeners.video.removeEventListener('loadedmetadata', listeners.onLoadedMetadata); } catch (e) {}
      recoveryListenersRef.current = null;
    }
  };

  // Take the <video> element fully out of playback and drop any HLS session.
  // Used when the user signs out, switches accounts, or clears the stream:
  // the previous account's media must stop immediately instead of continuing
  // underneath the idle/auth UI.
  const teardownPlayback = (reason = 'reset') => {
    logDebug(`[Player] Tearing down playback (${reason}).`);
    clearTorrentWatchdog();
    clearServerTorrentWatchdog();
    clearBuffering();
    clearTorrentRecoveryRetry();
    if (stablePlaybackTimerRef.current) {
      clearTimeout(stablePlaybackTimerRef.current);
      stablePlaybackTimerRef.current = null;
    }
    if (autoplayTimerRef.current) {
      clearTimeout(autoplayTimerRef.current);
      autoplayTimerRef.current = null;
    }
    if (autoplayListenerRef.current) {
      const v = videoRef.current;
      if (v) {
        try { v.removeEventListener('canplay', autoplayListenerRef.current); } catch (e) { /* ignore */ }
      }
      autoplayListenerRef.current = null;
    }
    pendingAutoplaySrcRef.current = '';
    pendingSeekRef.current = null;
    isLoadingSourceRef.current = false;
    isSeekingRef.current = false;
    if (hlsRef.current) {
      try { hlsRef.current.destroy(); } catch (e) { /* ignore */ }
      hlsRef.current = null;
    }
    hlsActiveRef.current = false;
    setHlsActive(false);

    const video = videoRef.current;
    if (video) {
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch (e) { /* ignore */ }
    }

    // Reset every "same stream" memo so the same torrent can be replayed by
    // the next account without the source-loading effect short-circuiting.
    lastVideoIdRef.current = null;
    lastStreamUrlRef.current = null;
    loadedSourceKeyRef.current = '';
    lastEffectiveTranscodeRef.current = false;
    wasTorrentReadyRef.current = false;
    recoveryAttemptsRef.current = 0;
    recoveryTimeRef.current = 0;
    endedAtRef.current = 0;
    isRecoveringRef.current = false;

    setAttachedMediaSrc('');
    setVideoReadyState(0);
    setIsPlaying(false);
    setIsBuffering(false);
    setBufferPercent(0);
    setLoaderMessage('');
    setTorrentReady(false);
    setShowPlaceholder(true);
  };

  // Update the media-state mirror whenever the browser reports progress.
  const syncMediaSnapshot = () => {
    const video = videoRef.current;
    if (!video) return;
    setAttachedMediaSrc(video.currentSrc || '');
    setVideoReadyState(video.readyState || 0);
  };

  // Any auth/session transition (logout, expired session, switching account)
  // must release the current stream before the next account's data is loaded.
  const sessionKey = `${session?.username || ''}::${session?.token || ''}`;
  const sessionKeyRef = useRef(sessionKey);
  useEffect(() => {
    if (sessionKeyRef.current === sessionKey) return;
    sessionKeyRef.current = sessionKey;
    teardownPlayback('session changed');
  }, [sessionKey]);

  const giveUpTorrentRecovery = () => {
    clearTorrentRecoveryRetry();
    isRecoveringRef.current = false;
    setIsBuffering(false);
    addToast('Torrent stream could not reconnect. Try again or pick another file.', 'error');
    setVideoError({ type: 'generic', message: 'Torrent stream could not reconnect after multiple attempts.' });
  };

  // Reload the torrent stream at the exact playback position instead of just
  // re-processing the torrent metadata. This is what actually re-issues the
  // range request: after a backend restart/502 the server re-adds the torrent,
  // and after a decode error the media element gets a fresh pipeline.
  const recoverTorrentPlayback = (targetTime, reason = 'Torrent stream interrupted.') => {
    const video = videoRef.current;
    if (!video || !currentVideo) return;

    // HLS already exposes a normal VOD timeline. Resume in place; rewriting the
    // src would detach MediaSource (hls.js uses a blob: URL) and break playback.
    if (hlsActiveRef.current) {
      try {
        if (hlsRef.current) hlsRef.current.startLoad();
        if (targetTime > 0) video.currentTime = targetTime;
        video.play().catch((err) => logDebug(`[HLS Recovery] play blocked: ${err.message}`));
      } catch (e) { /* ignore */ }
      recoveryTimeRef.current = 0;
      endedAtRef.current = 0;
      loadedSourceKeyRef.current = '';
      isRecoveringRef.current = false;
      setIsBuffering(false);
      setLoaderMessage('Buffering stream...');
      return;
    }

    // Coalesce bursts of error/retry events into a single attempt.
    if (isRecoveringRef.current && Date.now() - lastRecoveryAtRef.current < 1500) return;
    lastRecoveryAtRef.current = Date.now();

    const attempt = recoveryAttemptsRef.current + 1;
    if (attempt > MAX_STREAM_RECONNECT_ATTEMPTS) {
      logDebug(`[Recovery] Giving up after ${MAX_STREAM_RECONNECT_ATTEMPTS} attempts.`);
      giveUpTorrentRecovery();
      return;
    }

    recoveryAttemptsRef.current = attempt;
    // After video.load() currentTime is 0, so remember the wanted position.
    const remembered = recoveryTimeRef.current > 0 ? recoveryTimeRef.current : 0;
    const target = targetTime > 0 ? targetTime : (remembered > 0 ? remembered : Math.max(0, video.currentTime || 0));
    recoveryTimeRef.current = target;
    isRecoveringRef.current = true;

    logDebug(`[Recovery] ${reason} Attempt ${attempt}/${MAX_STREAM_RECONNECT_ATTEMPTS} at ${formatTime(target)}...`);
    setIsBuffering(true);
    setLoaderMessage(`Reconnecting to torrent stream... (attempt ${attempt})`);
    setVideoError(null);
    clearTorrentRecoveryRetry();

    if (isTranscodedPlayback(video)) {
      // A transcode seek rebuilds the URL with a fresh start offset.
      debounceSeekTranscoded(target);
      recoveryRetryTimerRef.current = setTimeout(() => {
        if (isRecoveringRef.current) recoverTorrentPlayback(recoveryTimeRef.current, 'Transcoded stream still not ready.');
      }, 25000);
      return;
    }

    const onLoadedMetadata = () => {
      const v = videoRef.current;
      if (!v) return;
      try {
        const duration = isFinite(v.duration) && v.duration > 0 ? v.duration : mediaDuration;
        const seekTo = duration > 0 ? Math.min(target, Math.max(0, duration - 0.25)) : target;
        if (seekTo > 0) v.currentTime = seekTo;
      } catch (e) {}
      v.play().catch((err) => logDebug(`[Recovery] Resume play blocked: ${err.message}`));
    };
    video.addEventListener('loadedmetadata', onLoadedMetadata, { once: true });
    recoveryListenersRef.current = { video, onLoadedMetadata };

    // Cache-bust so neither the HTTP cache nor the service-worker range cache
    // can replay a previously failed or short range response.
    const src = video.src || '';
    // Blob sources (browser-P2P playback) must not be rewritten with a query.
    if (src && !src.startsWith('blob:')) {
      const busted = /([?&])_rs=\d+/.test(src)
        ? src.replace(/([?&])_rs=\d+/, `$1_rs=${Date.now()}`)
        : `${src}${src.includes('?') ? '&' : '?'}_rs=${Date.now()}`;
      logDebug(`[Recovery] Reloading stream source (attempt ${attempt})...`);
      video.src = busted;
    }
    video.load();

    recoveryRetryTimerRef.current = setTimeout(() => {
      const v = videoRef.current;
      if (!v || !isRecoveringRef.current) return;
      if (!v.paused && !v.error && v.readyState >= 3) {
        logDebug('[Recovery] Stream recovered.');
        isRecoveringRef.current = false;
        return;
      }
      recoverTorrentPlayback(recoveryTimeRef.current, 'Stream did not recover in time.');
    }, 20000);
  };

  const switchTorrentRecovery = (reason, toastMessage = 'Torrent stream buffering stalled.', forceRetry = false) => {
    logDebug(reason);
    addToast(toastMessage, 'warning');
    setLoaderMessage('Buffering stream (searching for peers)...');
    clearTorrentWatchdog();
    clearServerTorrentWatchdog();

    const video = videoRef.current;
    const serverLostTorrent = serverTorrentWatchdogStateRef.current?.lastHttpStatus === 404;
    if (forceRetry || (video && video.error) || serverLostTorrent) {
      const currentTime = video
        ? (isTranscodedPlayback(video) ? transcodeStartTime + (video.currentTime || 0) : (video.currentTime || 0))
        : 0;
      recoverTorrentPlayback(currentTime, reason);
    }
  };

  const isTorrent = currentVideo?.service === 'torrent' ||
                    currentVideo?.streamUrl?.includes('/api/torrent/stream') ||
                    currentVideo?.streamUrl?.includes('infoHash=') ||
                    (currentVideo?.id && /^[a-fA-F0-9]{40}$/.test(currentVideo.id));

  // ── Live swarm/cache stats for SERVER streaming mode ─────────────────────
  // Browser P2P pushes its own stats; server mode must poll /api/torrent/status.
  useEffect(() => {
    const isTorrent = currentVideo?.service === 'torrent';
    const isServer = torrentPlayerMode === 'server';
    const infoHash = currentVideo?.id ? String(currentVideo.id).toLowerCase() : '';
    if (!isTorrent || !isServer || !infoHash || typeof onTorrentStats !== 'function') return;

    let cancelled = false;

    const pushStats = async () => {
      try {
        const res = await fetch(`${apiBaseUrl}/api/torrent/status?infoHash=${encodeURIComponent(infoHash)}`);
        if (!res.ok) return; // 202/404 while adding, 4xx/5xx, etc.
        const status = await res.json();
        if (cancelled) return;

        const downloadSpeed = Number(status.downloadSpeed || 0);
        const uploadSpeed = Number(status.uploadSpeed || 0);
        const numPeers = Number(status.numPeers || 0);
        const numSeeds = Number(status.numSeeds ?? status.numSeeders ?? 0);
        const numLeechers = Number(status.numLeechers ?? Math.max(0, numPeers - numSeeds));
        const downloaded = Number(status.downloaded || 0);
        const uploaded = Number(status.uploaded || 0);
        const length = Number(status.length || 0);
        const progress = Number(status.progress || 0);

        onTorrentStats({
          name: status.name || currentVideo?.name || currentVideo?.title || 'Torrent file',
          // back-compat aliases
          speed: downloadSpeed,
          peers: numPeers,
          progress,
          // full tracking
          downloadSpeed,
          uploadSpeed,
          downloadSpeedMbps: status.downloadSpeedMbps ?? +(downloadSpeed * 8 / 1e6).toFixed(3),
          uploadSpeedMbps: status.uploadSpeedMbps ?? +(uploadSpeed * 8 / 1e6).toFixed(3),
          numPeers,
          numSeeds,
          numSeeders: numSeeds,
          numLeechers,
          downloaded,
          uploaded,
          length,
          pieceCount: status.pieceCount || 0,
          piecesDownloaded: status.piecesDownloaded || 0,
          pieceMap: Array.isArray(status.pieceMap) ? status.pieceMap : []
        });
      } catch (e) { /* transient poll errors are harmless */ }
    };

    pushStats();
    const pollId = setInterval(pushStats, 1500);
    return () => { cancelled = true; clearInterval(pollId); };
  }, [currentVideo?.id, currentVideo?.service, currentVideo?.name, currentVideo?.title, torrentPlayerMode, apiBaseUrl, onTorrentStats]);

  // Poll torrent status until metadata/pieces are ready (for server-mode torrents)
  useEffect(() => {
    const isServerTorrent = currentVideo?.service === 'torrent' && torrentPlayerMode === 'server';
    const infoHash = currentVideo?.id ? String(currentVideo.id).toLowerCase() : '';
    if (!isServerTorrent || !infoHash || !apiBaseUrl) return;

    setForceServerTranscode(false);
    // /api/torrent/info already resolved cached metadata & queued addTorrent,
    // and /api/torrent/stream waits for readiness internally — unblock <video> immediately.
    if (currentVideo?.serverTorrentReady) {
      setTorrentReady(true);
      return;
    }

    let cancelled = false;
    setTorrentReady(false);

    const pollTorrentReady = async () => {
      const maxWait = 90000; // 90 seconds max wait for cold swarms
      const startTime = Date.now();

      while (!cancelled && Date.now() - startTime < maxWait) {
        try {
          const res = await fetch(`${apiBaseUrl}/api/torrent/status?infoHash=${encodeURIComponent(infoHash)}&ensure=1`);
          if (res.status === 503) {
            const errData = await res.json().catch(() => null);
            if (errData?.offline || errData?.layer === 'torrent') {
              logDebug(`[Player] Torrent engine offline (503). Stopping readiness poll: ${errData?.error || 'unreachable'}`);
              if (!cancelled) {
                setIsBuffering(false);
                setLoaderMessage(errData?.error || 'Torrent server is unreachable (laptop/VM off).');
                addToast(errData?.error || 'Torrent server is unreachable (laptop/VM off).', 'error');
              }
              return;
            }
          }
          if (res.ok) {
            const status = await res.json();
            // As soon as torrent metadata is ready (pieceCount > 0), unblock the
            // <video> element so its range request drives WebTorrent piece selection.
            if (status.pieceCount && status.pieceCount > 0) {
              logDebug(`[Player] Torrent metadata ready (${status.pieceCount} pieces, ${status.piecesDownloaded || 0} cached, ${status.numPeers || 0} peers)`);
              setTorrentReady(true);
              return;
            }
            logDebug(`[Player] Torrent not ready yet: ${JSON.stringify(status).slice(0, 100)}`);
          }
        } catch (e) {
          // Ignore fetch errors, retry
        }
        if (!cancelled) await new Promise(r => setTimeout(r, 1500));
      }
      if (!cancelled) {
        // Still allow the stream URL to try adding/connecting rather than deadlocking.
        logDebug('[Player] Torrent metadata readiness wait elapsed; allowing stream request to drive peer discovery.');
        setTorrentReady(true);
      }
    };

    pollTorrentReady();
    return () => { cancelled = true; };
  }, [currentVideo?.id, currentVideo?.torrentFileIndex, currentVideo?.service, torrentPlayerMode, apiBaseUrl]);

  const getTorrentTranscodeDecision = (videoEl) => {
    const nativeContainerOk = !isNonNativeFormat(currentVideo?.title);
    const knownNativeVideo = vcodec && ['h264', 'vp8', 'vp9', 'av1'].includes(vcodec.toLowerCase());
    const knownNativeAudio = acodec && ['aac', 'mp3', 'opus', 'vorbis'].includes(acodec.toLowerCase());
    const confirmedNativeMp4 = Boolean(nativeContainerOk && knownNativeVideo && knownNativeAudio && !needsTranscode);
    const errMsg = String(videoEl?.error?.message || '');
    const isReadError = /PIPELINE_ERROR_READ|data source error/i.test(errMsg);
    const isDecodeError = Number(videoEl?.error?.code) === 3;
    return {
      confirmedNativeMp4,
      errMsg,
      isReadError,
      isDecodeError,
      shouldPromote: isDecodeError || (!confirmedNativeMp4 && !isReadError)
    };
  };

  // When torrent pieces become available, check for a saved resume position.
  // Without this, checkForResumeProgress() is never reached for magnet-link
  // torrents because the main player effect returns early while torrentReady
  // is false, and torrentReady is not in that effect's dependencies.
  useEffect(() => {
    if (!torrentReady || !currentVideo) return;
    checkForResumeProgress(currentVideo.id);
  }, [torrentReady, currentVideo?.id, historyList]);

  useEffect(() => {
    const isServerTorrentBuffering =
      currentVideo?.service === 'torrent' &&
      torrentPlayerMode === 'server' &&
      isBuffering &&
      !isPlaying;

    if (!isServerTorrentBuffering) {
      clearServerTorrentWatchdog();
      return;
    }

    if (!serverTorrentWatchdogStateRef.current || serverTorrentWatchdogStateRef.current.infoHash !== currentVideo.id) {
      serverTorrentWatchdogStateRef.current = {
        infoHash: currentVideo.id,
        lastHealthyAt: Date.now(),
        lastDownloaded: 0,
        lastProgress: 0,
        hasHadSuccessfulPoll: false
      };
    }

    const pollStatus = async () => {
      const state = serverTorrentWatchdogStateRef.current;
      if (!state || state.infoHash !== currentVideo.id || state.offlineStopped) return;

      try {
        const res = await fetch(`${apiBaseUrl}/api/torrent/status?infoHash=${encodeURIComponent(currentVideo.id)}`);
        if (res.status === 503) {
          const errData = await res.json().catch(() => null);
          if (errData?.offline || errData?.layer === 'torrent') {
            state.lastHttpStatus = 503;
            state.offlineStopped = true;
            if (!state.offlineToasted) {
              state.offlineToasted = true;
              logDebug(`[Watchdog] Torrent backend offline (503): ${errData?.error || 'unreachable'}`);
              addToast(errData?.error || 'Torrent server is unreachable (laptop/VM off).', 'error');
            }
            setIsBuffering(false);
            return;
          }
        }
        if (res.status === 404) {
          state.lastHttpStatus = 404;
          // Only count 404 as failure if we've had a successful poll before.
          // During initial "adding" phase, 404 is expected (torrent in pendingTorrentAdds, not activeTorrents).
          if (state.hasHadSuccessfulPoll) {
            state.notFoundCount = (state.notFoundCount || 0) + 1;
            // The backend lost the torrent (e.g. the backend restarted). Two missed
            // polls mean it is not just a metadata resolution in progress, so
            // reload the stream: that request re-adds the torrent server-side.
            if (state.notFoundCount >= 2) {
              state.notFoundCount = 0;
              switchTorrentRecovery(
                '[Watchdog] Server no longer has this torrent (404). Reconnecting...',
                'Reconnecting to torrent server...',
                true
              );
            }
          } else {
            // Still in adding phase - 404 is expected, don't count as failure
            logDebug('[Watchdog] Torrent not yet active (404 during adding phase)');
          }
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        const status = await res.json();
        state.lastHttpStatus = res.status;
        state.notFoundCount = 0;
        // Handle "adding" status (202) - torrent is being added, not ready yet
        if (status.status === 'adding') {
          logDebug('[Watchdog] Torrent still adding metadata...');
          return;
        }
        // Mark that we've had at least one successful poll
        if (status.pieceCount && status.pieceCount > 0) {
          state.hasHadSuccessfulPoll = true;
        }
        const downloaded = Number(status.downloaded || 0);
        const progress = Number(status.progress || 0);
        const downloadSpeed = Number(status.downloadSpeed || 0);
        const numPeers = Number(status.numPeers || 0);

        const downloadedDelta = downloaded - state.lastDownloaded;
        const progressDelta = progress - state.lastProgress;
        // More lenient progress check: if we have peers, the torrent is active
        // even if speed temporarily drops. Only require meaningful progress if peers=0.
        const hasMeaningfulProgress =
          numPeers > 0 ||
          downloadedDelta > 256 * 1024 ||
          progressDelta > 0.0005 ||
          downloadSpeed > 16 * 1024;

        if (hasMeaningfulProgress) {
          state.lastHealthyAt = Date.now();
        }

        state.lastDownloaded = downloaded;
        state.lastProgress = progress;

        const stalledForMs = Date.now() - state.lastHealthyAt;
        // Increase stall timeout to 3 minutes for slow torrents
        if (stalledForMs >= 45000 && !state.stallToasted) {
          state.stallToasted = true;
          addToast(
            numPeers === 0
              ? 'Server cannot reach torrent peers right now.'
              : 'Torrent stream is slow. Still buffering...',
            'warning'
          );
        }
        // 180s (3 min) before recovery - gives slow torrents time to buffer
        if (stalledForMs >= 180000) {
          state.stallToasted = false;
          switchTorrentRecovery(
            `[Watchdog] Server torrent stalled for ${Math.round(stalledForMs / 1000)}s (peers=${numPeers}, speed=${downloadSpeed}, progress=${progress}).`,
            'Torrent stream stalled. Reconnecting...',
            true
          );
        }
      } catch (err) {
        const stateNow = serverTorrentWatchdogStateRef.current;
        if (!stateNow || stateNow.infoHash !== currentVideo.id) return;
        const stalledForMs = Date.now() - stateNow.lastHealthyAt;
        logDebug(`[Watchdog] Failed to fetch server torrent status: ${err.message}`);
        if (stalledForMs >= 45000) {
          switchTorrentRecovery(
            `[Watchdog] Server torrent status unavailable for ${Math.round(stalledForMs / 1000)}s.`,
            'Torrent status checks stalled.'
          );
        }
      }
    };

    void pollStatus();
    serverTorrentWatchdogIntervalRef.current = setInterval(() => {
      void pollStatus();
    }, 5000);

    return () => {
      clearServerTorrentWatchdog();
    };
  }, [currentVideo, torrentPlayerMode, isBuffering, isPlaying]);

  // Format Helper
  const formatTime = (seconds) => {
    if (isNaN(seconds) || seconds === Infinity) return '00:00';
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    const pad = (n) => String(n).padStart(2, '0');
    return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
  };

  const fetchProbedDurationIfNeeded = async () => {
    if (mediaDuration > 0 || !currentVideo) return;
    const probeKey = `${currentVideo.id}:${currentVideo.torrentFileIndex || 0}`;
    if (probedDurationKeyRef.current === probeKey) return;
    probedDurationKeyRef.current = probeKey;

    let targetUrl = currentVideo.streamUrl;
    if (currentVideo.service === 'torrent') {
      targetUrl = `/api/torrent/stream?infoHash=${encodeURIComponent(currentVideo.id)}&fileIndex=${encodeURIComponent(currentVideo.torrentFileIndex || 0)}`;
    }

    logDebug(`[Player] Runtime probing stream duration: ${targetUrl}`);
    try {
      const probeRes = await fetch(appendHevcQuery(`${apiBaseUrl}/api/probe?url=${encodeURIComponent(targetUrl)}`));
      if (probeRes.ok) {
        const meta = await probeRes.json();
        if (meta.duration && meta.duration > 0) {
          logDebug(`[Player] Runtime probe success: duration=${meta.duration}s`);
          setMediaDuration(meta.duration);
        }
      }
    } catch (err) {
      logDebug(`[Player] Runtime probe failed: ${err.message}`);
    }
  };

  // Auto-probe stream duration in background if mediaDuration is 0
  // For torrents, App.jsx already starts a background probe on load; delay
  // the player fallback slightly so we don't duplicate the request on cold start.
  useEffect(() => {
    if (!currentVideo) {
      probedDurationKeyRef.current = '';
      return;
    }
    if (mediaDuration > 0) return;
    if (currentVideo.service === 'torrent') {
      const t = setTimeout(() => { fetchProbedDurationIfNeeded(); }, 3000);
      return () => clearTimeout(t);
    }
    fetchProbedDurationIfNeeded();
  }, [currentVideo?.id, currentVideo?.torrentFileIndex, mediaDuration]);

  // Single source of truth for "is the <video> currently showing a server
  // transcode?". The probe can report a native codec while the Player still
  // transcodes because of the container (e.g. .mkv), so props alone are not
  // enough — also inspect the actual element source.
  const isTranscodedPlayback = (video = videoRef.current) => {
    // HLS is a full VOD timeline: native currentTime/duration work normally.
    // Treating it as a transcode would offset the clock and force reload-seeks.
    if (hlsActiveRef.current) return false;
    return (
      !!needsTranscode ||
      !!forceServerTranscode ||
      !!(selectedQuality && selectedQuality !== 'original') ||
      transcodeStartTime > 0 ||
      !!(video && video.src && video.src.includes('transcode=true')) ||
      !!(currentVideo?.streamUrl && currentVideo.streamUrl.includes('transcode=true'))
    );
  };

  // Video Actions
  const togglePlay = () => {
    const video = videoRef.current;
    if (!video || (!currentVideo && !video.currentSrc)) return;
    if (video.paused) {
      // Pre-flight check: ensure we have a playable source
      if (!video.currentSrc || video.networkState === HTMLMediaElement.NETWORK_EMPTY) {
        logDebug('[Play Error] Cannot play: no valid source', {
          currentSrc: video.currentSrc,
          networkState: video.networkState,
          readyState: video.readyState,
          error: video.error?.message || video.error?.code,
          src: video.src
        });
        addToast('No playable source available. Reload the stream.', 'error');
        return;
      }
      video.play().catch((err) => {
        // "Play() was interrupted by a call to pause()" is a benign browser
        // race condition from rapid toggle (double‑click space, quick play/pause).
        // Do not surface it to the user — just log and stay quiet.
        if (!err.message.includes('interrupted by a call to pause') && !err.message.includes('interrupted by a new load request')) {
          logDebug(`[Play Error] play() failed: ${err.name} - ${err.message}`, {
            currentSrc: video.currentSrc,
            networkState: video.networkState,
            readyState: video.readyState,
            error: video.error?.message || video.error?.code,
            src: video.src
          });
          // Stop retrying on NotSupportedError — promote only when codec/container genuinely needs server transcode
          if (err.name === 'NotSupportedError') {
            const { confirmedNativeMp4, isReadError, shouldPromote } = getTorrentTranscodeDecision(video);
            if (shouldPromote && isTorrent && torrentPlayerMode === 'server' && !isTranscodedPlayback(video) && !hlsActiveRef.current && !forceServerTranscode) {
              logDebug('[Play Error] NotSupportedError on direct torrent stream — promoting to server transcode.');
              setForceServerTranscode(true);
              setIsBuffering(true);
              setLoaderMessage('Switching to server transcode...');
              return;
            }
            if (isTorrent && torrentPlayerMode === 'server' && (confirmedNativeMp4 || isReadError)) {
              logDebug(`[Play Error] NotSupportedError on native torrent stream (confirmedNativeMp4=${confirmedNativeMp4}, isReadError=${isReadError}) — skipping transcode fallback.`);
              setIsBuffering(false);
              addToast('Torrent stream failed to load yet. Please retry or check server connection.', 'error');
              return;
            }
            logDebug('[Play Error] NotSupportedError — source format not supported by this browser');
            addToast('Video format not supported. Try enabling HLS mode in settings.', 'error');
            return;
          }
          addToast(`Play blocked: ${err.message || 'Check connection/sharing.'}`, 'error');
        }
      });
    } else {
      video.pause();
    }
  };

  // Skip actions
  const skip = (seconds) => {
    const video = videoRef.current;
    if (!video || (!currentVideo && !video.currentSrc)) return;

    if (currentVideo?.service === 'google' && mediaDuration > 0) {
      const seekTime = Math.max(0, Math.min(mediaDuration, video.currentTime + seconds));
      debounceSeekGDrive(seekTime);
    } else {
      const duration = mediaDuration > 0 ? mediaDuration : (isFinite(video.duration) ? video.duration : 0);
      const useTranscode = isTranscodedPlayback(video);
      const currentTime = useTranscode
        ? (transcodeStartTime + video.currentTime)
        : (video.currentTime > 0 ? video.currentTime : (recoveryTimeRef.current || 0));
      const rawTarget = Math.max(0, currentTime + seconds);
      const maxSeek = duration > 10 ? duration - 1 : duration;
      const seekTime = duration > 0 ? Math.min(maxSeek, rawTarget) : rawTarget;

      endedAtRef.current = 0;
      recoveryTimeRef.current = seekTime;
      lastExplicitSeekRef.current = { time: seekTime, at: Date.now() };
      tvZeroResetCountRef.current = 0;

      if (useTranscode) {
        debounceSeekTranscoded(seekTime);
      } else {
        if (currentVideo?.service === 'torrent' && apiBaseUrl && currentVideo?.id && duration > 0) {
          const idx = currentVideo.torrentFileIndex || 0;
          fetch(`${apiBaseUrl}/api/torrent/prefetch?infoHash=${encodeURIComponent(currentVideo.id)}&fileIndex=${encodeURIComponent(idx)}&time=${seekTime.toFixed(1)}&duration=${duration.toFixed(1)}`).catch(() => {});
        }
        video.currentTime = seekTime;
      }
    }
  };

  // Seek Google Drive
  const seekGDriveStream = (seconds) => {
    if (!currentVideo || currentVideo.service !== 'google') return;
    logDebug(`[GDrive] Seeking to: ${formatTime(seconds)}`);
    setIsBuffering(true);
    setLoaderMessage('Seeking Google Drive stream...');

    const video = videoRef.current;
    if (!video) return;
    if (!video.currentSrc) {
      video.src = currentVideo.streamUrl.startsWith('http://') || currentVideo.streamUrl.startsWith('https://') ? currentVideo.streamUrl : `${apiBaseUrl}${currentVideo.streamUrl}`;
      video.load();
    }

    video.currentTime = seconds;
    video.play()
      .then(() => logDebug('[GDrive] Resumed after seek.'))
      .catch((err) => logDebug(`[GDrive] Seek play blocked: ${err.message}`));
  };

  // Seek Transcoded stream (by appending the start parameter and reloading src)
  const seekTranscodedStream = (seconds, qualityOverride = null) => {
    const video = videoRef.current;
    if (!video || !currentVideo) return;

    const quality = qualityOverride || selectedQuality;
    endedAtRef.current = 0;
    // Clamp below total duration so FFmpeg never spawns with -ss equal to EOF
    // and exits immediately with a 0.5s trailing fragment.
    const clampedSeconds = !Number.isFinite(seconds)
      ? 0
      : (mediaDuration > 10 ? Math.min(seconds, Math.max(0, mediaDuration - 5)) : seconds);
    // Quantize to whole seconds so seeking back to the same position reuses
    // the transcode the server already produced instead of spawning FFmpeg
    // again (the cache key includes the exact start value).
    const seekStart = Math.max(0, Math.floor(clampedSeconds));
    logDebug(`[Transcode] Seeking to: ${formatTime(clampedSeconds)} (start ${seekStart}) at quality ${quality}`);
    setIsBuffering(true);
    setLoaderMessage('Seeking transcoded stream...');
    // Coalesce rapid seeks: if a load/seek is in flight, remember the latest target
    // and execute it immediately when the current load finishes.
    if (isLoadingSourceRef.current || isSeekingRef.current) {
      pendingSeekRef.current = { seconds, qualityOverride };
      logDebug(`[Transcode] Queuing seek to ${formatTime(seconds)} while previous load finishes.`);
      return;
    }
    pendingSeekRef.current = null;
    isLoadingSourceRef.current = true;
    isSeekingRef.current = true;

    const releaseSourceLoad = () => {
      video.removeEventListener('loadedmetadata', releaseSourceLoad);
      video.removeEventListener('error', releaseSourceLoad);
      if (sourceLoadTimeoutRef.current) {
        clearTimeout(sourceLoadTimeoutRef.current);
        sourceLoadTimeoutRef.current = null;
      }
      isLoadingSourceRef.current = false;
      isSeekingRef.current = false;
      const queued = pendingSeekRef.current;
      if (queued) {
        pendingSeekRef.current = null;
        setTimeout(() => {
          seekTranscodedStream(queued.seconds, queued.qualityOverride);
        }, 0);
      }
    };
    video.addEventListener('loadedmetadata', releaseSourceLoad, { once: true });
    video.addEventListener('error', releaseSourceLoad, { once: true });
    sourceLoadTimeoutRef.current = setTimeout(releaseSourceLoad, 15000);

    setTranscodeStartTime(seekStart);

    // Reconstruct the URL with the start parameter
    let rawUrl = currentVideo.rawStreamUrl || currentVideo.streamUrl;

    // Extract inner URL if rawUrl is already a transcoded stream wrapper to prevent recursive transcoding
    try {
      if (rawUrl && (rawUrl.includes('/api/stream?url=') || rawUrl.includes('/api/stream?'))) {
        const parsed = new URL(rawUrl, window.location.origin);
        if (parsed.pathname === '/api/stream' && parsed.searchParams.has('url')) {
          const inner = parsed.searchParams.get('url');
          if (inner) {
            rawUrl = inner;
          }
        }
      }
    } catch (e) {
      // ignore
    }

    let newSrc = '';
    const qualityParam = quality && quality !== 'original' ? `&quality=${quality}` : '';

    if (currentVideo.service === 'torrent' || (rawUrl && rawUrl.includes('/api/torrent/stream'))) {
      let infoHash = currentVideo.id;
      let fileIndex = currentVideo.torrentFileIndex || 0;
      
      try {
        const parsedTorrentUrl = new URL(rawUrl, window.location.origin);
        if (parsedTorrentUrl.searchParams.has('infoHash')) {
          infoHash = parsedTorrentUrl.searchParams.get('infoHash');
        }
        if (parsedTorrentUrl.searchParams.has('fileIndex')) {
          fileIndex = parsedTorrentUrl.searchParams.get('fileIndex');
        }
      } catch (e) {}

      const target = `/api/torrent/stream?infoHash=${encodeURIComponent(infoHash)}&fileIndex=${encodeURIComponent(fileIndex)}`;
      newSrc = `/api/stream?url=${encodeURIComponent(target)}&transcode=true&vcodec=${encodeURIComponent(vcodec)}&acodec=${encodeURIComponent(acodec)}${qualityParam}&start=${seekStart}`;
    } else {
      newSrc = `/api/stream?url=${encodeURIComponent(rawUrl)}&transcode=true&vcodec=${encodeURIComponent(vcodec)}&acodec=${encodeURIComponent(acodec)}${qualityParam}&start=${seekStart}`;
    }

    video.src = newSrc.startsWith('http://') || newSrc.startsWith('https://') ? newSrc : `${apiBaseUrl}${newSrc}`;
    video.load();
    // Wait for browser to prepare the new source before playing (avoids
    // "play() interrupted by new load request" and pause() interruption during seeks)
    seekPlayTimeoutRef.current = setTimeout(() => {
      video.play()
        .then(() => logDebug('[Transcode] Resumed stream after seek.'))
        .catch((err) => {
          if (!err.message.includes('interrupted')) {
            logDebug(`[Transcode] Seek play blocked: ${err.message}`);
          }
        });
      isSeekingRef.current = false;
      seekPlayTimeoutRef.current = null;
    }, 300);
  };

  // Debounced Seek wrappers to prevent server-side FFmpeg process thrashing
  const debounceSeekTranscoded = (seconds, qualityOverride = null) => {
    if (seekTimeoutRef.current) clearTimeout(seekTimeoutRef.current);
    setIsBuffering(true);
    setLoaderMessage('Preparing seek stream...');
    seekTimeoutRef.current = setTimeout(() => {
      seekTranscodedStream(seconds, qualityOverride);
    }, 400);
  };

  const debounceSeekGDrive = (seconds) => {
    if (seekTimeoutRef.current) clearTimeout(seekTimeoutRef.current);
    setIsBuffering(true);
    setLoaderMessage('Preparing seek stream...');
    seekTimeoutRef.current = setTimeout(() => {
      seekGDriveStream(seconds);
    }, 400);
  };

  // Expose seeking to window for Playwright/Headful test automation
  if (typeof window !== 'undefined') {
    window.seekTranscodedStreamForTesting = debounceSeekTranscoded;
  }

  // Resume playback check
  const checkForResumeProgress = (id) => {
    const resumeKey = `${id}:${currentVideo?.torrentFileIndex ?? ''}:${currentVideo?.streamUrl ?? ''}`;
    if (resumePromptedKeyRef.current === resumeKey) return;

    const livePos = Number(videoRef.current?.currentTime || 0) + Number(transcodeStartTime || 0);
    if (livePos > 15) {
      resumePromptedKeyRef.current = resumeKey;
      return;
    }

    const directTime = Number(currentVideo?.currentTime || 0);
    const directDuration = Number(currentVideo?.duration || 0);
    const item = historyList.find(x => x.id === id);
    const time = directTime > 0 ? directTime : Number(item?.currentTime || 0);
    const itemDuration = Number(item?.duration || 0);
    const videoDur = isFinite(videoRef.current?.duration) ? Number(videoRef.current.duration) : 0;
    const duration = directDuration > 0
      ? directDuration
      : (itemDuration > 0 ? itemDuration : (mediaDuration > 0 ? mediaDuration : videoDur));

    // Wait until duration is known before marking this video checked, so
    // opening a saved title on TV doesn't permanently suppress the Resume prompt.
    if (duration <= 0) return;
    resumePromptedKeyRef.current = resumeKey;

    if (time > 15 && time < duration * 0.95) {
      setResumeTime(time);
      setShowResumePrompt(true);
      if (currentVideo?.service === 'torrent' && apiBaseUrl && id) {
        const idx = currentVideo.torrentFileIndex || 0;
        const prefetchUrl = `${apiBaseUrl}/api/torrent/prefetch?infoHash=${encodeURIComponent(id)}&fileIndex=${encodeURIComponent(idx)}&time=${time.toFixed(1)}&duration=${duration.toFixed(1)}`;
        fetch(prefetchUrl).catch(() => {});
      }
      if (resumeTimeoutRef.current) clearTimeout(resumeTimeoutRef.current);
      resumeTimeoutRef.current = setTimeout(() => {
        setShowResumePrompt(false);
        setResumeTime(0);
      }, 10000);
    }
  };

  const handleResumePlayback = (confirm) => {
    setShowResumePrompt(false);
    if (resumeTimeoutRef.current) clearTimeout(resumeTimeoutRef.current);
    if (confirm && resumeTime > 0) {
      logDebug(`Resuming playback from: ${formatTime(resumeTime)}`);
      if (currentVideo?.service === 'google') {
        debounceSeekGDrive(resumeTime);
      } else if (isTranscodedPlayback()) {
        debounceSeekTranscoded(resumeTime);
      } else {
        const video = videoRef.current;
        if (video) {
          recoveryTimeRef.current = resumeTime;
          lastExplicitSeekRef.current = { time: resumeTime, at: Date.now() };
          tvZeroResetCountRef.current = 0;
          video.currentTime = resumeTime;
        }
      }
    }
    setResumeTime(0);
  };

  const isSafeTrackablePosition = (pos, duration) => {
    if (!Number.isFinite(pos) || pos <= 3) return false;
    if (!Number.isFinite(duration) || duration <= 0) return true;
    const prev = recoveryTimeRef.current;
    const recentExplicitSeek = Date.now() - lastExplicitSeekRef.current.at < 4500 &&
      lastExplicitSeekRef.current.time >= duration - 15;
    // Reject bogus mid-playback jumps straight to duration/EOF (common when a TV
    // hardware pipeline hits end-of-chunk on a byte-ranged MP4).
    if (duration > 60 && pos >= duration - 10 && !recentExplicitSeek) {
      if (prev > 20 && prev < duration - 60) return false;
      return false;
    }
    return true;
  };

  // Detect and recover from Smart TV <video> silently resetting currentTime to 00:00
  const checkTvZeroReset = (video) => {
    if (!video || isRecoveringRef.current || isTranscodedPlayback(video)) return false;
    if (video.ended || Date.now() - endedAtRef.current < 5000) return false;
    const displayTime = Number(video.currentTime || 0);
    const duration = mediaDuration > 0 ? mediaDuration : (isFinite(video.duration) ? video.duration : 0);
    if (isNaN(displayTime) || isNaN(duration) || duration <= 0) return false;

    const prev = recoveryTimeRef.current;
    const sinceExplicitSeek = Date.now() - lastExplicitSeekRef.current.at;

    // Catch premature jump straight to EOF (`duration`) during mid-movie playback.
    if (duration > 60 && displayTime >= duration - 10 && prev > 20 && prev < duration - 60 && (sinceExplicitSeek > 4500 || lastExplicitSeekRef.current.time < duration - 15)) {
      logDebug(`[Player] Premature jump to EOF (${displayTime.toFixed(1)}s) from ${prev.toFixed(1)}s — recovering position.`);
      tvZeroResetCountRef.current += 1;
      if (!isTvBrowser && tvZeroResetCountRef.current <= 1) {
        video.currentTime = prev;
        return true;
      }
      tvZeroResetCountRef.current = 0;
      setForceServerTranscode(true);
      return true;
    }

    if (prev > 20 && (duration <= 0 || prev < duration - 15) && displayTime < 3) {
      if (sinceExplicitSeek > 4000 || lastExplicitSeekRef.current.time > 20) {
        tvZeroResetCountRef.current += 1;
        if (!isTvBrowser && tvZeroResetCountRef.current <= 1) {
          logDebug(`[Player] Unexpected reset to ${displayTime.toFixed(1)}s from ${prev.toFixed(1)}s — restoring position`);
          video.currentTime = prev;
          return true;
        }
        logDebug(`[Player] Unexpected reset to 00:00 on direct MP4 — switching to server transcode at ${prev.toFixed(1)}s`);
        tvZeroResetCountRef.current = 0;
        setForceServerTranscode(true);
        return true;
      }
    }

    if (isSafeTrackablePosition(displayTime, duration)) {
      recoveryTimeRef.current = displayTime;
    }
    return false;
  };

  // Sync playback progress
  const syncPlaybackProgress = async () => {
    const video = videoRef.current;
    if (!video || !currentVideo || !session.token) return;

    if (checkTvZeroReset(video)) return;

    const useTranscode = isTranscodedPlayback(video);
    let displayTime = video.currentTime;
    if (useTranscode) {
      displayTime = transcodeStartTime + video.currentTime;
    }

    const duration = mediaDuration > 0 ? mediaDuration : video.duration;

    if (isNaN(displayTime) || isNaN(duration) || duration <= 0) return;

    const clampedDisplayTime = Math.min(displayTime, duration);
    const prev = recoveryTimeRef.current;
    const sinceExplicitSeek = Date.now() - lastExplicitSeekRef.current.at;
    // Never overwrite watch history with a bogus EOF jump or >duration FFmpeg tail.
    if (!useTranscode && duration > 60 && clampedDisplayTime >= duration - 10 && prev > 20 && prev < duration - 60 && sinceExplicitSeek > 4500) {
      return;
    }

    if (!isRecoveringRef.current && isSafeTrackablePosition(clampedDisplayTime, duration)) {
      recoveryTimeRef.current = clampedDisplayTime;
    }

    try {
      if (onSyncProgress) {
        onSyncProgress(currentVideo.id, clampedDisplayTime, duration);
      }
    } catch (e) {
      console.error('Failed to sync progress:', e);
    }
  };

  useEffect(() => {
    if (!currentVideo || !sourceLoadStartedAtRef.current) return;
    if (Date.now() - sourceLoadStartedAtRef.current > 8000) return;

    const video = videoRef.current;
    if (video && video.currentTime > 3) return;
    checkForResumeProgress(currentVideo.id);
  }, [historyList, currentVideo?.id, currentVideo?.streamUrl, currentVideo?.currentTime, currentVideo?.duration]);

  // Ambient cinema glow drawing
  const updateAmbientGlow = () => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || video.paused || video.ended || video.readyState < 2 || video.videoWidth === 0) return;

    try {
      const ctx = canvas.getContext('2d', { alpha: false });
      if (canvas.width !== 16 || canvas.height !== 9) {
        canvas.width = 16;
        canvas.height = 9;
      }
      ctx.drawImage(video, 0, 0, 16, 9);
    } catch (e) {
      // Ignore cross-origin canvas errors
    }
  };

  // Fake Waveform Visualizer for Audio / Buffering State
  const drawWaveformVisualizer = () => {
    if (disableFx) return;
    const canvas = visualizerRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let width = canvas.width;
    let height = canvas.height;
    if (canvas.clientWidth !== width || canvas.clientHeight !== height) {
      canvas.width = canvas.clientWidth;
      canvas.height = canvas.clientHeight;
      width = canvas.width;
      height = canvas.height;
    }

    ctx.clearRect(0, 0, width, height);
    
    // Draw neon waveforms
    ctx.strokeStyle = 'rgba(99, 102, 241, 0.7)';
    ctx.lineWidth = 2;
    ctx.shadowBlur = 8;
    ctx.shadowColor = 'rgba(99, 102, 241, 0.5)';
    
    ctx.beginPath();
    const sliceWidth = width / 60;
    const time = Date.now() * 0.004;

    for (let i = 0; i < 60; i++) {
      const x = i * sliceWidth + sliceWidth / 2;
      // Generate standard organic looking sound waves using sine frequencies
      const amp = isBuffering ? 10 : 35;
      const wave = Math.sin(i * 0.15 + time) * Math.cos(i * 0.05 - time * 0.5);
      const val = wave * amp;
      
      ctx.moveTo(x, height / 2 - val);
      ctx.lineTo(x, height / 2 + val);
    }
    ctx.stroke();

    visualizerAnimRef.current = requestAnimationFrame(drawWaveformVisualizer);
  };

  // Event handlers
  const handlePlay = () => {
    setIsPlaying(true);
    syncMediaSnapshot();
    clearBuffering();
    // Reset loader message so stale 'Seeking...' text never lingers after seek completes
    setLoaderMessage('Buffering stream...');
    
    if (mediaDuration === 0) {
      fetchProbedDurationIfNeeded();
    }

    // Progress syncing
    if (syncIntervalRef.current) clearInterval(syncIntervalRef.current);
    syncIntervalRef.current = setInterval(syncPlaybackProgress, 5000);

    // Ambient glow
    if (!disableFx) {
      if (ambientIntervalRef.current) clearInterval(ambientIntervalRef.current);
      ambientIntervalRef.current = setInterval(updateAmbientGlow, 100);
    }

    // NOTE: Do not auto-switch quality/transcode here. A transient
    // videoWidth === 0 while the first frame decodes used to force a 720p
    // re-encode of an otherwise playable direct stream, which reloaded the
    // source and stalled playback. Container/codec support is decided
    // authoritatively by /api/probe and isNonNativeFormat().
  };

  const handlePause = () => {
    void syncPlaybackProgress();
    setIsPlaying(false);
    clearBuffering();
    if (syncIntervalRef.current) {
      clearInterval(syncIntervalRef.current);
      syncIntervalRef.current = null;
    }
    if (ambientIntervalRef.current) {
      clearInterval(ambientIntervalRef.current);
      ambientIntervalRef.current = null;
    }
  };

  const handleEnded = () => {
    const video = videoRef.current;
    const duration = mediaDuration > 0 ? mediaDuration : (isFinite(video?.duration) ? video.duration : 0);
    const lastPos = Number(recoveryTimeRef.current || 0);
    const wasPrematureMidMovie =
      isTorrent &&
      !isTranscodedPlayback(video) &&
      duration > 60 &&
      lastPos > 20 &&
      lastPos < duration - 45;

    if (wasPrematureMidMovie) {
      logDebug(`[Playback] Premature ended event mid-movie (pos=${lastPos.toFixed(1)}s / duration=${duration.toFixed(1)}s) — recovering instead of ending.`);
      endedAtRef.current = Date.now();
      if (isTvBrowser) {
        setForceServerTranscode(true);
      } else {
        recoverTorrentPlayback(lastPos, 'Stream ended prematurely mid-playback.');
      }
      return;
    }

    endedAtRef.current = Date.now();
    handlePause();
    recoveryTimeRef.current = 0;
    tvZeroResetCountRef.current = 0;
    if (video) video.currentTime = 0;
  };

  const handleVideoError = async () => {
    const video = videoRef.current;
    if (!video) return;

    // Log exact browser media error code & message for diagnostics.
    logDebug(`[Playback] Video error event: code=${video.error?.code ?? 'none'} message="${video.error?.message || ''}" networkState=${video.networkState} readyState=${video.readyState}`);

    // Ignore aborted loads (often triggered by switching source or seeking)
    if (video.error && video.error.code === 1) {
      logDebug(`[Playback] Load aborted (MEDIA_ERR_ABORTED). Ignoring.`);
      return;
    }

    // If HLS itself fails, drop straight back to the proven progressive
    // pipeline instead of retrying the same playlist.
    if (hlsActiveRef.current) {
      logDebug('[HLS] Media element error; switching to progressive playback.');
      hlsFallbackRef.current = true;
      if (hlsRef.current) {
        try { hlsRef.current.destroy(); } catch (e) { /* ignore */ }
        hlsRef.current = null;
      }
      hlsActiveRef.current = false;
      setHlsActive(false);
      setHlsMode('off');
      setHlsEnabled(false);
      setIsBuffering(true);
      setLoaderMessage('Switching to progressive playback...');
      return;
    }

    // If native direct playback of a torrent fails with:
    // - SRC_NOT_SUPPORTED (4): only promote when container/codecs are NOT confirmed
    //   browser-native (avoids locking into FFmpeg on a transient 202/range error).
    // - DECODE (3): always promote to server transcode (e.g. Apple VideoToolbox
    //   PIPELINE_ERROR_DECODE -12909 after seeking into an H.264 MP4), otherwise
    //   auto-recovery loops reloading the same crashing frame indefinitely.
    const {
      confirmedNativeMp4,
      errMsg,
      isReadError,
      isDecodeError,
      shouldPromote: shouldPromoteTranscode
    } = getTorrentTranscodeDecision(video);

    if (
      isTorrent &&
      torrentPlayerMode === 'server' &&
      video.error &&
      (video.error.code === 3 || video.error.code === 4) &&
      !isTranscodedPlayback(video) &&
      !hlsActiveRef.current &&
      !forceServerTranscode &&
      shouldPromoteTranscode
    ) {
      const dur = mediaDuration > 0 ? mediaDuration : (isFinite(video.duration) ? video.duration : 0);
      const rawPos = Number.isFinite(video.currentTime) && video.currentTime > 1 ? video.currentTime : 0;
      const useStoredPos = recoveryTimeRef.current > 20 && (dur <= 0 || recoveryTimeRef.current < dur - 15) &&
        (rawPos <= 3 || (dur > 60 && rawPos >= dur - 10 && recoveryTimeRef.current < dur - 45));
      const resumePos = useStoredPos ? recoveryTimeRef.current : rawPos;
      if (resumePos > 0) recoveryTimeRef.current = resumePos;
      logDebug(`[Playback] MEDIA_ERR_${video.error.code === 3 ? 'DECODE' : 'SRC_NOT_SUPPORTED'} on direct torrent stream at ${formatTime(resumePos)} — promoting to server transcode.`);
      setForceServerTranscode(true);
      setIsBuffering(true);
      setLoaderMessage('Switching to server transcode...');
      return;
    }

    setIsBuffering(false);

    let displayTime = video.currentTime;
    if (isTranscodedPlayback(video)) {
      displayTime = transcodeStartTime + video.currentTime;
    }

    // Torrent Auto-Recovery vs Initial Load Retry
    if (isTorrent) {
      // While reconnecting we deliberately reloaded at 0 and will seek back to
      // the remembered position on loadedmetadata: never treat that as a fresh
      // initial load or the target position would be lost.
      const isReconnecting = isRecoveringRef.current || recoveryAttemptsRef.current > 0;

      // If it fails at the very start (no peer data yet), retry play (max 5 times)
      // Do NOT call load() - that resets the buffer and interrupts any pending play().
      // Just wait longer for torrent pieces to arrive, then retry play().
      if (!isReconnecting && (isNaN(displayTime) || displayTime <= 10)) {
        if (initialRetryCountRef.current < 5) {
          initialRetryCountRef.current += 1;
          const retryDelay = Math.min(5000 + initialRetryCountRef.current * 2000, 15000);
          logDebug(`[Playback] Initial load buffering. Retry ${initialRetryCountRef.current}/5 in ${retryDelay/1000}s...`);
          setIsBuffering(true);
          setLoaderMessage(`Buffering torrent... (attempt ${initialRetryCountRef.current}/5)`);

          if (seekTimeoutRef.current) clearTimeout(seekTimeoutRef.current);
          seekTimeoutRef.current = setTimeout(() => {
            const v = videoRef.current;
            if (v && currentVideo) {
              logDebug(`[Playback] Retrying play (attempt ${initialRetryCountRef.current})...`);
              if (v.error || v.networkState === HTMLMediaElement.NETWORK_NO_SOURCE || v.readyState === 0) {
                const retrySrc = v.currentSrc || v.src || effectiveStreamUrl;
                if (retrySrc) {
                  v.src = retrySrc;
                  v.load();
                }
              }
              v.play().catch((err) => {
                logDebug(`[Playback] Retry play blocked: ${err.message}`);
              });
            }
          }, retryDelay);
          return;
        } else {
          // Max retries reached - show actionable error
          logDebug('[Playback] Max initial retries reached. Torrent may have no peers or be invalid.');
          if (torrentPlayerMode === 'p2p') {
            if (!isStaticHost) {
              logDebug('[Playback] Switching to Server Stream mode after Browser P2P failed.');
              setTorrentPlayerMode('server');
              addToast('Browser P2P failed to load. Switching to Server Stream mode.', 'warning');
              setLoaderMessage('Switching to server stream...');
              setIsBuffering(true);
              return;
            } else {
              logDebug('[Playback] Browser P2P failed on static host.');
              addToast('Direct P2P stream is unavailable (no WebRTC peers).', 'error');
              setVideoError({ type: 'generic', message: 'Direct P2P stream unavailable. No WebRTC peers found.' });
              setIsBuffering(false);
              return;
            }
          }
          logDebug('[Playback] Server stream mode failed.');
          addToast('Server stream failed to buffer or load. Torrent may be stalled.', 'error');
          setVideoError({ type: 'generic', message: 'Server stream failed to buffer or load. Torrent has no active peers.' });
          setIsBuffering(false);
          return;
        }
      }

      // If it fails mid-playback, reload the stream at the same position. The
      // old path re-processed torrent metadata but never re-issued the media
      // request, so a 502/404 from the backend left the player stuck forever.
      if (recoveryAttemptsRef.current < MAX_STREAM_RECONNECT_ATTEMPTS) {
        const targetTime = !isNaN(displayTime) && displayTime > 1 ? displayTime : recoveryTimeRef.current;
        const nextAttempt = recoveryAttemptsRef.current + 1;
        const recoveryDelay = Math.min(1500 + nextAttempt * 1500, 8000);
        logDebug(`[Recovery] Torrent playback failed mid-stream. Retrying in ${recoveryDelay/1000}s at ${formatTime(targetTime)}...`);
        setIsBuffering(true);
        setLoaderMessage(`Reconnecting to torrent stream... (attempt ${nextAttempt}/${MAX_STREAM_RECONNECT_ATTEMPTS})`);

        if (seekTimeoutRef.current) clearTimeout(seekTimeoutRef.current);
        seekTimeoutRef.current = setTimeout(() => {
          recoverTorrentPlayback(targetTime, 'Torrent playback failed mid-stream.');
        }, recoveryDelay);
        return;
      } else {
        logDebug('[Playback] Torrent recovery failed mid-playback.');
        addToast('Torrent stream failed mid-playback. Torrent has no active peers.', 'error');
        setVideoError({ type: 'generic', message: 'Torrent stream failed mid-playback. Reconnection failed.' });
        setIsBuffering(false);
        return;
      }
    }

    const proxiedUrl = video.src;
    logDebug(`Video loading failed. URL: ${proxiedUrl}`);

    // Generic Mid-Playback Auto Recovery for HTTP/Transcode Streams
    if (!isNaN(displayTime) && displayTime > 2 && recoveryAttemptsRef.current < 3) {
      recoveryAttemptsRef.current += 1;
      const retryPos = displayTime;
      logDebug(`[Recovery] Mid-stream video error at ${formatTime(retryPos)}. Attempting transparent auto-recovery ${recoveryAttemptsRef.current}/3...`);
      setIsBuffering(true);
      setLoaderMessage(`Reconnecting stream... (attempt ${recoveryAttemptsRef.current}/3)`);

      if (seekTimeoutRef.current) clearTimeout(seekTimeoutRef.current);
      seekTimeoutRef.current = setTimeout(() => {
        const v = videoRef.current;
        if (v && currentVideo) {
          logDebug(`[Recovery] Reloading video source at ${formatTime(retryPos)}...`);
          v.load();
          v.currentTime = retryPos;
          v.play().then(() => {
            logDebug('[Recovery] Mid-stream auto-recovery successful!');
            setIsBuffering(false);
          }).catch(err => {
            logDebug(`[Recovery] Auto-recovery play blocked: ${err.message}`);
          });
        }
      }, 1500);
      return;
    }

    // If we are playing an authenticated stream or standard Google Drive stream
    if (proxiedUrl && (proxiedUrl.includes('googleapis.com/drive') || proxiedUrl.includes('/api/gdrive-auth-stream'))) {
      if (googleAuth) googleAuth.clearToken();
      setVideoError({ type: 'quota', message: 'Google Drive authentication expired or access restricted. Please sign in again.' });
      return;
    }

    // For Google Drive: client-side warning diagnostics
    if (currentVideo?.service === 'google' && currentVideo?.id) {
      if (googleAuth && googleAuth.token) {
        setVideoError({ type: 'access', message: 'Google Drive file access restricted. Ensure your Google account has permission to view this file.' });
      } else {
        setVideoError({ type: 'quota', message: 'Google Drive file is restricted or quota has been exceeded.' });
      }
      return;
    }

    setVideoError({ type: 'generic', message: 'Playback stalled or failed to load. Click play or refresh stream to retry.' });
    addToast('Playback error. Reconnecting stream...', 'warning');
  };

  // Detect touch device
  const isTouchDevice = typeof window !== 'undefined' && ('ontouchstart' in window || navigator.maxTouchPoints > 0);

  // iOS: detect standalone (PWA) mode
  const isIOS = typeof navigator !== 'undefined' && (/iPhone|iPad|iPod/i.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
  const isStandalone = typeof navigator !== 'undefined' && navigator.standalone === true;
  const [showPWAHint, setShowPWAHint] = useState(false);

  // Show "Add to Home Screen" hint on iOS when not in standalone mode
  useEffect(() => {
    if (isIOS && !isStandalone && !localStorage.getItem('pwa-hint-dismissed')) {
      const timer = setTimeout(() => setShowPWAHint(true), 5000);
      return () => clearTimeout(timer);
    }
  }, [isIOS, isStandalone]);

  // Keep the page from scrolling behind the immersive (in-page fullscreen) view.
  // Also add a class to <html> for CSS :has() fallback and safe-area handling.
  useEffect(() => {
    const isFullscreenActive = isImmersive || isFullscreen;
    if (!isFullscreenActive) return undefined;

    const previousOverflow = document.body.style.overflow;
    const previousOverscroll = document.body.style.overscrollBehavior;
    document.body.style.overflow = 'hidden';
    document.body.style.overscrollBehavior = 'none';
    document.documentElement.classList.add('is-fullscreen-active');
    return () => {
      document.body.style.overflow = previousOverflow;
      document.body.style.overscrollBehavior = previousOverscroll;
      document.documentElement.classList.remove('is-fullscreen-active');
    };
  }, [isImmersive, isFullscreen]);

  // Auto-enter immersive mode when a phone is rotated to landscape while a
  // video is playing. Native fullscreen cannot be requested without a user
  // gesture, so this is intentionally the in-page implementation; it works on
  // iPhone Safari, Android and desktop PWAs alike.
  useEffect(() => {
    if (!isTouchDevice) return undefined;

    const landscapeQuery = window.matchMedia('(orientation: landscape)');
    const syncOrientation = () => {
      const isLandscape = typeof landscapeQuery.matches === 'boolean'
        ? landscapeQuery.matches
        : window.innerWidth > window.innerHeight;
      const orientationChanged = lastLandscapeRef.current !== isLandscape;
      lastLandscapeRef.current = isLandscape;
      if (orientationChanged) manualImmersiveExitRef.current = false;

      if (isLandscape) {
        const video = videoRef.current;
        const isActivelyPlaying = isPlaying || (video && !video.paused && !video.ended);
        if (isActivelyPlaying && !isIdleStage && !manualImmersiveExitRef.current) {
          setIsImmersive(true);
          setShowControls(true);
        }
      } else if (orientationChanged) {
        // Rotating back to portrait always leaves fullscreen. Only act on a
        // real orientation change so a play/pause re-render does not close a
        // fullscreen the user opened manually in portrait.
        setIsImmersive(false);
      }
    };

    if (landscapeQuery.addEventListener) {
      landscapeQuery.addEventListener('change', syncOrientation);
    } else if (landscapeQuery.addListener) {
      landscapeQuery.addListener(syncOrientation);
    }
    window.addEventListener('orientationchange', syncOrientation);
    window.addEventListener('resize', syncOrientation);

    // Handle the case where the phone is already in landscape when playback
    // starts, or when this effect re-binds after a play/pause transition.
    syncOrientation();

    return () => {
      if (landscapeQuery.removeEventListener) {
        landscapeQuery.removeEventListener('change', syncOrientation);
      } else if (landscapeQuery.removeListener) {
        landscapeQuery.removeListener(syncOrientation);
      }
      window.removeEventListener('orientationchange', syncOrientation);
      window.removeEventListener('resize', syncOrientation);
    };
  }, [isTouchDevice, isPlaying, isIdleStage]);

  // Hover reveals controls (mouse only)
  const handleMouseMove = () => {
    setShowControls(true);
    if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
    
    if (isPlaying) {
      controlsTimeoutRef.current = setTimeout(() => {
        setShowControls(false);
      }, 3000);
    }
  };

  const handleMouseLeave = () => {
    if (isPlaying) {
      setShowControls(false);
    }
  };

  // Touch tap handler: first tap shows/hides controls, double-tap plays/pauses
  const handlePlayerTap = (e) => {
    // If the clicked element was detached/unmounted during the click lifecycle (e.g. play overlay unmounting), ignore it
    if (!document.body.contains(e.target)) {
      return;
    }

    // Class name check for unmounted/detached elements that were part of play-overlay
    if (e.target.className && typeof e.target.className === 'string' && (
      e.target.className.includes('play-overlay') || 
      e.target.className.includes('large-play-btn')
    )) {
      return;
    }

    // If a control button or dropdown was tapped, don't interfere
    if (e.target.closest('#video-controls') || e.target.closest('.dropdown-menu') || 
        e.target.closest('.torrent-mode-selector') || e.target.closest('.resume-prompt') ||
        e.target.closest('#play-overlay')) {
      return;
    }

    if (isTouchDevice) {
      // On touch: toggle controls visibility
      if (showControls) {
        setShowControls(false);
        if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
      } else {
        setShowControls(true);
        if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
        if (isPlaying) {
          controlsTimeoutRef.current = setTimeout(() => {
            setShowControls(false);
          }, 4000);
        }
      }
    } else {
      // On desktop: click toggles play/pause
      togglePlay();
    }
  };

  // Video layout transformations styling
  const getVideoStyles = () => {
    const styles = {
      transform: '',
      width: '100%',
      height: '100%',
      objectFit: 'contain',
      aspectRatio: ''
    };

    if (videoAspect === 'contain' || videoAspect === 'cover' || videoAspect === 'fill') {
      styles.objectFit = videoAspect;
    } else if (videoAspect === '16-9') {
      styles.objectFit = 'fill';
      styles.aspectRatio = '16 / 9';
      styles.height = 'auto';
    } else if (videoAspect === '4-3') {
      styles.objectFit = 'fill';
      styles.aspectRatio = '4 / 3';
      styles.width = 'auto';
    }

    const transforms = [];
    if (videoRotation !== 0) transforms.push(`rotate(${videoRotation}deg)`);
    if (videoMirror === 'horizontal') transforms.push('scaleX(-1)');
    else if (videoMirror === 'vertical') transforms.push('scaleY(-1)');

    // Rotations scale to fit
    if (videoRotation === 90 || videoRotation === 270) {
      // Approximate responsive bounds scale (usually scales down to fit)
      transforms.push('scale(0.56)');
    }

    if (transforms.length > 0) styles.transform = transforms.join(' ');
    return styles;
  };

  // ── HLS playback path ──────────────────────────────────────────────────────
  // When enabled for a torrent, this effect owns the <video> source: it builds
  // a VOD playlist, uses native HLS where available (LG webOS, Safari, Android
  // TV) and hls.js (MSE) elsewhere. The progressive effect below deliberately
  // skips source setup while this is active.
  useEffect(() => {
    const video = videoRef.current;
    const isTorrentVideo = currentVideo?.service === 'torrent' ||
      currentVideo?.streamUrl?.includes('/api/torrent/stream') ||
      currentVideo?.streamUrl?.includes('infoHash=');
    const isIOSDevice = typeof navigator !== 'undefined' && (
      /iPad|iPhone|iPod/.test(navigator.userAgent || '') ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
    );
    // iOS AVFoundation rejects chunked HTTP 200 MP4 transcodes (code=4 / networkState=3).
    // Automatically use native HLS (.m3u8 + .ts segments with Content-Length) for
    // transcoded/non-native torrents on iPhone/iPad.
    const iosAutoHls = isIOSDevice && (needsTranscode || forceServerTranscode) && !hlsFallbackRef.current;
    const brokenMp4Hls = brokenMp4Index && !hlsFallbackRef.current;
    const eligible = (hlsEnabled || iosAutoHls || brokenMp4Hls) && !useEmbed && !!currentVideo && isTorrentVideo && torrentPlayerMode === 'server';

    if (!eligible) {
      if (hlsRef.current) {
        try { hlsRef.current.destroy(); } catch (e) { /* ignore */ }
        hlsRef.current = null;
      }
      if (hlsActiveRef.current) {
        hlsActiveRef.current = false;
        setHlsActive(false);
      }
      return;
    }
    if (!video) return;

    // A VOD playlist needs the total duration. The app probes in the background
    // and updates mediaDuration; wait for it instead of building a broken
    // timeline, then fall back to progressive if no duration ever arrives.
    if (!(mediaDuration > 0)) {
      setShowPlaceholder(false);
      setIsBuffering(true);
      setLoaderMessage('Preparing HLS stream…');
      const fallbackTimer = setTimeout(() => {
        if (!hlsFallbackRef.current) {
          logDebug('[HLS] No duration after 25s; using progressive playback.');
          hlsFallbackRef.current = true;
          setHlsMode('off');
          setHlsEnabled(false);
        }
      }, 25000);
      return () => clearTimeout(fallbackTimer);
    }

    const infoHash = currentVideo.id;
    const fileIndex = currentVideo.torrentFileIndex || 0;
    const playlistUrl = buildHlsPlaylistUrl({
      apiBaseUrl,
      infoHash,
      fileIndex,
      duration: mediaDuration,
      vcodec,
      acodec
    });

    logDebug(`[HLS] Attaching playlist: ${playlistUrl}`);
    setShowPlaceholder(false);
    setVideoError(null);
    setTranscodeStartTime(0);
    setIsBuffering(true);
    setLoaderMessage('Buffering HLS stream...');
    hlsActiveRef.current = true;
    setHlsActive(true);

    const startPlayback = () => {
      const v = videoRef.current;
      if (!v) return;
      // Guard: ensure HLS has attached a valid source
      if (!v.currentSrc || v.networkState === HTMLMediaElement.NETWORK_EMPTY) {
        logDebug('[HLS] startPlayback aborted: no valid source');
        return;
      }
      v.play().catch((err) => {
        if (!v.muted && (err?.name === 'NotAllowedError' || /not allowed|autoplay|interact|gesture/i.test(err?.message || ''))) {
          v.muted = true;
          logDebug('[HLS] Autoplay blocked unmuted; retrying muted');
          if (addToast) addToast('Playback muted for autoplay — click the volume icon for sound', 'info');
          v.play().catch((retryErr) => {
            if (!retryErr.message.includes('interrupted')) logDebug(`[HLS] play blocked: ${retryErr.message}`);
          });
          return;
        }
        if (!err.message.includes('interrupted')) logDebug(`[HLS] play blocked: ${err.message}`);
      });
    };

    const onCanPlay = () => startPlayback();
    video.addEventListener('canplay', onCanPlay);
    const playTimer = setTimeout(startPlayback, 1500);

    let disposed = false;
    let hlsInstance = null;
    const fallbackToProgressive = (why) => {
      if (disposed) return;
      logDebug(`[HLS] Falling back to progressive playback (${why}).`);
      hlsFallbackRef.current = true;
      if (hlsInstance) {
        try { hlsInstance.destroy(); } catch (e) { /* ignore */ }
        hlsInstance = null;
      }
      hlsRef.current = null;
      hlsActiveRef.current = false;
      setHlsActive(false);
      setHlsMode('off');
      setHlsEnabled(false);
    };

    // Prefer hls.js (MSE) whenever supported so Chrome/Edge/Firefox use our
    // tuned MSE buffer & error recovery rather than quirks in native <video>
    // HLS detection. Only use native HLS when MSE is unavailable (e.g. Safari/iOS/webOS).
    (async () => {
      let HlsClass = null;
      try {
        const mod = await import('hls.js');
        HlsClass = mod.default || mod.Hls;
      } catch (e) {
        HlsClass = null;
      }
      if (disposed) return;

      // On iOS/iPadOS, prefer Apple's native HLS over hls.js MSE (hardware-accelerated,
      // full background/AirPlay/native fullscreen support, and avoids Managed Media Source quirks).
      if (isIOSDevice && video.canPlayType('application/vnd.apple.mpegurl')) {
        logDebug('[HLS] Using native iOS HLS support.');
        video.src = playlistUrl;
        video.load();
        return;
      }

      if (HlsClass && HlsClass.isSupported()) {
        logDebug('[HLS] Using hls.js (MSE).');
        const hls = new HlsClass({
          enableWorker: true,
          lowLatencyMode: false,
          maxBufferLength: 30,
          backBufferLength: 30,
          manifestLoadingTimeOut: 90000,
          manifestLoadingMaxRetry: 4,
          fragLoadingTimeOut: 90000
        });
        hlsInstance = hls;
        hlsRef.current = hls;
        let networkRetried = false;
        hls.on(HlsClass.Events.ERROR, (_event, data) => {
          if (!data.fatal) return;
          logDebug(`[HLS] Fatal error ${data.type}: ${data.details}`);
          if (data.type === HlsClass.ErrorTypes.NETWORK_ERROR && !networkRetried) {
            networkRetried = true;
            hls.startLoad();
            return;
          }
          fallbackToProgressive(`fatal ${data.type}`);
        });
        hls.on(HlsClass.Events.MANIFEST_PARSED, () => startPlayback());
        hls.loadSource(playlistUrl);
        hls.attachMedia(video);
        return;
      }

      const nativeHls = video.canPlayType('application/vnd.apple.mpegurl');
      if (nativeHls) {
        logDebug('[HLS] Using native HLS support (MSE unavailable).');
        video.src = playlistUrl;
        video.load();
        return;
      }

      fallbackToProgressive('Neither hls.js MSE nor native HLS supported');
    })();

    return () => {
      disposed = true;
      clearTimeout(playTimer);
      video.removeEventListener('canplay', onCanPlay);
      if (hlsInstance) {
        try { hlsInstance.destroy(); } catch (e) { /* ignore */ }
        hlsInstance = null;
      }
      if (hlsRef.current) {
        try { hlsRef.current.destroy(); } catch (e) { /* ignore */ }
        hlsRef.current = null;
      }
      hlsActiveRef.current = false;
    };
  }, [currentVideo, torrentPlayerMode, hlsEnabled, needsTranscode, forceServerTranscode, useEmbed, mediaDuration, vcodec, acodec, apiBaseUrl, brokenMp4Index]);

  // Watch currentVideo and other playback parameters changes to load/reload source
  useEffect(() => {
    logDebug(`[Player useEffect] Triggered: currentVideo=${currentVideo?.id}, useEmbed=${useEmbed}, needsTranscode=${needsTranscode}, forceServerTranscode=${forceServerTranscode}`);
    if (!currentVideo) {
      setUseEmbed(false);
      teardownPlayback('no active stream');
      setVideoError(null);
      return;
    }

    // A real stream is selected: leave idle immediately, before any of the
    // "same video" fast paths below can return early.
    setShowPlaceholder(false);

    const effectiveNeedsTranscode = !!needsTranscode || !!forceServerTranscode;
    const isSameVideo = lastVideoIdRef.current === currentVideo.id;
    const streamUrlChanged = lastStreamUrlRef.current !== currentVideo.streamUrl;
    const transcodeChanged = lastNeedsTranscodeRef.current !== effectiveNeedsTranscode;
    const qualityChanged = lastQualityRef.current !== selectedQuality;
    const vcodecChanged = lastVcodecRef.current !== vcodec;
    const acodecChanged = lastAcodecRef.current !== acodec;
    const embedChanged = lastUseEmbedRef.current !== useEmbed;
    const hlsChanged = lastHlsEnabledRef.current !== hlsEnabled;

    logDebug(`[Player useEffect] State: isSameVideo=${isSameVideo}, streamUrlChanged=${streamUrlChanged}, transcodeChanged=${transcodeChanged}, qualityChanged=${qualityChanged}, vcodecChanged=${vcodecChanged}, acodecChanged=${acodecChanged}, embedChanged=${embedChanged}, hlsChanged=${hlsChanged}, lastUseEmbed=${lastUseEmbedRef.current}`);

    // Reset embed state only if we switch to a different video
    if (!isSameVideo) {
      logDebug(`[Player useEffect] Video changed. Resetting useEmbed to false.`);
      setUseEmbed(false);
      setForceServerTranscode(false);
      resumePromptedKeyRef.current = null;
      recoveryAttemptsRef.current = 0;
      recoveryTimeRef.current = 0;
      endedAtRef.current = 0;
      loadedSourceKeyRef.current = '';
      isRecoveringRef.current = false;
      clearTorrentRecoveryRetry();
      wasTorrentReadyRef.current = false;
      lastEffectiveTranscodeRef.current = false;
      if (stablePlaybackTimerRef.current) {
        clearTimeout(stablePlaybackTimerRef.current);
        stablePlaybackTimerRef.current = null;
      }
    }

    // Detect when torrent just became ready so we force a source setup even
    // when no other dependency changed (e.g. probe still pending). Skip if we
    // already loaded this exact source immediately via serverTorrentReady.
    const currentSourceKey = `${currentVideo.id}:${currentVideo.torrentFileIndex || 0}:${effectiveNeedsTranscode ? 'tx' : 'raw'}:${selectedQuality}:${currentVideo.streamUrl}`;
    const isServerTorrentEffect =
      currentVideo?.service === 'torrent' && torrentPlayerMode === 'server';
    const justBecameTorrentReady =
      isServerTorrentEffect && torrentReady && !wasTorrentReadyRef.current && loadedSourceKeyRef.current !== currentSourceKey;
    wasTorrentReadyRef.current = torrentReady;
    if (!isSameVideo || streamUrlChanged) {
      sourceLoadStartedAtRef.current = Date.now();
    }

    lastVideoIdRef.current = currentVideo.id;
    lastStreamUrlRef.current = currentVideo.streamUrl;
    lastNeedsTranscodeRef.current = effectiveNeedsTranscode;
    lastQualityRef.current = selectedQuality;
    lastVcodecRef.current = vcodec;
    lastAcodecRef.current = acodec;
    lastUseEmbedRef.current = useEmbed;
    lastHlsEnabledRef.current = hlsEnabled;

    // If we were already transcoding (e.g. MKV started with vcodec=''), only
    // reload on a late vcodec arrival when the codec cannot be stream-copied.
    const needsVcodecReload =
      effectiveNeedsTranscode &&
      vcodecChanged &&
      (!lastEffectiveTranscodeRef.current ||
        ['hevc', 'h265', 'vc1', 'mpeg2video', 'theora', 'mpeg4', 'msmpeg4', 'vp6'].includes((vcodec || '').toLowerCase()));

    if (
      isSameVideo &&
      !streamUrlChanged &&
      !transcodeChanged &&
      !qualityChanged &&
      !embedChanged &&
      !hlsChanged &&
      !needsVcodecReload &&
      // If the torrent just became ready, we must set up the source even if
      // nothing else changed (e.g. probe is still running).
      !justBecameTorrentReady
    ) {
      logDebug('[Player useEffect] Same video and core stream parameters unchanged. Skipping source reload.');
      return;
    }

    if (currentVideo.error) {
      logDebug(`[Player useEffect] currentVideo has error: ${currentVideo.error}`);
      setShowPlaceholder(false);
      if (currentVideo.error === 'QUOTA_EXCEEDED') {
        setVideoError({ type: 'quota', message: 'Google Drive quota exceeded.' });
      } else if (currentVideo.error === 'ACCESS_DENIED') {
        setVideoError({ type: 'access', message: 'File access restricted. Verify file sharing permissions.' });
      } else {
        setVideoError({ type: 'generic', message: currentVideo.error });
      }
      setIsBuffering(false);
      return;
    }

    // HLS owns the source for torrents while enabled (or auto-enabled on iOS transcodes);
    // its own effect sets video.src / attaches hls.js. Do not build a progressive URL here.
    const isIOSProg = typeof navigator !== 'undefined' && (
      /iPad|iPhone|iPod/.test(navigator.userAgent || '') ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
    );
    const iosAutoHlsProg = isIOSProg && (needsTranscode || forceServerTranscode) && !hlsFallbackRef.current;
    const brokenMp4HlsProg = brokenMp4Index && !hlsFallbackRef.current;
    if ((hlsEnabled || iosAutoHlsProg || brokenMp4HlsProg || hlsActiveRef.current) && isTorrent && torrentPlayerMode === 'server' && !useEmbed) {
      logDebug('[Player useEffect] Source setup delegated to the HLS effect.');
      return;
    }

    setShowPlaceholder(false);
    setVideoError(null);
    setTranscodeStartTime(0);

    // For torrent server streams we use the HTML5 player only in server mode.
    // In Browser P2P mode we let the WebTorrent effect manage the video source.
    const isServerTorrent = isTorrent && torrentPlayerMode === 'server' &&
      (currentVideo.streamUrl?.includes('/api/stream') ||
       currentVideo.streamUrl?.includes('/api/torrent/stream'));
    if (isTorrent && !isServerTorrent) {
      setIsBuffering(false);
      return;
    }

    // Wait for torrent to have pieces downloaded before attempting playback
    if (isServerTorrent && apiBaseUrl && currentVideo?.id) {
      const infoHash = currentVideo.id.toLowerCase();
      if (!torrentReady && !currentVideo?.serverTorrentReady) {
        setLoaderMessage('Connecting to peers...');
        setIsBuffering(true);
        // Reset ready state for new torrent
        setTorrentReady(false);
        return;
      }
    }

    const video = videoRef.current;
    logDebug(`[Player useEffect] videoRef.current exists: ${!!video}`);
    if (!video) {
      logDebug(`[Player useEffect] videoRef.current is null! Returning early.`);
      return;
    }

    // Check if we are recovering from a previous state
    initialRetryCountRef.current = 0; // Reset retry counter for new video
    const autoSeekTime = recoveryTimeRef.current;
    recoveryTimeRef.current = 0; // reset

    if (autoSeekTime > 0) {
      recoveryAttemptsRef.current = 0;
      logDebug(`[Recovery] Auto-seeking recovered stream directly to: ${formatTime(autoSeekTime)}`);
      if (currentVideo.service === 'google') {
        seekGDriveStream(autoSeekTime);
      } else if (isTranscodedPlayback()) {
        seekTranscodedStream(autoSeekTime);
      } else {
        video.src = currentVideo.streamUrl.startsWith('http://') || currentVideo.streamUrl.startsWith('https://') ? currentVideo.streamUrl : `${apiBaseUrl}${currentVideo.streamUrl}`;
        video.load();
        video.currentTime = autoSeekTime;
        video.play()
          .then(() => logDebug('[Recovery] Resumed direct playback.'))
          .catch((err) => logDebug(`[Recovery] Resume direct play blocked: ${err.message}`));
      }
    } else {
      recoveryAttemptsRef.current = 0;
      
      let initialSrc = currentVideo.streamUrl;
      let extractedRawUrl = currentVideo.rawStreamUrl || currentVideo.streamUrl;

      // Extract inner URL if it's already a transcoded wrapper to prevent recursive transcoding
      try {
        const checkUrl = currentVideo.streamUrl;
        if (checkUrl && (checkUrl.includes('/api/stream?url=') || checkUrl.includes('/api/stream?'))) {
          const parsed = new URL(checkUrl, window.location.origin);
          if (parsed.pathname === '/api/stream' && parsed.searchParams.has('url')) {
            const inner = parsed.searchParams.get('url');
            if (inner) {
              initialSrc = inner;
              if (extractedRawUrl && (extractedRawUrl.includes('/api/stream?url=') || extractedRawUrl.includes('/api/stream?'))) {
                extractedRawUrl = inner;
              }
            }
          }
        }
      } catch (e) {
        // ignore
      }

      const isServerTorrentRedef = currentVideo.service === 'torrent' && torrentPlayerMode === 'server';
      const isNonNativeMedia = isNonNativeFormat(currentVideo.title) ||
                               isNonNativeFormat(currentVideo.streamUrl) ||
                               isNonNativeFormat(extractedRawUrl) ||
                               (vcodec && ['hevc', 'h265', 'mpeg4', 'msmpeg4', 'vc1', 'vp6'].includes(vcodec.toLowerCase()));

      const useTranscode = effectiveNeedsTranscode || isNonNativeMedia || (selectedQuality && selectedQuality !== 'original');
      lastEffectiveTranscodeRef.current = useTranscode;
      
      if (useTranscode) {
        const qualityParam = selectedQuality && selectedQuality !== 'original' ? `&quality=${encodeURIComponent(selectedQuality)}` : '';
        if (isServerTorrentRedef || (extractedRawUrl && extractedRawUrl.includes('/api/torrent/stream'))) {
          let infoHash = currentVideo.id;
          let fileIndex = currentVideo.torrentFileIndex || 0;
          try {
            const parsedTorrentUrl = new URL(extractedRawUrl, window.location.origin);
            if (parsedTorrentUrl.searchParams.has('infoHash')) {
              infoHash = parsedTorrentUrl.searchParams.get('infoHash');
            }
            if (parsedTorrentUrl.searchParams.has('fileIndex')) {
              fileIndex = parsedTorrentUrl.searchParams.get('fileIndex');
            }
          } catch (e) {}

          const target = `/api/torrent/stream?infoHash=${encodeURIComponent(infoHash)}&fileIndex=${encodeURIComponent(fileIndex)}`;
          initialSrc = `/api/stream?url=${encodeURIComponent(target)}&transcode=true&vcodec=${encodeURIComponent(vcodec)}&acodec=${encodeURIComponent(acodec)}${qualityParam}`;
        } else if (!isTorrent) {
          initialSrc = `/api/stream?url=${encodeURIComponent(extractedRawUrl)}&transcode=true&vcodec=${encodeURIComponent(vcodec)}&acodec=${encodeURIComponent(acodec)}${qualityParam}`;
        }
      } else if (currentVideo.service === 'local') {
        initialSrc = `/api/stream?url=${encodeURIComponent(extractedRawUrl)}`;
      }
      
      logDebug(`[Player useEffect] Setting video.src to: ${initialSrc}`);
      const resolvedVideoSrc = initialSrc.startsWith('http://') || initialSrc.startsWith('https://') ? initialSrc : `${apiBaseUrl}${initialSrc}`;
      loadedSourceKeyRef.current = currentSourceKey;
      video.src = resolvedVideoSrc;
      video.load();
      setIsBuffering(true);
      setLoaderMessage('Buffering stream...');

      if (isTorrent) {
        if (torrentWatchdogRef.current) clearTimeout(torrentWatchdogRef.current);
        torrentWatchdogRef.current = setTimeout(() => {
          if (isTorrent) {
            switchTorrentRecovery(
              '[Watchdog] Server stream failed to load or buffer within 90s.',
              'Server stream failed to buffer.'
            );
          }
        }, 90000);
      }

      checkForResumeProgress(currentVideo.id);

      // Track autoplay against the active source URL (ref-based so a benign
      // "Skipping source reload" re-run never cancels a pending canplay trigger).
      logDebug('[Player useEffect] Preparing autoplay invocation...');
      pendingAutoplaySrcRef.current = resolvedVideoSrc;
      if (autoplayTimerRef.current) {
        clearTimeout(autoplayTimerRef.current);
        autoplayTimerRef.current = null;
      }
      if (autoplayListenerRef.current) {
        video.removeEventListener('canplay', autoplayListenerRef.current);
        autoplayListenerRef.current = null;
      }

      const attemptPlay = () => {
        if (pendingAutoplaySrcRef.current !== resolvedVideoSrc) return;
        if (autoplayTimerRef.current) {
          clearTimeout(autoplayTimerRef.current);
          autoplayTimerRef.current = null;
        }
        // Skip play if currently seeking - will be triggered after seek completes
        if (isSeekingRef.current) {
          logDebug('[Player] Skip play - currently seeking, will play after seek completes.');
          return;
        }
        // Guard: ensure we have a valid source before attempting play
        if (!video.currentSrc || video.networkState === HTMLMediaElement.NETWORK_EMPTY) {
          logDebug('[Player] attemptPlay aborted: no valid source (currentSrc=', video.currentSrc, 'networkState=', video.networkState, ')');
          return;
        }
        const onPlaySuccess = () => {
          logDebug('Playback autoplay initiated.');
          if (pendingAutoplaySrcRef.current === resolvedVideoSrc) {
            pendingAutoplaySrcRef.current = '';
          }
        };
        const onPlayError = (err) => {
          logDebug(`Play failed: ${err.message}. Click play to start.`);
          // When play fails (autoplay blocked, paused, etc.),
          // stop showing the buffering spinner so the play overlay appears
          if (isTorrent) {
            setIsBuffering(false);
            clearTorrentWatchdog();
          }
        };
        logDebug('[Player useEffect] Invoking video.play()...');
        video.play()
          .then(onPlaySuccess)
          .catch((err) => {
            if (!video.muted && (err?.name === 'NotAllowedError' || /not allowed|autoplay|interact|gesture/i.test(err?.message || ''))) {
              video.muted = true;
              logDebug('[Player] Autoplay blocked unmuted; retrying muted');
              if (addToast) addToast('Playback muted for autoplay — click the volume icon for sound', 'info');
              video.play().then(onPlaySuccess).catch(onPlayError);
              return;
            }
            onPlayError(err);
          });
      };

      if (video.readyState >= 2) {
        logDebug('[Player useEffect] Media readyState >= 2 already — triggering play immediately.');
        attemptPlay();
      } else {
        logDebug('[Player useEffect] Waiting for canplay event...');
        const onCanPlay = () => {
          video.removeEventListener('canplay', onCanPlay);
          if (autoplayListenerRef.current === onCanPlay) {
            autoplayListenerRef.current = null;
          }
          attemptPlay();
        };
        autoplayListenerRef.current = onCanPlay;
        video.addEventListener('canplay', onCanPlay, { once: true });
        // Fallback: if canplay hasn't fired after 2.5s and metadata is ready,
        // nudge play(). Keep the canplay listener attached for cold torrents.
        autoplayTimerRef.current = setTimeout(() => {
          autoplayTimerRef.current = null;
          if (video.readyState >= 1) {
            logDebug('[Player useEffect] canplay timeout reached — fallback triggering play().');
            attemptPlay();
          }
        }, 2500);
      }
    }

    return () => {
      void syncPlaybackProgress();
      clearTorrentWatchdog();
      clearServerTorrentWatchdog();
      clearBuffering();
    };
  }, [currentVideo, torrentPlayerMode, needsTranscode, forceServerTranscode, selectedQuality, vcodec, acodec, useEmbed, hlsEnabled, torrentReady, brokenMp4Index]);

  // Clean up timers on unmount
  useEffect(() => {
    return () => {
      if (syncIntervalRef.current) clearInterval(syncIntervalRef.current);
      if (ambientIntervalRef.current) clearInterval(ambientIntervalRef.current);
      if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
      if (resumeTimeoutRef.current) clearTimeout(resumeTimeoutRef.current);
      if (visualizerAnimRef.current) cancelAnimationFrame(visualizerAnimRef.current);
      if (seekTimeoutRef.current) clearTimeout(seekTimeoutRef.current);
      if (seekPlayTimeoutRef.current) clearTimeout(seekPlayTimeoutRef.current);
      if (sourceLoadTimeoutRef.current) clearTimeout(sourceLoadTimeoutRef.current);
      if (recoveryRetryTimerRef.current) clearTimeout(recoveryRetryTimerRef.current);
      if (stablePlaybackTimerRef.current) clearTimeout(stablePlaybackTimerRef.current);
      if (autoplayTimerRef.current) clearTimeout(autoplayTimerRef.current);
      pendingAutoplaySrcRef.current = '';
      pendingSeekRef.current = null;
      const recoveryListeners = recoveryListenersRef.current;
      if (recoveryListeners) {
        try { recoveryListeners.video.removeEventListener('loadedmetadata', recoveryListeners.onLoadedMetadata); } catch (e) {}
      }
      isLoadingSourceRef.current = false;
      isSeekingRef.current = false;
      cancelPendingBuffering();
      // Release the media resource when the player unmounts.
      const video = videoRef.current;
      if (video) {
        if (autoplayListenerRef.current) {
          try { video.removeEventListener('canplay', autoplayListenerRef.current); } catch (e) {}
          autoplayListenerRef.current = null;
        }
        try {
          video.pause();
          video.removeAttribute('src');
          video.load();
        } catch (e) { /* ignore */ }
      }
    };
  }, []);

  // Control waveform animation trigger
  const isAudioOnly = currentVideo?.service === 'torrent' && 
    (currentVideo.title.toLowerCase().endsWith('.mp3') || 
     currentVideo.title.toLowerCase().endsWith('.m4a') || 
     currentVideo.title.toLowerCase().endsWith('.aac') ||
     currentVideo.title.toLowerCase().endsWith('.ogg'));

  useEffect(() => {
    if (visualizerAnimRef.current) cancelAnimationFrame(visualizerAnimRef.current);
    if (!isIdleStage && (isBuffering || isAudioOnly)) {
      drawWaveformVisualizer();
    }
  }, [isBuffering, isIdleStage, isAudioOnly]);

  return (
    <>
      {/* PWA Install Hint for iOS */}
      {showPWAHint && isIOS && !isStandalone && (
        <div className="pwa-install-hint" onClick={() => { localStorage.setItem('pwa-hint-dismissed', 'true'); setShowPWAHint(false); }}>
          <span>💡 Add to Home Screen for true fullscreen (hides URL bar)</span>
          <button onClick={(e) => { e.stopPropagation(); localStorage.setItem('pwa-hint-dismissed', 'true'); setShowPWAHint(false); }}>✕</button>
        </div>
      )}

      <section
        ref={playerRef}
        id="player-container"
        className={`player-container glass-panel aspect-ratio-container ${isIdleStage ? 'is-empty' : ''} ${isTheater ? 'theater' : ''} ${isImmersive ? 'immersive' : ''}`}
        onMouseMove={handleMouseMove}
        onMouseLeave={handleMouseLeave}
        onClick={handlePlayerTap}
      >
      {/* Torrent Streaming Mode Toggle */}
      {currentVideo?.service === 'torrent' && !isIdleStage && !fullscreenActive && (
        <div className="torrent-mode-selector" style={{
          position: 'absolute',
          top: '16px',
          left: '50%',
          transform: 'translateX(-50%)',
          zIndex: 100,
          display: 'flex',
          gap: '4px',
          padding: '4px',
          borderRadius: '8px',
          background: 'rgba(10, 10, 15, 0.75)',
          backdropFilter: 'blur(12px)',
          border: '1px solid rgba(255, 255, 255, 0.08)',
          boxShadow: '0 4px 20px rgba(0,0,0,0.4)',
          pointerEvents: 'auto'
        }}>
          {/* Only show Server Stream button when a backend is available */}
          {!isStaticHost && (
            <button
              type="button"
              title="Stream via local/hosted server with FFmpeg transcoding"
              onClick={() => {
                logDebug('[Player] Switching to Server Stream Mode');
                setTorrentPlayerMode('server');
              }}
              style={{
                padding: '6px 12px',
                fontSize: '0.75rem',
                fontWeight: '600',
                borderRadius: '6px',
                border: 'none',
                cursor: 'pointer',
                color: 'var(--ink)',
                background: torrentPlayerMode === 'server' ? 'var(--accent-primary)' : 'var(--paper)',
                transition: 'all 0.2s',
                outline: 'none'
              }}
            >
              ⚡ Server Stream
            </button>
          )}
          <button
            type="button"
            title="Stream peer-to-peer directly in your browser via WebTorrent"
            onClick={() => {
              logDebug('[Player] Switching to Browser P2P Mode');
              setTorrentPlayerMode('p2p');
            }}
            style={{
              padding: '6px 12px',
              fontSize: '0.75rem',
              fontWeight: '600',
              borderRadius: '6px',
              border: 'none',
              cursor: 'pointer',
              color: 'var(--ink)',
              background: torrentPlayerMode === 'p2p' ? 'var(--accent-primary)' : 'var(--paper)',
              transition: 'all 0.2s',
              outline: 'none'
            }}
          >
            ⚡ Browser P2P
          </button>
          </div>
        )}


      {/* Ambient Canvas Glow */}
      {!disableFx && <canvas ref={canvasRef} id="ambient-glow-canvas" className="ambient-glow-canvas" />}

      {/* Loading Overlay */}
      {(isBuffering || playerLoading) && (
        <FilmLeaderLoader
          isTorrent={currentVideo?.service === 'torrent' || (playerLoading && !!torrentInfo)}
          torrentStats={torrentStats}
          loaderMessage={playerLoaderMessage || loaderMessage}
          reduceMotion={disableFx}
        />
      )}

      {/* Audio visualizer canvas */}
      {!isIdleStage && (isBuffering || isAudioOnly) && (
        <div className="waveform-container">
          {disableFx ? (
            <div className="waveform-fallback-pulse">
              <div className="pulse-bar" />
              <div className="pulse-bar" />
              <div className="pulse-bar" />
              <div className="pulse-bar" />
              <div className="pulse-bar" />
            </div>
          ) : (
            <canvas ref={visualizerRef} className="waveform-visualizer" />
          )}
        </div>
      )}

      {/* Playback Resume Prompt Modal */}
      {showResumePrompt && (
        <div id="resume-prompt" className="resume-prompt">
          <div className="resume-prompt-content glass-panel">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ width: '20px', height: '20px', color: 'var(--accent-primary)' }}>
              <circle cx="12" cy="12" r="10" />
              <polyline points="12 6 12 12 16 14" />
            </svg>
            <span>Continue this title?</span>
            <div className="resume-prompt-actions">
              <button className="resume-btn yes" onClick={() => handleResumePlayback(true)}>{`Resume from ${formatTime(resumeTime)}`}</button>
              <button className="resume-btn no" onClick={() => handleResumePlayback(false)}>Start over</button>
            </div>
          </div>
        </div>
      )}

      {/* Player Placeholder Screen */}
      {showIdlePlaceholder && !videoError && (
        <div id="player-placeholder" className="player-placeholder">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" style={{ width: '64px', height: '64px', marginBottom: '1rem', color: 'rgba(255,255,255,0.3)' }}>
            <polygon points="23 7 16 12 23 17 23 7" />
            <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
          </svg>
          <h3>Awaiting Video Stream</h3>
          <p>Paste a cloud sharing link, drag a torrent, or drop a local video file here to play instantly.</p>
        </div>
      )}

      {/* Google Drive Quota Screen */}
      {videoError?.type === 'quota' && !useEmbed && (
        <div className="player-placeholder">
          <svg viewBox="0 0 24 24" fill="none" stroke="#ef4444" strokeWidth="1.5" style={{ width: '64px', height: '64px', marginBottom: '1rem' }}>
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
          <h3 style={{ color: '#ef4444' }}>Quota Exceeded</h3>
          <p style={{ maxWidth: '440px', margin: '0.5rem auto', color: 'rgba(255,255,255,0.7)' }}>
            Google Drive's anonymous download quota is exceeded. Sign in with your Google account to stream directly — no limits, fully through RawStream.
          </p>

          {googleAuth && googleAuth.isConfigured && (
            <div style={{ marginTop: '1.25rem', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '0.65rem' }}>
              {googleAuth.error && (
                <p style={{ color: '#f59e0b', fontSize: '0.8rem', margin: 0 }}>{googleAuth.error}</p>
              )}
              <button
                type="button"
                disabled={googleAuth.loading}
                onClick={async () => {
                  try {
                    addToast('Signing in with Google...', 'info');
                    const accessToken = await googleAuth.requestToken();
                     // Switch video to authenticated stream endpoint directly on Google APIs
                     const authStreamUrl = `${apiBaseUrl}/api/gdrive-auth-stream?fileId=${encodeURIComponent(currentVideo.id)}&token=${encodeURIComponent(accessToken)}`;
                     logDebug('[GDrive] Switching to authenticated Google API proxy stream with OAuth...');
                    setVideoError(null);
                    setShowPlaceholder(false);
                    setIsBuffering(true);
                    setLoaderMessage('Loading authenticated stream...');
                    const video = videoRef.current;
                    if (video) {
                      video.src = authStreamUrl;
                      video.load();
                      video.play().catch(err => logDebug(`Auth stream play blocked: ${err.message}`));
                    }
                  } catch (err) {
                    addToast(`Google sign-in failed: ${err.message}`, 'error');
                    logDebug(`[GDrive] Google sign-in failed: ${err.message}`);
                  }
                }}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '0.5rem',
                  background: 'white',
                  color: '#1a1a1a',
                  border: 'none',
                  borderRadius: '8px',
                  padding: '0.6rem 1.25rem',
                  fontWeight: '600',
                  fontSize: '0.9rem',
                  cursor: googleAuth.loading ? 'wait' : 'pointer',
                  opacity: googleAuth.loading ? 0.7 : 1,
                  boxShadow: '0 2px 8px rgba(0,0,0,0.3)',
                  transition: 'all 0.2s'
                }}
              >
                <svg width="18" height="18" viewBox="0 0 48 48">
                  <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
                  <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
                  <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
                  <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
                </svg>
                {googleAuth.loading ? 'Signing in...' : 'Stream with Google Account'}
              </button>
              <p style={{ fontSize: '0.76rem', color: 'var(--ash)', margin: 0 }}>
                Streams directly through your Google account without storing media.
              </p>
            </div>
          )}

          <div style={{ background: 'rgba(239, 68, 68, 0.08)', border: '1px solid rgba(239, 68, 68, 0.2)', borderRadius: '8px', padding: '0.85rem', marginTop: '1.25rem', fontSize: '0.85rem', maxWidth: '450px', textAlign: 'left', lineHeight: '1.6', color: 'rgba(255,255,255,0.85)', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
            <div>
              <strong style={{ color: '#ef4444', display: 'block', marginBottom: '0.4rem' }}>Alternative Iframe Embed (Google Environment):</strong>
              If the direct stream API fails or is restricted, you can switch back to Google's official preview player inside RawStream.
            </div>
            
            <button 
              type="button" 
              onClick={() => {
                setShowPlaceholder(false);
                setUseEmbed(true);
              }}
              style={{
                background: 'var(--accent-primary)',
                border: 'none',
                color: 'white',
                padding: '0.5rem 1rem',
                borderRadius: '6px',
                fontWeight: '600',
                cursor: 'pointer',
                fontSize: '0.85rem',
                marginTop: '0.25rem',
                alignSelf: 'flex-start',
                transition: 'background 0.2s'
              }}
            >
              Play via Google Drive Embedded Player
            </button>
          </div>
        </div>
      )}

      {/* Sharing Access restricted Screen */}
      {videoError?.type === 'access' && !useEmbed && (
        <div className="player-placeholder">
          <svg viewBox="0 0 24 24" fill="none" stroke="#f59e0b" strokeWidth="1.5" style={{ width: '64px', height: '64px', marginBottom: '1rem' }}>
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
            <circle cx="12" cy="16" r="1" />
            <line x1="12" y1="8" x2="12" y2="12" />
          </svg>
          <h3 style={{ color: '#f59e0b' }}>File Access Restricted</h3>
          <p style={{ maxWidth: '440px', margin: '0.5rem auto' }}>Google Drive returned an access denied error. Change General Access to <strong>"Anyone with the link can view"</strong> and try again.</p>

          <div style={{ background: 'rgba(245, 158, 11, 0.08)', border: '1px solid rgba(245, 158, 11, 0.2)', borderRadius: '8px', padding: '0.85rem', marginTop: '1.2rem', fontSize: '0.85rem', maxWidth: '450px', textAlign: 'left', lineHeight: '1.6', color: 'rgba(255,255,255,0.85)', display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
            <div>
              <strong style={{ color: '#f59e0b', display: 'block', marginBottom: '0.4rem' }}>Access Fallback Available:</strong>
              If you have access to this file via your signed-in Google account, you can stream it directly using Google's official preview player.
            </div>
            
            <button 
              type="button" 
              onClick={() => {
                setShowPlaceholder(false);
                setUseEmbed(true);
              }}
              style={{
                background: '#f59e0b',
                border: 'none',
                color: '#1a1a1a',
                padding: '0.5rem 1rem',
                borderRadius: '6px',
                fontWeight: '600',
                cursor: 'pointer',
                fontSize: '0.85rem',
                marginTop: '0.25rem',
                alignSelf: 'flex-start',
                transition: 'background 0.2s'
              }}
            >
              Play via Google Drive Embedded Player
            </button>
          </div>
        </div>
      )}

      {/* Generic Error Screen */}
      {videoError?.type === 'generic' && (
        <div className="player-placeholder">
          <svg viewBox="0 0 24 24" fill="none" stroke="#ef4444" strokeWidth="1.5" style={{ width: '64px', height: '64px', marginBottom: '1rem' }}>
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
            <line x1="12" y1="9" x2="12" y2="13" />
            <line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
          <h3 style={{ color: '#ef4444' }}>Playback Error</h3>
          <p style={{ maxWidth: '440px', margin: '0.5rem auto' }}>{videoError.message}</p>
        </div>
      )}

      {/* Video element or Google Drive preview iframe fallback */}
      {useEmbed && (
        <iframe
          src={`https://drive.google.com/file/d/${currentVideo.id}/preview`}
          width="100%"
          height="100%"
          style={{ border: 'none', borderRadius: '12px', background: 'black', position: 'relative', zIndex: 10 }}
          allow="autoplay; encrypted-media; picture-in-picture"
          allowFullScreen
          title="Google Drive Embedded Player"
        />
      )}



      {(!isTorrent || torrentPlayerMode === 'p2p' || torrentPlayerMode === 'server') && !useEmbed && (
        <video
          ref={videoRef}
          id="video-element"
          preload="auto"
          playsInline
          crossOrigin={isIOS ? undefined : 'anonymous'}
          referrerPolicy="no-referrer"
          style={{ ...getVideoStyles(), cursor: 'pointer' }}
          onPlay={handlePlay}
          onPause={handlePause}
          onEnded={handleEnded}
          onError={handleVideoError}
          onLoadedMetadata={() => {
            syncMediaSnapshot();
            const video = videoRef.current;
            if (video) {
              const useTranscode = isTranscodedPlayback(video);
              if (isFinite(video.duration) && video.duration > 0 && mediaDuration === 0) {
                // For live transcoded streams, video.duration is ONLY the length of the transcoded chunk buffered so far.
                // Never overwrite mediaDuration with live transcoded buffer lengths.
                if (!useTranscode) {
                  setMediaDuration(video.duration);
                  logDebug(`[Player] Duration synced from native stream: ${video.duration.toFixed(1)}s`);
                }
              }
              if (mediaDuration === 0) {
                fetchProbedDurationIfNeeded();
              }
            }
          }}
          onWaiting={() => { logDebug('[Video Event] waiting'); scheduleBuffering(videoRef.current); }}
          onPlaying={() => {
            syncMediaSnapshot();
            logDebug('[Video Event] playing (isBuffering => false)');
            clearBuffering();
            setLoaderMessage('Buffering stream...');
            clearTorrentWatchdog();
            // Only clear the reconnect budget after playback has been stable
            // for a while; an immediate error must not loop forever.
            if (recoveryAttemptsRef.current > 0) {
              if (stablePlaybackTimerRef.current) clearTimeout(stablePlaybackTimerRef.current);
              stablePlaybackTimerRef.current = setTimeout(() => {
                const v = videoRef.current;
                if (v && !v.error && !v.paused && !v.seeking) {
                  recoveryAttemptsRef.current = 0;
                  isRecoveringRef.current = false;
                }
              }, 8000);
            }
          }}
          onSeeking={() => {
            logDebug('[Video Event] seeking');
            const v = videoRef.current;
            const dur = mediaDuration > 0 ? mediaDuration : (v && isFinite(v.duration) ? v.duration : 0);
            if (v && !isRecoveringRef.current && !isTranscodedPlayback(v) && v.currentTime > 20 && isSafeTrackablePosition(v.currentTime, dur)) {
              recoveryTimeRef.current = v.currentTime;
              lastExplicitSeekRef.current = { time: v.currentTime, at: Date.now() };
            }
            // A fresh user seek starts a new reconnect budget; recovery seeks
            // must keep counting or a broken stream would retry forever.
            if (!isRecoveringRef.current) recoveryAttemptsRef.current = 0;
            scheduleBuffering(videoRef.current, 200);
          }}
          onSeeked={() => {
            logDebug('[Video Event] seeked (isBuffering => false)');
            clearBuffering();
            setLoaderMessage('Buffering stream...');
            checkTvZeroReset(videoRef.current);
          }}
          onTimeUpdate={() => { checkTvZeroReset(videoRef.current); }}
          onCanPlay={() => { syncMediaSnapshot(); logDebug('[Video Event] canplay'); if (!videoRef.current?.seeking) clearBuffering(); }}
          onCanPlayThrough={() => { syncMediaSnapshot(); logDebug('[Video Event] canplaythrough'); clearBuffering(); }}
          onLoadedData={() => { syncMediaSnapshot(); logDebug('[Video Event] loadeddata'); if (!videoRef.current?.seeking) clearBuffering(); }}
          onEmptied={() => { setAttachedMediaSrc(''); setVideoReadyState(0); setIsPlaying(false); }}
          onProgress={() => {
            // Update buffer bar from video.buffered ranges
            const video = videoRef.current;
            if (!video || !video.buffered || video.buffered.length === 0) return;
            const duration = mediaDuration > 0 ? mediaDuration : video.duration;
            if (!duration || duration <= 0 || !isFinite(duration)) return;
            const bufferedEnd = video.buffered.end(video.buffered.length - 1);
            const useTranscode = needsTranscode || (selectedQuality && selectedQuality !== 'original') || transcodeStartTime > 0 || (video && video.src && video.src.includes('transcode=true'));
            const globalBufferedEnd = useTranscode
              ? transcodeStartTime + bufferedEnd
              : bufferedEnd;
            setBufferPercent(Math.min(100, (globalBufferedEnd / duration) * 100));
          }}
        >
          Your browser does not support the video tag.
        </video>
      )}


      {/* Play Overlay Screen Button */}
      {!isPlaying && !isIdleStage && !videoError && !isBuffering && !useEmbed && !showResumePrompt && (!isTorrent || torrentPlayerMode === 'p2p' || torrentPlayerMode === 'server') && (
        <div id="play-overlay" className="play-overlay" onClick={(e) => { e.stopPropagation(); togglePlay(); }}>
          <button className="large-play-btn" aria-label="Play">
            <svg viewBox="0 0 24 24" fill="currentColor">
              <polygon points="6 4 20 12 6 20 6 4" />
            </svg>
          </button>
        </div>
      )}

      {/* Controls Overlay */}
      {!isIdleStage && !useEmbed && (!isTorrent || torrentPlayerMode === 'p2p' || torrentPlayerMode === 'server') && (
        <Controls 
          show={showControls || !isPlaying}
          videoRef={videoRef}
          isPlaying={isPlaying}
          togglePlay={togglePlay}
          skip={skip}
          mediaDuration={mediaDuration}
          needsTranscode={needsTranscode}
          isHls={hlsActive}
          currentVideo={currentVideo}
          torrentSubtitleOptions={torrentSubtitleOptions}
          torrentSubtitlesLoaded={torrentSubtitlesLoaded}
          selectedQuality={selectedQuality}
          setSelectedQuality={setSelectedQuality}
          videoRotation={videoRotation}
          setVideoRotation={setVideoRotation}
          videoAspect={videoAspect}
          setVideoAspect={setVideoAspect}
          videoMirror={videoMirror}
          setVideoMirror={setVideoMirror}
          transcodeStartTime={transcodeStartTime}
          seekGDriveStream={debounceSeekGDrive}
          seekTranscodedStream={debounceSeekTranscoded}
          onDirectSeek={(t) => {
            endedAtRef.current = 0;
            recoveryTimeRef.current = t;
            lastExplicitSeekRef.current = { time: t, at: Date.now() };
            tvZeroResetCountRef.current = 0;
          }}
          isDraggingProgressRef={isDraggingProgressRef}
          addToast={addToast}
          formatTime={formatTime}
          isFullscreen={fullscreenActive}
          toggleFullscreen={toggleFullscreen}
          isTheater={isTheater}
          toggleTheater={toggleTheater}
          bufferPercent={bufferPercent}
          cachedRanges={cachedRanges}
          apiBaseUrl={apiBaseUrl}
        />
      )}

      {/* Torrent Metadata Badges list panel */}
      {currentVideo && !isIdleStage && (
        <div className="metadata-badge-list" style={{ position: 'absolute', bottom: '-45px', left: 0 }}>
          <div className="metadata-badge">
            <FileVideo size={12} />
            <span>{currentVideo.service}</span>
          </div>
          {useEmbed && (
            <div className="metadata-badge secondary" style={{ color: 'var(--accent-secondary)' }}>
              <span>Google Embed Mode (Authenticated)</span>
            </div>
          )}
          {mediaDuration > 0 && !useEmbed && (
            <div className="metadata-badge">
              <span>{formatTime(mediaDuration)}</span>
            </div>
          )}
          {needsTranscode && !useEmbed && (
            <div className="metadata-badge secondary">
              <AlertTriangle size={12} />
              <span>Transcoded ({vcodec || 'HEVC'} → H.264)</span>
            </div>
          )}
          {!needsTranscode && !useEmbed && (
            <div className="metadata-badge">
              <Check size={12} />
              <span>Direct Stream (Natively Supported)</span>
            </div>
          )}
          {selectedQuality !== 'original' && !useEmbed && (
            <div className="metadata-badge secondary">
              <span>Preset: {selectedQuality}</span>
            </div>
          )}
          {currentVideo?.service === 'torrent' && !useEmbed && (
            <button
              className={`metadata-badge ${hlsActive ? 'secondary' : ''}`}
              style={{ cursor: 'pointer', border: 'none' }}
              onClick={() => {
                const next = !hlsEnabled;
                hlsFallbackRef.current = false;
                setHlsMode(next ? 'on' : 'off');
                setHlsEnabled(next);
              }}
              title="Toggle HLS playback"
            >
              <span>HLS {hlsActive ? 'On' : 'Off'}</span>
            </button>
          )}
          {currentVideo?.service === 'torrent' && currentVideo?.id && (
            <button
              type="button"
              className={`metadata-badge ${shareCopied ? 'secondary' : ''}`}
              style={{ cursor: 'pointer', border: 'none' }}
              onClick={async () => {
                const shareUrl = `${window.location.origin}${window.location.pathname}?play=${encodeURIComponent(currentVideo.id)}`;
                try {
                  await navigator.clipboard.writeText(shareUrl);
                  setShareCopied(true);
                  setTimeout(() => setShareCopied(false), 2000);
                  if (addToast) addToast('Short share link copied!', 'success');
                } catch {
                  if (addToast) addToast(`Share link: ${shareUrl}`, 'info');
                }
              }}
              title="Copy short share link (?play=infoHash)"
            >
              {shareCopied ? <Check size={12} /> : <Share2 size={12} />}
              <span>{shareCopied ? 'Copied!' : 'Share link'}</span>
            </button>
          )}
        </div>
      )}
    </section>
  </>
  );
}
