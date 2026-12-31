import React, { useState, useEffect, useRef, useCallback } from 'react';
import './index.css';
import {
  Folder, User, LogOut, HelpCircle, HardDrive,
  Trash2, X, Plus, Clipboard, FileText, AlertCircle,
  CheckCircle2, Info, Play, Settings, ChevronRight, Key, Copy, Check
} from 'lucide-react';

import Player from './components/Player';
import HistorySidebar from './components/HistorySidebar';
import AdminDashboard from './components/AdminDashboard';
import AuthOverlay from './components/AuthOverlay';
import BrandMark from './components/BrandMark';
import LandingPage from './components/LandingPage';
import ProjectorBeam from './components/ProjectorBeam';
import FilmStripRail, { cleanMovieTitle } from './components/FilmStripRail';
import FluidCinemaBackdrop from './components/FluidCinemaBackdrop';
import DebugPanel from './components/DebugPanel';
import TorrentStats from './components/TorrentStats';
import TorrentFilesExplorer from './components/TorrentFilesExplorer';
import { useGoogleAuth } from './hooks/useGoogleAuth';
import { appendHevcQuery } from './utils/mediaCapabilities';
import gsap from 'gsap';
import { useGSAP } from '@gsap/react';
import { animateModalOpen, animateStaggerUp, animatePlayerStageIn } from './utils/gsapPresets';

gsap.registerPlugin(useGSAP);
import {
  mockGetHistory,
  mockAddHistory,
  mockDeleteHistoryItem,
  mockClearHistory,
  mockEditHistoryTitle,
  mockUpdateHistoryProgress
} from './utils/mockBackend';
import { getTorrentInfoFromBuffer, parseMagnetUri } from './utils/torrentParser';
import {
  isAdultTorrentCandidate,
  hasAdultConsent,
  grantAdultConsent
} from './utils/contentGate';

function normalizeRawInfoHash(rawHash) {
  if (!rawHash || typeof rawHash !== 'string') return '';
  const trimmed = rawHash.trim();
  if (/^[a-fA-F0-9]{40}$/.test(trimmed)) return trimmed.toLowerCase();
  if (/^[a-zA-Z2-7]{32}$/.test(trimmed)) {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const ch of trimmed.toUpperCase()) {
      const val = alphabet.indexOf(ch);
      if (val !== -1) bits += val.toString(2).padStart(5, '0');
    }
    let hex = '';
    for (let i = 0; i + 4 <= bits.length; i += 4) {
      hex += parseInt(bits.substring(i, i + 4), 2).toString(16);
    }
    if (/^[a-f0-9]{40}$/.test(hex)) return hex;
  }
  return '';
}

const isTvBrowser = typeof navigator !== 'undefined' && (
  /SmartTV|Tizen|WebOS|LG\sBrowser|LG\sTV|JioSphere|Jio\sSphere|JioPages|Jio\sPages|SamsungTV|SonyTV|AppleTV|Panasonic|Philips|Viera|Roku|Opera\sTV|NetCast|DuneHD|Vizio/i.test(navigator.userAgent)
);

// Check at runtime (not build time) to prevent minifier from constant-folding
function isStaticHost() {
  if (typeof window === 'undefined') return false;
  const h = window.location.hostname;
  return h.endsWith('.github.io') ||
    h.endsWith('.netlify.app') ||
    h.endsWith('.vercel.app') ||
    h.endsWith('.pages.dev');
}

// Backend URL resolution.
//
// A self-hosted backend is normally served from the same origin as this UI, in
// which case the API is simply `/api`. On a static host (GitHub Pages) the
// backend lives elsewhere, so allow an explicit override:
//
//   https://abhimshr08.github.io/Rawstream/?api=https://stream.example.com
//   https://abhimshr08.github.io/Rawstream/?api=reset
//
// The override is remembered in localStorage for that origin, so a TV only has
// to be pointed at it once.
const BACKEND_OVERRIDE_KEY = 'rawstream_backend_url';
const SERVER_ADDRESS_KEY = 'rawstream_server_address';

// Runtime config cache to avoid repeated fetches
let runtimeConfigCache = null;

async function fetchRuntimeConfig() {
  if (runtimeConfigCache) return runtimeConfigCache;
  try {
    // Use relative path - works from any base URL since config is at same origin
    const res = await fetch('./runtime-config.json', { cache: 'no-cache' });
    if (res.ok) {
      runtimeConfigCache = await res.json();
      return runtimeConfigCache;
    }
  } catch (e) {
    console.warn('[RawStream] Failed to load runtime-config.json:', e.message);
  }
  return { tailscaleUrl: 'https://rawstream-edge.abhimshr08.workers.dev' };
}

function readManualBackendOverride() {
  try {
    const params = new URLSearchParams(window.location.search);
    const apiParam = params.get('api');
    if (apiParam === 'reset') {
      window.localStorage.removeItem(BACKEND_OVERRIDE_KEY);
    } else if (apiParam) {
      const clean = apiParam.trim().replace(/\/+$/, '');
      if (/^https?:\/\//i.test(clean)) {
        window.localStorage.setItem(BACKEND_OVERRIDE_KEY, clean);
        return clean;
      }
    }
    const stored = window.localStorage.getItem(BACKEND_OVERRIDE_KEY);
    if (stored) return stored.replace(/\/+$/, '');
    const serverAddr = window.localStorage.getItem(SERVER_ADDRESS_KEY);
    if (serverAddr) return serverAddr.replace(/\/+$/, '');
  } catch (e) {
    /* localStorage can throw in private mode; fall through to defaults */
  }
  return '';
}

async function resolveBackendUrls() {
  const override = readManualBackendOverride();
  if (override) {
    return { apiUrl: override, torrentUrl: override };
  }

  if (isStaticHost()) {
    // Load Layer 1 (Edge Worker: auth/history/logs) and Layer 2 (torrentUrl: direct
    // Tailscale Funnel / VM stream origin) from runtime-config.json. Direct Layer-2
    // streaming avoids the Cloudflare Worker double-hop and cellular proxy stalls.
    const config = await fetchRuntimeConfig();
    const apiUrl = (config.edgeUrl || config.tailscaleUrl || 'https://rawstream-edge.abhimshr08.workers.dev').replace(/\/+$/, '');
    const torrentUrl = (config.torrentUrl || apiUrl).replace(/\/+$/, '');
    return { apiUrl, torrentUrl };
  }

  // Same origin / Vite dev proxy: use relative /api for both layers.
  return { apiUrl: '', torrentUrl: '' };
}

export default function App() {
  // Authentication State
  const [session, setSession] = useState({
    username: localStorage.getItem('rawstream_session_username') || null,
    token: localStorage.getItem('rawstream_session_token') || null,
    isAdmin: localStorage.getItem('rawstream_session_is_admin') === 'true'
  });
  const sessionRef = useRef(session);
  const [showAuth, setShowAuth] = useState(false);

  // Backend URL Config State (Layer 1 Edge + Layer 2 direct Torrent/Stream backend)
  const [backendUrl, setBackendUrl] = useState('');
  const [torrentBackendUrl, setTorrentBackendUrl] = useState('');
  const [backendUrlResolved, setBackendUrlResolved] = useState(false);
  const backendUrlRef = useRef('');
  const torrentBackendUrlRef = useRef('');
  const backendUrlResolvedRef = useRef(false);

  // Resolve backend URLs asynchronously on mount
  useEffect(() => {
    let mounted = true;
    resolveBackendUrls().then(({ apiUrl, torrentUrl }) => {
      if (mounted) {
        backendUrlRef.current = apiUrl;
        torrentBackendUrlRef.current = torrentUrl;
        backendUrlResolvedRef.current = true;
        setBackendUrl(apiUrl);
        setTorrentBackendUrl(torrentUrl);
        setBackendUrlResolved(true);
      }
    });
    return () => { mounted = false; };
  }, []);

  const apiBaseUrl = backendUrl.trim().replace(/\/$/, '');
  const streamApiBaseUrl = (torrentBackendUrl || backendUrl).trim().replace(/\/$/, '');

  // Server address settings (manual override entered in Settings)
  const [serverAddressInput, setServerAddressInput] = useState(() => {
    try {
      return localStorage.getItem(SERVER_ADDRESS_KEY) || '';
    } catch { return ''; }
  });
  const [connectionTesting, setConnectionTesting] = useState(false);
  const [connectionTestResult, setConnectionTestResult] = useState(null); // 'ok' | 'fail'
  const [connectionTestError, setConnectionTestError] = useState('');
  const [generatedRecoveryKey, setGeneratedRecoveryKey] = useState('');
  const [recoveryKeyLoading, setRecoveryKeyLoading] = useState(false);

  // Helper to add tunnel browser warning bypass headers (memoized to avoid effect loops)
  const fetchWithTunnel = useCallback((url, options = {}) => {
    const headers = new Headers(options.headers || {});
    if (url.includes('.ngrok-free.dev') || url.includes('.ngrok.io')) {
      headers.set('ngrok-skip-browser-warning', 'true');
    }
    // Cloudflare tunnels don't need special headers
    return fetch(url, { ...options, headers });
  }, []);

  // Validate a server address URL (must be https or http, well-formed).
  const validateServerUrl = (url) => {
    const trimmed = url.trim();
    if (!trimmed) return { valid: true, error: '' }; // empty is allowed (use default)
    try {
      const u = new URL(trimmed);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        return { valid: false, error: 'URL must start with http:// or https://' };
      }
      if (!u.hostname) return { valid: false, error: 'Invalid URL: missing host' };
      return { valid: true, error: '' };
    } catch {
      return { valid: false, error: 'Invalid URL format' };
    }
  };

  // Test connection to a server address by calling /api/health with a short timeout.
  const testConnection = async (url) => {
    const trimmed = url.trim().replace(/\/+$/, '');
    if (!trimmed) {
      setConnectionTestResult('fail');
      setConnectionTestError('Enter a server address first.');
      return;
    }
    setConnectionTesting(true);
    setConnectionTestResult(null);
    setConnectionTestError('');
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 8000);
      const res = await fetch(`${trimmed}/api/health`, {
        signal: controller.signal,
        headers: { 'ngrok-skip-browser-warning': 'true' }
      });
      clearTimeout(timeoutId);
      if (res.ok) {
        setConnectionTestResult('ok');
        setConnectionTestError('');
        addToast('Server reachable ✅', 'success');
      } else {
        setConnectionTestResult('fail');
        setConnectionTestError(`Server responded with HTTP ${res.status}`);
        addToast('Server test failed', 'error');
      }
    } catch (e) {
      setConnectionTestResult('fail');
      if (e.name === 'AbortError') {
        setConnectionTestError('Connection timed out (8s). Is the server running?');
      } else {
        setConnectionTestError(e.message || 'Connection failed');
      }
      addToast('Cannot reach server', 'error');
    } finally {
      setConnectionTesting(false);
    }
  };

  const saveServerAddress = async (url) => {
    const trimmed = url.trim().replace(/\/+$/, '');
    const validation = validateServerUrl(trimmed);
    if (!validation.valid) {
      addToast(validation.error, 'error');
      return false;
    }
    try {
      localStorage.setItem(SERVER_ADDRESS_KEY, trimmed);
    } catch (e) {
      // localStorage may be unavailable in private mode; still apply in memory.
    }
    if (trimmed) {
      backendUrlRef.current = trimmed;
      torrentBackendUrlRef.current = trimmed;
      setBackendUrl(trimmed);
      setTorrentBackendUrl(trimmed);
    } else {
      const { apiUrl, torrentUrl } = await resolveBackendUrls();
      backendUrlRef.current = apiUrl;
      torrentBackendUrlRef.current = torrentUrl;
      setBackendUrl(apiUrl);
      setTorrentBackendUrl(torrentUrl);
    }
    setServerAddressInput(trimmed);
    addToast(trimmed ? 'Server address saved' : 'Server address cleared (using default)', 'success');
    return true;
  };

  const [isOfflineMode, setIsOfflineMode] = useState(() => {
    const stored = localStorage.getItem('rawstream_offline_mode');
    if (stored !== null) return stored === 'true';
    return false;
  });
  const [backendReachable, setBackendReachable] = useState(null);
  const [storageMode, setStorageMode] = useState(null);

  useEffect(() => {
    if (isOfflineMode) {
      setBackendReachable(null);
      return;
    }
    // Don't ping the backend until the runtime URL has been resolved.
    // On static hosts (GitHub Pages) apiBaseUrl starts empty, which would
    // hit /api/config on the Pages origin and return HTML (SPA fallback),
    // falsely marking the backend as unreachable.
    if (!backendUrlResolved) return;
    const pingBackend = async () => {
      setBackendReachable(null);
      try {
        const res = await fetchWithTunnel(`${apiBaseUrl}/api/config`);
        const contentType = res.headers.get('content-type');
        if (res.ok && contentType && contentType.includes('application/json')) {
          const config = await res.json();
          setStorageMode(config.storage || null);
          if (!readManualBackendOverride() && config.torrentUrl && /^https?:\/\//i.test(config.torrentUrl)) {
            const cleanTorrent = config.torrentUrl.trim().replace(/\/+$/, '');
            torrentBackendUrlRef.current = cleanTorrent;
            setTorrentBackendUrl(cleanTorrent);
          }
          setBackendReachable(true);
        } else {
          setBackendReachable(false);
        }
      } catch (e) {
        setBackendReachable(false);
      }
    };
    pingBackend();
  }, [apiBaseUrl, isOfflineMode, backendUrlResolved]);

  // Google OAuth (for quota-exceeded Drive files)
  const googleAuth = useGoogleAuth(apiBaseUrl, fetchWithTunnel);

  const [showSettings, setShowSettings] = useState(false);
  const settingsDialogRef = useRef(null);

  useEffect(() => {
    const dialog = settingsDialogRef.current;
    if (!dialog) return;
    if (showSettings) {
      if (!dialog.open) dialog.showModal();
    } else {
      if (dialog.open) dialog.close();
    }
  }, [showSettings]);

  // Toast Stack Notifications
  const [toasts, setToasts] = useState([]);

  // Layout State — keep main stage symmetrical by default; Add-a-title opens from header CTA
  const [showHistory, setShowHistory] = useState(false);
  const [showAddModal, setShowAddModal] = useState(false);
  const [disableFx, setDisableFx] = useState(() => {
    const stored = localStorage.getItem('rawstream_disable_fx');
    if (stored !== null) return stored === 'true';
    return isTvBrowser; // Default to true on TV browsers, false on desktop
  });
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.body.classList.toggle('reduce-motion', Boolean(disableFx));
    }
  }, [disableFx]);
  const [showAdmin, setShowAdmin] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [pendingAdultGate, setPendingAdultGate] = useState(null);
  const [showDebug, setShowDebug] = useState(false);
  const [debugLogs, setDebugLogs] = useState('[App started. Awaiting video stream...]');
  const [dragOver, setDragOver] = useState(false);
  const [playerLoading, setPlayerLoading] = useState(false);
  const [isPlayerPlaying, setIsPlayerPlaying] = useState(false);
  const [playerLoaderMessage, setPlayerLoaderMessage] = useState('');

  // Torrent and Media State
  const [historyList, setHistoryList] = useState([]);
  const [streamUrlInput, setStreamUrlInput] = useState('');
  const [detectedService, setDetectedService] = useState('unknown'); // 'google', 'onedrive', 'torrent', 'local', 'unknown'
  const [currentVideo, setCurrentVideo] = useState(null);
  const [recoverySetupModal, setRecoverySetupModal] = useState(null); // { key, copied, loading, error }

  // Transco  // Loading Streams
  const [mediaDuration, setMediaDuration] = useState(0);
  const [needsTranscode, setNeedsTranscode] = useState(false);
  const [vcodec, setVcodec] = useState('');
  const [acodec, setAcodec] = useState('');
  const [brokenMp4Index, setBrokenMp4Index] = useState(false);
  const [selectedQuality, setSelectedQuality] = useState('original');

  // Torrent Stats
  const [torrentStats, setTorrentStats] = useState(null); // { name, speed, peers, progress }
  const [activeTorrentInfo, setActiveTorrentInfo] = useState(null);
  const torrentPollInterval = useRef(null);
  const resolvedTitleSyncedRef = useRef(new Set());
  const addToHistoryRef = useRef(null);

  const isPlaceholderTorrentTitle = (title) => {
    const clean = String(title || '').trim().toLowerCase();
    return !clean || clean === 'torrent stream' || clean === 'torrent file' || clean.startsWith('resolving torrent metadata');
  };

  const handleTorrentStats = useCallback((stats) => {
    setTorrentStats(stats);
    const resolvedName = String(stats?.name || '').trim();
    if (!resolvedName || isPlaceholderTorrentTitle(resolvedName)) return;
    setCurrentVideo((prev) => {
      if (!prev || prev.service !== 'torrent' || !isPlaceholderTorrentTitle(prev.title)) return prev;
      return { ...prev, title: resolvedName };
    });
  }, []);

  useEffect(() => {
    if (!currentVideo || currentVideo.service !== 'torrent' || isPlaceholderTorrentTitle(currentVideo.title)) return;
    const existing = historyList.find((item) => item.id === currentVideo.id);
    if (existing && isPlaceholderTorrentTitle(existing.title) && !resolvedTitleSyncedRef.current.has(currentVideo.id)) {
      resolvedTitleSyncedRef.current.add(currentVideo.id);
      if (addToHistoryRef.current) void addToHistoryRef.current(currentVideo);
    }
  }, [currentVideo?.id, currentVideo?.title, historyList]);

  // References
  const debugLogsEndRef = useRef(null);

  // Keepalive: ping the backend every 30 s while a video is active so that
  // free-tier HF Spaces (which sleep after ~2 min of inactivity) do not go
  // dormant mid-stream and return transient errors that break the session.
  useEffect(() => {
    if (!currentVideo || isOfflineMode || !apiBaseUrl) return;
    const keepAlive = () => {
      fetchWithTunnel(`${apiBaseUrl}/api/config`, { method: 'GET' }).catch(() => {/* silent */ });
    };
    const id = setInterval(keepAlive, 30000); // 30 seconds
    return () => clearInterval(id);
  }, [currentVideo, isOfflineMode, apiBaseUrl]);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  // Helpers
  const addToast = (message, type = 'info') => {
    const id = Date.now() + Math.random().toString(36).substr(2, 9);
    setToasts(prev => [...prev, { id, message, type }]);
    setTimeout(() => {
      setToasts(prev => prev.map(t => t.id === id ? { ...t, exit: true } : t));
      setTimeout(() => {
        setToasts(prev => prev.filter(t => t.id !== id));
      }, 300);
    }, 3000);
  };

  const remoteLogQueueRef = useRef([]);
  const remoteLogTimerRef = useRef(null);

  const flushRemoteLogs = () => {
    if (remoteLogTimerRef.current) {
      clearTimeout(remoteLogTimerRef.current);
      remoteLogTimerRef.current = null;
    }
    const batch = remoteLogQueueRef.current;
    if (!batch || batch.length === 0) return;
    const base = backendUrlRef.current;
    if (!base) return;
    remoteLogQueueRef.current = [];
    const entries = batch.slice(-40);
    const headers = { 'Content-Type': 'application/json' };
    const tok = sessionRef.current?.token;
    if (tok) headers['Authorization'] = `Bearer ${tok}`;
    const device = `${navigator.platform || 'unknown'} ${window.innerWidth}x${window.innerHeight}`;
    fetch(`${base}/api/client-logs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ entries, device }),
      keepalive: true
    }).catch(() => { /* never interrupt playback */ });
  };

  useEffect(() => {
    const onError = (event) => {
      const msg = event?.message || event?.error?.message || 'Window error';
      remoteLogQueueRef.current.push({ ts: new Date().toISOString(), level: 'error', msg: `[Window Error] ${msg}` });
      flushRemoteLogs();
    };
    const onRejection = (event) => {
      const msg = event?.reason?.message || String(event?.reason || 'Unhandled rejection');
      remoteLogQueueRef.current.push({ ts: new Date().toISOString(), level: 'error', msg: `[Promise Rejection] ${msg}` });
      flushRemoteLogs();
    };
    const onHide = () => {
      if (document.visibilityState === 'hidden') flushRemoteLogs();
    };
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onRejection);
    document.addEventListener('visibilitychange', onHide);
    window.addEventListener('pagehide', flushRemoteLogs);
    return () => {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onRejection);
      document.removeEventListener('visibilitychange', onHide);
      window.removeEventListener('pagehide', flushRemoteLogs);
    };
  }, []);

  const logDebug = (msg) => {
    const text = String(msg ?? '');
    const time = new Date().toLocaleTimeString();
    setDebugLogs(prev => prev + `\n[${time}] ${text}`);
    console.log(`[Debug] ${text}`);
    const isUrgent = /error|failed|recovery|watchdog|timeout|524|decode/i.test(text);
    remoteLogQueueRef.current.push({
      ts: new Date().toISOString(),
      level: isUrgent ? 'error' : 'debug',
      msg: text
    });
    if (remoteLogQueueRef.current.length > 60) {
      remoteLogQueueRef.current = remoteLogQueueRef.current.slice(-60);
    }
    if (isUrgent || remoteLogQueueRef.current.length >= 20) {
      flushRemoteLogs();
    } else if (!remoteLogTimerRef.current) {
      remoteLogTimerRef.current = setTimeout(flushRemoteLogs, 4000);
    }
  };

  const loadLocalHistory = (username) => {
    try {
      const key = `rawstream_local_history_${username || 'guest'}`;
      const stored = localStorage.getItem(key);
      return stored ? JSON.parse(stored) : [];
    } catch (e) {
      return [];
    }
  };

  const saveLocalHistory = (username, list) => {
    try {
      const key = `rawstream_local_history_${username || 'guest'}`;
      localStorage.setItem(key, JSON.stringify(list || []));
    } catch (e) { }
  };

  const mergeHistories = (primary, fallback) => {
    const map = new Map();
    (fallback || []).forEach(item => {
      if (item && item.id) map.set(item.id, item);
    });
    (primary || []).forEach(item => {
      if (item && item.id) {
        const existing = map.get(item.id);
        if (!existing || (item.updatedAt || 0) >= (existing.updatedAt || 0)) {
          map.set(item.id, item);
        }
      }
    });
    return Array.from(map.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  };

  const clearUserScopedState = (clearVideo = true) => {
    clearTorrentPolling();
    if (clearVideo) {
      setCurrentVideo(null);
      setMediaDuration(0);
      setNeedsTranscode(false);
      setVcodec('');
      setAcodec('');
      setBrokenMp4Index(false);
    }
    setTorrentStats(null);
    setActiveTorrentInfo(null);
    setStreamUrlInput('');
    setDetectedService('unknown');
    setSelectedQuality('original');
    setShowAdmin(false);
    setShowDebug(false);
    setPlayerLoading(false);
    setPlayerLoaderMessage('');
  };

  useEffect(() => {
    if (debugLogsEndRef.current) {
      debugLogsEndRef.current.scrollTop = debugLogsEndRef.current.scrollHeight;
    }
  }, [debugLogs]);

  // Auth Functions
  const handleSetSession = (username, token, isAdmin, hasRecoveryKey = true) => {
    const nextSession = { username, token, isAdmin };
    sessionRef.current = nextSession;
    clearUserScopedState(true);
    setSession(nextSession);
    localStorage.setItem('rawstream_session_username', username);
    localStorage.setItem('rawstream_session_token', token);
    localStorage.setItem('rawstream_session_is_admin', isAdmin ? 'true' : 'false');
    setShowAuth(false);
    addToast('Welcome back!', 'success');
    if (hasRecoveryKey === false && !isAdmin && !isOfflineMode && token && !token.startsWith('mock-token-')) {
      setRecoverySetupModal({ key: '', copied: false, loading: false, error: '' });
    }
  };

  const handleClearSession = (skipBackendLogout = false, clearVideo = true) => {
    if (session.token && !skipBackendLogout && !session.token.startsWith('mock-token-')) {
      const headers = { 'Authorization': `Bearer ${session.token}` };
      fetchWithTunnel(`${apiBaseUrl}/api/auth/logout`, { method: 'POST', headers }).catch(err => console.error('Logout error:', err));
    }
    sessionRef.current = { username: null, token: null, isAdmin: false };
    clearUserScopedState(clearVideo);
    setSession({ username: null, token: null, isAdmin: false });
    localStorage.removeItem('rawstream_session_username');
    localStorage.removeItem('rawstream_session_token');
    localStorage.removeItem('rawstream_session_is_admin');
    setShowAuth(true);
    addToast('Logged out successfully', 'info');
  };

  const handleUnauthorized = () => {
    const current = sessionRef.current;
    if (current?.token && !current.token.startsWith('mock-token-')) {
      // Do NOT wipe saved credentials on a transient 401 — only clear in-memory session.
      // Explicit logout (handleClearSession) removes persisted keys.
      sessionRef.current = { username: null, token: null, isAdmin: false };
      setSession({ username: null, token: null, isAdmin: false });
      setShowAuth(true);
      addToast('Session expired. Please sign in again.', 'warning');
    }
  };

  const authenticatedFetch = async (url, options = {}) => {
    const headers = {
      ...options.headers,
      'Authorization': `Bearer ${session.token}`,
      'x-auth-token': session.token
    };
    try {
      const fullUrl = url.startsWith('http://') || url.startsWith('https://') ? url : `${apiBaseUrl}${url}`;
      const res = await fetch(fullUrl, { ...options, headers });
      if (res.status === 401) {
        handleUnauthorized();
      }
      return res;
    } catch (err) {
      console.error(`authenticatedFetch error for ${url}:`, err);
      throw err;
    }
  };

  const isActiveSession = (targetSession) => {
    const active = sessionRef.current;
    return !!(
      targetSession?.username &&
      targetSession?.token &&
      active?.username === targetSession.username &&
      active?.token === targetSession.token
    );
  };

  const sessionFetch = async (targetSession, url, options = {}) => {
    const headers = {
      ...options.headers,
      'Authorization': `Bearer ${targetSession.token}`,
      'x-auth-token': targetSession.token
    };
    try {
      const fullUrl = url.startsWith('http://') || url.startsWith('https://') ? url : `${apiBaseUrl}${url}`;
      const res = await fetch(fullUrl, { ...options, headers });
      if (res.status === 401) {
        handleUnauthorized();
      }
      return res;
    } catch (err) {
      console.error(`sessionFetch error for ${url}:`, err);
      throw err;
    }
  };

  const syncHistoryFromBackend = async (targetSession = sessionRef.current) => {
    const uname = targetSession?.username || 'guest';
    const local = loadLocalHistory(uname);

    if (!targetSession?.token || !targetSession?.username) {
      setHistoryList(local);
      return;
    }

    if (isOfflineMode || targetSession.token.startsWith('mock-token-')) {
      const mockData = mockGetHistory(targetSession.username);
      const merged = mergeHistories(mockData, local);
      saveLocalHistory(targetSession.username, merged);
      setHistoryList(merged);
      return;
    }

    try {
      const res = await fetchWithTunnel(`${apiBaseUrl}/api/history`, {
        headers: { Authorization: `Bearer ${targetSession.token}` }
      });
      if (!isActiveSession(targetSession)) return;

      if (res.ok) {
        const contentType = res.headers.get('content-type');
        if (contentType && contentType.includes('application/json')) {
          const backendData = await res.json();
          if (!isActiveSession(targetSession)) return;
          const merged = mergeHistories(backendData, local);
          saveLocalHistory(targetSession.username, merged);
          setHistoryList(merged);
        } else {
          setHistoryList(local);
        }
      } else {
        const merged = mergeHistories(mockGetHistory(targetSession.username), local);
        saveLocalHistory(targetSession.username, merged);
        setHistoryList(merged);
      }
    } catch (e) {
      console.error('Failed to sync history:', e);
      if (!isActiveSession(targetSession)) return;
      setHistoryList(local);
    }
  };

  useEffect(() => {
    if (!backendUrlResolved) return;
    if (isStaticHost() && !apiBaseUrl) return;
    const checkSession = async () => {
      const current = sessionRef.current;
      if (current?.token && !current.token.startsWith('mock-token-')) {
        try {
          const res = await fetchWithTunnel(`${apiBaseUrl}/api/auth/me`, {
            headers: { Authorization: `Bearer ${current.token}` }
          });
          if (res.status === 401) {
            handleUnauthorized();
          } else if (res.ok) {
            const contentType = res.headers.get('content-type');
            if (contentType && contentType.includes('application/json')) {
              const data = await res.json();
              if (data.username && (data.isAdmin !== current.isAdmin)) {
                handleSetSession(data.username, current.token, data.isAdmin, data.hasRecoveryKey);
              } else if (data.hasRecoveryKey === false && !data.isAdmin && !isOfflineMode) {
                setRecoverySetupModal((prev) => prev || { key: '', copied: false, loading: false, error: '' });
              }
            }
          }
        } catch (e) {
          console.error('Failed to verify session on load:', e);
        }
      }
    };
    checkSession();
  }, [apiBaseUrl, backendUrlResolved]);

  useEffect(() => {
    const uname = session.username || 'guest';
    const local = loadLocalHistory(uname);
    setHistoryList(local);
    if (!backendUrlResolved) return;
    if (isStaticHost() && !apiBaseUrl) return;
    if (session.username && session.token) {
      syncHistoryFromBackend(session);
    }
  }, [session.username, session.token, apiBaseUrl, backendUrlResolved]);

  // Support deep links & share links (?play=<infoHash_or_url>) — preserve in URL so refresh reloads the same movie.
  const pendingPlayRef = useRef((() => {
    if (typeof window === 'undefined') return '';
    try {
      const params = new URLSearchParams(window.location.search);
      return (params.get('play') || '').trim();
    } catch (e) { /* ignore */ }
    return '';
  })());
  const isPopStateNavRef = useRef(false);

  const buildPlayUrl = (playVal) => {
    const params = new URLSearchParams(window.location.search);
    if (playVal) {
      params.set('play', playVal);
    } else {
      params.delete('play');
    }
    const qs = params.toString();
    return `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash || ''}`;
  };

  useEffect(() => {
    if (!backendUrlResolved || !pendingPlayRef.current) return;
    if (!session.token && !isOfflineMode) return;
    const target = pendingPlayRef.current;
    pendingPlayRef.current = '';
    handleUrlInputChange(target);
    loadVideoFromUrl(target);
  }, [backendUrlResolved, session.token, isOfflineMode]);

  // Keep browser URL (?play=...) and document.title in sync with currentVideo so Refresh reloads the same movie.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (currentVideo) {
      const title = cleanMovieTitle(currentVideo.title) || currentVideo.title || 'Streaming';
      document.title = `${title} — RawStream`;
      const playVal = (currentVideo.service === 'torrent' || /^[a-f0-9]{40}$/i.test(currentVideo.id || ''))
        ? currentVideo.id
        : (currentVideo.originalUrl && !currentVideo.originalUrl.startsWith('blob:') ? currentVideo.originalUrl : '');
      if (playVal) {
        const currentParam = (new URLSearchParams(window.location.search).get('play') || '').trim();
        if (currentParam !== playVal) {
          const nextUrl = buildPlayUrl(playVal);
          if (isPopStateNavRef.current || currentParam) {
            window.history.replaceState({ play: playVal }, '', nextUrl);
          } else {
            window.history.pushState({ play: playVal }, '', nextUrl);
          }
        }
      }
      isPopStateNavRef.current = false;
    } else {
      document.title = 'RawStream';
      isPopStateNavRef.current = false;
    }
  }, [currentVideo?.id, currentVideo?.title, currentVideo?.service, currentVideo?.originalUrl]);

  // Handle browser Back / Forward buttons cleanly between carousel and movie view.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      const params = new URLSearchParams(window.location.search);
      const playVal = (params.get('play') || '').trim();
      isPopStateNavRef.current = true;
      if (!playVal) {
        handleLogoClick({ skipHistoryPush: true });
      } else if (session.token || isOfflineMode) {
        handleUrlInputChange(playVal);
        loadVideoFromUrl(playVal);
      } else {
        pendingPlayRef.current = playVal;
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [session.token, isOfflineMode]);

  const appRootRef = useRef(null);

  // Header & Footer subtle entrance once config resolves
  useGSAP(() => {
    if (!backendUrlResolved || disableFx) return;
    animateStaggerUp('.app-header .header-logo, .app-header .header-actions > *', {
      y: -10,
      duration: 0.45,
      stagger: 0.045,
      reduceMotion: disableFx,
    });
  }, { scope: appRootRef, dependencies: [backendUrlResolved] });

  // Smooth modal pop-ins (Add link, Settings, Shortcuts, 18+ Consent)
  useGSAP(() => {
    if (showAddModal) animateModalOpen('.is-modal-card', disableFx);
  }, { scope: appRootRef, dependencies: [showAddModal] });

  useGSAP(() => {
    if (showSettings) animateModalOpen('.settings-dialog', disableFx);
  }, { scope: appRootRef, dependencies: [showSettings] });

  useGSAP(() => {
    if (showShortcuts) {
      animateModalOpen('.shortcuts-dialog-modal', disableFx);
      animateStaggerUp('.shortcuts-list > *', { y: 8, duration: 0.3, stagger: 0.025, delay: 0.08, reduceMotion: disableFx });
    }
  }, { scope: appRootRef, dependencies: [showShortcuts] });

  useGSAP(() => {
    if (pendingAdultGate || recoverySetupModal) animateModalOpen('.shortcuts-modal', disableFx);
  }, { scope: appRootRef, dependencies: [Boolean(pendingAdultGate), Boolean(recoverySetupModal)] });

  // Player stage transition when opening a video
  useGSAP(() => {
    if (currentVideo?.id) {
      animatePlayerStageIn('.cinema-player-stage, #player-section', disableFx);
    }
  }, { scope: appRootRef, dependencies: [currentVideo?.id] });

  useEffect(() => {
    const uname = session.username || 'guest';
    if (historyList && historyList.length > 0) {
      saveLocalHistory(uname, historyList);
    }
  }, [historyList, session.username]);

  // History Actions
  const addToHistory = async (videoObj) => {
    if (
      videoObj &&
      isAdultTorrentCandidate({ infoHash: videoObj.id, title: videoObj.title, magnetUri: videoObj.originalUrl }) &&
      !hasAdultConsent(videoObj.id)
    ) {
      return;
    }
    const targetSession = session;
    if (!targetSession?.token) return;

    if (isOfflineMode || targetSession.token.startsWith('mock-token-')) {
      const data = mockAddHistory(targetSession.username, videoObj);
      setHistoryList(data);
      return;
    }

    try {
      const res = await sessionFetch(targetSession, '/api/history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(videoObj)
      });
      if (!isActiveSession(targetSession)) return;
      if (res.ok) {
        const data = await res.json();
        if (!isActiveSession(targetSession)) return;
        setHistoryList(data);
      } else {
        if (res.status !== 401) {
          addToast('Failed to add to history', 'error');
        }
      }
    } catch (e) {
      console.error('Failed to add to history:', e);
      addToast('Connection error: Failed to save history', 'error');
    }
  };
  addToHistoryRef.current = addToHistory;

  const deleteHistoryItem = async (id, e) => {
    if (e) e.stopPropagation();
    const targetSession = session;
    if (!targetSession?.token) return;

    if (isOfflineMode || targetSession.token.startsWith('mock-token-')) {
      const data = mockDeleteHistoryItem(targetSession.username, id);
      setHistoryList(data);
      addToast('Stream removed from history', 'info');
      return;
    }

    try {
      const res = await sessionFetch(targetSession, `/api/history/${encodeURIComponent(id)}`, {
        method: 'DELETE'
      });
      if (!isActiveSession(targetSession)) return;
      if (res.ok) {
        const data = await res.json();
        if (!isActiveSession(targetSession)) return;
        setHistoryList(data);
        saveLocalHistory(targetSession.username, data);
        addToast('Stream removed from history', 'info');
      } else {
        if (res.status !== 401) {
          addToast('Failed to delete history item', 'error');
        }
      }
    } catch (e) {
      console.error('Failed to delete history item:', e);
      addToast('Connection error: Failed to delete item', 'error');
    }
  };

  const clearAllHistory = async () => {
    if (window.confirm('Are you sure you want to clear your entire streaming history?')) {
      const uname = session.username || 'guest';
      try {
        localStorage.removeItem(`rawstream_local_history_${uname}`);
      } catch (e) { }

      const targetSession = session;
      if (!targetSession?.token) {
        setHistoryList([]);
        return;
      }

      if (isOfflineMode || targetSession.token.startsWith('mock-token-')) {
        const data = mockClearHistory(targetSession.username);
        setHistoryList(data);
        addToast('History cleared', 'info');
        return;
      }

      try {
        const res = await sessionFetch(targetSession, '/api/history', {
          method: 'DELETE'
        });
        if (!isActiveSession(targetSession)) return;
        if (res.ok) {
          const data = await res.json();
          if (!isActiveSession(targetSession)) return;
          setHistoryList(data);
          addToast('History cleared', 'info');
        } else {
          setHistoryList([]);
          if (res.status !== 401) {
            addToast('Failed to clear server history', 'error');
          }
        }
      } catch (e) {
        console.error('Failed to clear history:', e);
        setHistoryList([]);
        addToast('History cleared locally', 'info');
      }
    }
  };

  const editHistoryItemTitle = async (id, newTitle) => {
    const targetSession = session;
    if (!targetSession?.token) return;

    if (isOfflineMode || targetSession.token.startsWith('mock-token-')) {
      const data = mockEditHistoryTitle(targetSession.username, id, newTitle);
      setHistoryList(data);
      if (currentVideo && currentVideo.id === id) {
        setCurrentVideo(prev => ({ ...prev, title: newTitle }));
      }
      addToast('Title updated', 'success');
      return;
    }

    try {
      const res = await sessionFetch(targetSession, `/api/history/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: newTitle })
      });
      if (!isActiveSession(targetSession)) return;
      if (res.ok) {
        const data = await res.json();
        if (!isActiveSession(targetSession)) return;
        setHistoryList(data);
        if (currentVideo && currentVideo.id === id) {
          setCurrentVideo(prev => ({ ...prev, title: newTitle }));
        }
        addToast('Title updated', 'success');
      } else {
        if (res.status !== 401) {
          addToast('Failed to update title', 'error');
        }
      }
    } catch (e) {
      console.error('Failed to edit history item title:', e);
      addToast('Connection error: Failed to update title', 'error');
    }
  };

  const updateHistoryProgress = async (id, currentTime, duration) => {
    const targetSession = session;
    if (!targetSession?.token) return;

    if (isOfflineMode || targetSession.token.startsWith('mock-token-')) {
      const data = mockUpdateHistoryProgress(targetSession.username, id, currentTime, duration);
      setHistoryList(data);
      return;
    }

    try {
      // Use a plain fetch (not sessionFetch) so that transient 401s from a
      // sleeping/rebooting backend (e.g. HF Space waking up) do NOT trigger
      // handleUnauthorized() and wipe the current video / log the user out.
      const fullUrl = `${apiBaseUrl}/api/history/${encodeURIComponent(id)}`;
      const res = await fetch(fullUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${targetSession.token}`
        },
        body: JSON.stringify({ currentTime, duration })
      });
      if (!isActiveSession(targetSession)) return;
      if (res.ok) {
        const data = await res.json();
        if (!isActiveSession(targetSession)) return;
        setHistoryList(data);
      }
    } catch (e) {
      // Silently ignore – progress sync is non-critical
      console.debug('Progress sync skipped (backend unreachable):', e.message);
    }
  };

  // URL Parser Helper
  const detectService = (url) => {
    const trimmed = url.trim();
    const lowerUrl = trimmed.toLowerCase();
    if (trimmed.startsWith('/') || /^[a-zA-Z]:\\/.test(trimmed)) {
      return 'local';
    }
    if (lowerUrl.startsWith('magnet:') || lowerUrl.endsWith('.torrent') || Boolean(normalizeRawInfoHash(trimmed))) {
      return 'torrent';
    }
    if (lowerUrl.includes('drive.google.com') || lowerUrl.includes('docs.google.com')) {
      return 'google';
    }
    if (
      lowerUrl.includes('onedrive.live.com') ||
      lowerUrl.includes('1drv.ms') ||
      lowerUrl.includes('sharepoint.com') ||
      lowerUrl.includes('api.onedrive.com')
    ) {
      return 'onedrive';
    }
    if (lowerUrl.startsWith('http://') || lowerUrl.startsWith('https://')) {
      return 'direct';
    }
    return 'unknown';
  };

  const handleUrlInputChange = (val) => {
    setStreamUrlInput(val);
    const service = detectService(val.trim());
    setDetectedService(service);
  };

  const parseGoogleDriveLink = (url) => {
    const reg1 = /\/file\/d\/([a-zA-Z0-9_-]+)/;
    const reg2 = /[?&]id=([a-zA-Z0-9_-]+)/;
    const match = url.match(reg1) || url.match(reg2);
    return match && match[1] ? { id: match[1] } : null;
  };

  const parseOneDriveLink = (url) => {
    try {
      if (url.includes('api.onedrive.com/v1.0/shares/')) {
        return {
          id: url.split('u!')[1].split('/')[0],
          streamUrl: url
        };
      }
      const base64Value = btoa(url);
      const safeBase64 = base64Value.replace(/\//g, '_').replace(/\+/g, '-').replace(/=+$/, '');
      return {
        id: safeBase64,
        streamUrl: `https://api.onedrive.com/v1.0/shares/u!${safeBase64}/root/content`
      };
    } catch (e) {
      console.error('OneDrive parse error', e);
      return null;
    }
  };

  // Clean up torrent cache stats polling
  const clearTorrentPolling = () => {
    if (torrentPollInterval.current) {
      clearInterval(torrentPollInterval.current);
      torrentPollInterval.current = null;
    }
  };

  // Stats polling (Simulated no-op for static deployment)
  const startTorrentStats = (infoHash) => {
    clearTorrentPolling();
  };

  const attachResumeProgress = (videoObj, resumeSource) => {
    const currentTime = Number(resumeSource?.currentTime || 0);
    const duration = Number(resumeSource?.duration || 0);
    if (currentTime > 0 && duration > 0) {
      return { ...videoObj, currentTime, duration };
    }
    return videoObj;
  };

  const loadSeqRef = useRef(0);

  const handleLogoClick = (opts = {}) => {
    const skipHistoryPush = !!opts?.skipHistoryPush;
    loadSeqRef.current += 1;
    clearTorrentPolling();
    setShowAddModal(false);
    setShowAdmin(false);
    setShowDebug(false);
    setShowSettings(false);
    setShowShortcuts(false);
    if (session.token || isOfflineMode) {
      setCurrentVideo(null);
      setIsPlayerPlaying(false);
      setMediaDuration(0);
      setNeedsTranscode(false);
      setVcodec('');
      setAcodec('');
      setBrokenMp4Index(false);
      setTorrentStats(null);
      setActiveTorrentInfo(null);
      setPlayerLoading(false);
      setPlayerLoaderMessage('');
    } else {
      setShowAuth(false);
    }
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      if (params.has('play')) {
        const cleanUrl = buildPlayUrl('');
        if (skipHistoryPush) {
          window.history.replaceState({}, '', cleanUrl);
        } else {
          window.history.pushState({}, '', cleanUrl);
        }
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  // Loading Streams
  const loadVideoFromUrl = async (url, customTitle = null, resumeSource = null) => {
    const reqId = ++loadSeqRef.current;
    clearTorrentPolling();
    setTorrentStats(null);
    setSelectedQuality('original');
    setActiveTorrentInfo(null);

    const service = detectService(url);
    if (service === 'torrent') {
      loadTorrent(url, resumeSource, reqId);
      return;
    }

    setCurrentVideo(null);
    setPlayerLoading(true);
    setPlayerLoaderMessage('Analyzing media stream...');
    logDebug(`Analyzing media stream for service: ${service}...`);
    let fileId = '';
    let streamUrl = '';

    if (service === 'google') {
      const parsed = parseGoogleDriveLink(url);
      if (!parsed) {
        addToast('Error: Could not extract Google Drive file ID.', 'error');
        setPlayerLoading(false);
        setPlayerLoaderMessage('');
        return;
      }
      fileId = parsed.id;
      setPlayerLoaderMessage('Loading Google Drive stream...');
      logDebug(`Loading Google Drive stream: ${fileId}`);

      streamUrl = `https://docs.google.com/uc?export=download&id=${fileId}`;

      setNeedsTranscode(false);
      setVcodec('h264');
      setAcodec('aac');
      setMediaDuration(0);

      const videoObj = attachResumeProgress({
        id: fileId,
        title: customTitle || `Stream - Google Drive (${new Date().toLocaleDateString()})`,
        originalUrl: url,
        streamUrl,
        rawStreamUrl: streamUrl,
        service,
        timestamp: Date.now()
      }, resumeSource);
      setCurrentVideo(videoObj);
      setPlayerLoading(false);
      setPlayerLoaderMessage('');
      addToHistory(videoObj);
    } else {
      if (service === 'local' || service === 'direct') {
        fileId = service === 'local'
          ? 'local_' + url.replace(/[^a-zA-Z0-9]/g, '_')
          : 'direct_' + url.replace(/[^a-zA-Z0-9]/g, '_');
        streamUrl = service === 'local'
          ? `/api/stream?url=${encodeURIComponent(url)}`
          : url;
      } else if (service === 'onedrive') {
        const parsed = parseOneDriveLink(url);
        if (!parsed) {
          addToast('Error: Could not parse OneDrive link.', 'error');
          setPlayerLoading(false);
          setPlayerLoaderMessage('');
          return;
        }
        fileId = parsed.id;
        streamUrl = parsed.streamUrl;
      } else {
        addToast('Unsupported media format. Please paste a valid Google Drive link, OneDrive link, Torrent Magnet URI, or direct video URL.', 'error');
        setPlayerLoading(false);
        setPlayerLoaderMessage('');
        return;
      }

      setPlayerLoaderMessage('Probing media properties...');
      logDebug(`Probing media stream: ${streamUrl}`);

      let duration = 0;
      let transc = false;
      let vc = '';
      let ac = '';
      let brokenIdx = false;

      try {
        const probeRes = await fetchWithTunnel(appendHevcQuery(`${streamApiBaseUrl}/api/probe?url=${encodeURIComponent(streamUrl)}`));
        if (probeRes.ok) {
          const meta = await probeRes.json();
          logDebug(`[Probe] Result: duration=${meta.duration}s, needsTranscode=${meta.needsTranscode}, vcodec=${meta.videoCodec}, acodec=${meta.audioCodec}`);
          duration = meta.duration || 0;
          transc = meta.needsTranscode || false;
          vc = meta.videoCodec || '';
          ac = meta.audioCodec || '';
          brokenIdx = Boolean(meta.brokenMp4Index);
        } else {
          logDebug('[Probe] Failed to probe media. Using direct fallback.');
        }
      } catch (err) {
        logDebug(`[Probe] Error: ${err.message}. Using direct fallback.`);
      }

      setNeedsTranscode(transc);
      setMediaDuration(duration);
      setVcodec(vc);
      setAcodec(ac);
      setBrokenMp4Index(brokenIdx);

      let filename = 'Direct HTTP Stream';
      try {
        const urlObj = new URL(url);
        const pathParts = urlObj.pathname.split('/');
        const lastPart = pathParts[pathParts.length - 1];
        if (lastPart) filename = decodeURIComponent(lastPart);
      } catch (e) { }

      const videoObj = attachResumeProgress({
        id: fileId,
        title: customTitle || `${service === 'local' ? url.split('/').pop() : filename} (${new Date().toLocaleDateString()})`,
        originalUrl: url,
        streamUrl: streamUrl,
        rawStreamUrl: streamUrl,
        service,
        timestamp: Date.now()
      }, resumeSource);
      setCurrentVideo(videoObj);
      setPlayerLoading(false);
      setPlayerLoaderMessage('');
      addToHistory(videoObj);
    }
  };

  const DEFAULT_TRACKERS = [
    // UDP trackers (widely used, actively maintained)
    'udp://tracker.openbittorrent.com:80/announce',
    'udp://tracker.opentrackr.org:1337/announce',
    'udp://open.stealth.si:80/announce',
    'udp://tracker.torrent.eu.org:451/announce',
    'udp://exodus.desync.com:6969/announce',
    'udp://tracker.moeking.me:6969/announce',
    'udp://open.demonii.com:1337/announce',
    'udp://tracker.tiny-vps.com:6969/announce',
    'udp://tracker.pirateparty.gr:6969/announce',
    // HTTP trackers (work in environments where UDP is blocked)
    'http://tracker.opentrackr.org:1337/announce',
    'http://tracker.openbittorrent.com:80/announce',
    'https://tracker.gbitt.info/announce',
    'https://tracker.lilithraws.org/announce',
    // WebSocket trackers (required for browser WebTorrent P2P)
    'wss://tracker.openwebtorrent.com',
    'wss://tracker.btorrent.xyz',
    'wss://tracker.fastcast.nz',
    'wss://tracker.files.fm'
  ];

  const augmentMagnetWithTrackers = (magnetUri) => {
    if (!magnetUri || !magnetUri.startsWith('magnet:?')) return magnetUri;

    // Always add missing working trackers, even if the magnet already contains some
    const existingTrackers = new Set();
    const trMatches = magnetUri.match(/tr=[^&]*/g) || [];
    for (const match of trMatches) {
      try {
        const decoded = decodeURIComponent(match.slice(3)).toLowerCase();
        existingTrackers.add(decoded);
      } catch (e) { }
    }

    const addedTrackers = [];
    for (const tracker of DEFAULT_TRACKERS) {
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

  const getStreamApiBase = () => (
    (torrentBackendUrlRef.current || streamApiBaseUrl || backendUrlRef.current || apiBaseUrl || '').trim().replace(/\/$/, '')
  );

  // Build torrent stream URL — direct by default, transcoded only when needed
  const buildTorrentServerStreamUrl = (infoHash, fileIndex = 0, forceTranscode = false, quality = 'original') => {
    const base = getStreamApiBase();
    const target = `/api/torrent/stream?infoHash=${encodeURIComponent(infoHash)}&fileIndex=${encodeURIComponent(fileIndex)}`;
    if (forceTranscode || (quality && quality !== 'original')) {
      const qualityParam = quality && quality !== 'original' ? `&quality=${encodeURIComponent(quality)}` : '';
      return `${base}/api/stream?url=${encodeURIComponent(target)}&transcode=true${qualityParam}`;
    }
    // Direct stream — no FFmpeg overhead for native h264/AAC MP4 files
    return `${base}${target}`;
  };

  const buildTorrentProbeUrl = (infoHash, fileIndex = 0) => {
    // Use relative URL for probe - the backend resolves it against itself.
    // Absolute URLs fail CORS/media-host validation on the server.
    return `/api/torrent/stream?infoHash=${encodeURIComponent(infoHash)}&fileIndex=${encodeURIComponent(fileIndex)}`;
  };

  const fetchTorrentInfo = async (magnetUri, timeoutMs = 40000) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const base = getStreamApiBase();
      const response = await fetchWithTunnel(`${base}/api/torrent/info?torrentUrl=${encodeURIComponent(magnetUri)}`, {
        signal: controller.signal
      });

      if (response.status === 202) {
        const payload = await response.json().catch(() => null);
        return { status: 'adding', infoHash: payload?.infoHash };
      }

      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        if (response.status === 502 || response.status === 503 || payload?.offline || payload?.layer === 'torrent') {
          logDebug(`[Torrent] Torrent engine offline (${response.status}): ${payload?.error || 'unreachable'}`);
          return { status: 'offline', error: payload?.error || 'Torrent engine unreachable (laptop/VM off)' };
        }
        throw new Error(payload?.error || `Torrent metadata request failed (${response.status})`);
      }

      return await response.json();
    } catch (err) {
      if (err.name === 'AbortError') {
        logDebug('[Torrent] Metadata fetch aborted after timeout. Continuing with partial torrent info.');
      } else {
        logDebug(`[Torrent] Metadata fetch failed: ${err.message}`);
      }
      return null;
    } finally {
      clearTimeout(timeout);
    }
  };

  // Poll the backend until the torrent metadata is resolved (piece count > 0),
  // then retry fetchTorrentInfo. Returns the resolved info or null on timeout.
  const waitForTorrentReady = async (infoHash, maxWaitMs = 120000, onStatus = null, isStale = null, magnetForRetry = null) => {
    const start = Date.now();
    const interval = 2500;
    let consecutiveUnavailable = 0;
    while (Date.now() - start < maxWaitMs) {
      if (isStale && isStale()) return null;
      try {
        const base = getStreamApiBase();
        const res = await fetchWithTunnel(`${base}/api/torrent/status?infoHash=${encodeURIComponent(infoHash)}&ensure=1`);
        if (isStale && isStale()) return null;
        if (res.status === 502 || res.status === 503) {
          const errPayload = await res.json().catch(() => null);
          consecutiveUnavailable += 1;
          if (res.status === 503 || errPayload?.offline || errPayload?.layer === 'torrent' || consecutiveUnavailable >= 2) {
            logDebug(`[Torrent] Torrent engine offline during status wait (${res.status}): ${errPayload?.error || 'unreachable'}`);
            return { status: 'offline', error: errPayload?.error || 'Torrent engine unreachable (laptop/VM off)' };
          }
        }
        if (res.ok) {
          consecutiveUnavailable = 0;
          const data = await res.json();
          if (onStatus && data) onStatus(data);
          if (data.pieceCount && data.pieceCount > 0) {
            // Metadata resolved — retry info endpoint for full payload
            return await fetchTorrentInfo(
              magnetForRetry || `magnet:?xt=urn:btih:${infoHash}`,
              10000
            );
          }
          if (data.status === 'error') {
            logDebug(`[Torrent] Torrent error: ${data.error}`);
            return null;
          }
        }
      } catch (e) {
        logDebug(`[Torrent] Status poll error: ${e.message}`);
      }
      await new Promise((r) => setTimeout(r, interval));
    }
    logDebug('[Torrent] Timed out waiting for torrent metadata.');
    return null;
  };

  const findPreferredTorrentFile = (files) => {
    if (!files || files.length === 0) return null;
    const videoFiles = files.filter(f => {
      const name = (f.name || f.path || '').toLowerCase();
      return name.endsWith('.mp4') || name.endsWith('.webm') || name.endsWith('.mkv') ||
        name.endsWith('.avi') || name.endsWith('.mov') || name.endsWith('.ogv') ||
        name.endsWith('.m4v') || name.endsWith('.ts');
    });
    if (videoFiles.length === 0) return files[0];
    // Sort by file length descending to select the main feature movie file over samples
    videoFiles.sort((a, b) => (b.length || 0) - (a.length || 0));
    return videoFiles[0];
  };

  const loadTorrent = async (torrentSource, resumeSource = null, explicitReqId = null, options = {}) => {
    const { skipAdultGate = false } = options || {};
    const reqId = explicitReqId ?? ++loadSeqRef.current;
    const isStale = () => reqId !== loadSeqRef.current;
    setCurrentVideo(null);
    setPlayerLoading(true);
    setPlayerLoaderMessage('Processing torrent data...');
    logDebug('Processing torrent data...');

    try {
      let info;
      let magnetUri = null;

      if (torrentSource instanceof Uint8Array || ArrayBuffer.isView(torrentSource)) {
        // Parse raw .torrent file buffer client-side
        info = await getTorrentInfoFromBuffer(torrentSource.buffer || torrentSource);
      } else if (typeof torrentSource === 'string' && torrentSource.startsWith('magnet:')) {
        // Parse magnet URI client-side
        info = parseMagnetUri(torrentSource);
        magnetUri = augmentMagnetWithTrackers(torrentSource);
      } else if (typeof torrentSource === 'string' && normalizeRawInfoHash(torrentSource)) {
        // Raw infohash (40-char hex or 32-char Base32)
        info = {
          name: 'Torrent Stream',
          infoHash: normalizeRawInfoHash(torrentSource),
          files: []
        };
        magnetUri = augmentMagnetWithTrackers(`magnet:?xt=urn:btih:${info.infoHash}&dn=${encodeURIComponent(info.name)}`);
      } else {
        throw new Error('Unsupported torrent source format. Please use magnet links or upload .torrent files.');
      }

      if (!magnetUri) {
        magnetUri = `magnet:?xt=urn:btih:${info.infoHash}&dn=${encodeURIComponent(info.name)}`;
      }

      if (
        !skipAdultGate &&
        !hasAdultConsent(info.infoHash) &&
        isAdultTorrentCandidate({
          infoHash: info.infoHash,
          title: info.name,
          magnetUri,
          files: info.files
        })
      ) {
        setPlayerLoading(false);
        setPlayerLoaderMessage('');
        setCurrentVideo(null);
        setTorrentStats(null);
        setActiveTorrentInfo(null);
        setPendingAdultGate({
          infoHash: info.infoHash,
          title: cleanMovieTitle(info.name || 'Torrent Title') || info.name || 'Torrent Title',
          torrentSource,
          resumeSource
        });
        return;
      }

      // If resuming from history, use the saved torrentFileIndex to ensure we play the same file
      const resumeFileIndex = (resumeSource && typeof resumeSource.torrentFileIndex === 'number')
        ? resumeSource.torrentFileIndex
        : null;

      const initialInfo = {
        ...info,
        files: info.files || []
      };
      setActiveTorrentInfo(initialInfo);

      // Use saved file index from history if available, otherwise find preferred file
      // Validate that the saved index points to a video file (not subtitle/image)
      // Only validate if files are already loaded (e.g. .torrent file upload).
      // For magnet links, files may not be populated yet - skip validation and
      // let the backend metadata fetch handle it, then resume logic in the
      // fetchTorrentInfo callback will use the saved index correctly.
      const isVideoFile = (file) => {
        const name = (file.name || file.path || '').toLowerCase();
        return name.endsWith('.mp4') || name.endsWith('.webm') || name.endsWith('.mkv') ||
          name.endsWith('.avi') || name.endsWith('.mov') || name.endsWith('.ogv') ||
          name.endsWith('.m4v') || name.endsWith('.ts');
      };

      let initialFile = null;
      let initialFileIndex = 0;
      const hasFiles = initialInfo.files && initialInfo.files.length > 0;
      if (resumeFileIndex !== null && hasFiles && initialInfo.files[resumeFileIndex] && isVideoFile(initialInfo.files[resumeFileIndex])) {
        initialFile = initialInfo.files[resumeFileIndex];
        initialFileIndex = resumeFileIndex;
        logDebug(`[loadTorrent] Resuming from history using saved file index: ${initialFileIndex} (${initialFile.name})`);
      } else {
        initialFile = findPreferredTorrentFile(initialInfo.files);
        initialFileIndex = initialFile ? initialFile.index : 0;
        if (resumeFileIndex !== null && hasFiles) {
          logDebug(`[loadTorrent] Saved file index ${resumeFileIndex} was not a video file, using preferred: ${initialFileIndex} (${initialFile?.name})`);
        }
      }
      const streamUrl = buildTorrentServerStreamUrl(initialInfo.infoHash, initialFileIndex);
      const title = initialFile ? initialFile.name : initialInfo.name;

      if (initialInfo.files && initialInfo.files.length > 0) {
        const cachedProbe = initialInfo.probes?.[String(initialFileIndex)];
        if (cachedProbe && Number(cachedProbe.duration) > 0) {
          setNeedsTranscode(!!cachedProbe.needsTranscode);
          setMediaDuration(Number(cachedProbe.duration));
          setVcodec(cachedProbe.videoCodec || '');
          setAcodec(cachedProbe.audioCodec || '');
          setBrokenMp4Index(Boolean(cachedProbe.brokenMp4Index));
          logDebug(`[Torrent Probe] Using cached metadata: duration=${cachedProbe.duration}s, needsTranscode=${!!cachedProbe.needsTranscode}, brokenMp4Index=${Boolean(cachedProbe.brokenMp4Index)}`);
        } else {
          // Start with direct playback. The background probe below promotes this
          // to a transcode only when the codecs genuinely need it.
          setNeedsTranscode(false);
          setMediaDuration(Number(initialInfo.duration) > 0 ? Number(initialInfo.duration) : 0);
          setVcodec('');
          setAcodec('aac');
          setBrokenMp4Index(Boolean(cachedProbe?.brokenMp4Index));
        }

        const videoObj = attachResumeProgress({
          id: initialInfo.infoHash,
          title,
          originalUrl: magnetUri,
          streamUrl,
          rawStreamUrl: `/api/torrent/stream?infoHash=${encodeURIComponent(initialInfo.infoHash)}&fileIndex=${encodeURIComponent(initialFileIndex)}`,
          service: 'torrent',
          torrentFileIndex: initialFileIndex,
          serverTorrentReady: true,
          timestamp: Date.now()
        }, null);

        setCurrentVideo(videoObj);
        setPlayerLoading(false);
        setPlayerLoaderMessage('');
        addToHistory(videoObj);
        setTorrentStats(null);

        if (cachedProbe && Number(cachedProbe.duration) > 0) {
          return;
        }

        // Run probe in the background (wait for backend URL to be resolved)
        logDebug(`[Torrent Probe] Initiating background probe for index ${initialFileIndex}...`);
        const probeUrl = buildTorrentProbeUrl(initialInfo.infoHash, initialFileIndex);
        const runProbe = async () => {
          // Wait for backendUrl to be resolved (empty string is valid on same-origin)
          let waitCount = 0;
          while (!backendUrlResolvedRef.current && waitCount < 40) { // max 4s
            await new Promise(r => setTimeout(r, 100));
            waitCount++;
          }
          const base = getStreamApiBase();
          if (isStaticHost() && !base) {
            logDebug('[Torrent Probe] Backend URL not resolved, skipping probe');
            return;
          }
          const res = await fetchWithTunnel(appendHevcQuery(`${base}/api/probe?url=${encodeURIComponent(probeUrl)}`));
          if (res.ok) return res.json();
          throw new Error(`HTTP ${res.status}`);
        };
        runProbe()
          .then(meta => {
            // Ignore fallback results (duration=0 means probe timed out, no real metadata)
            if (!meta || typeof meta.duration === 'undefined' || meta.duration === 0) {
              logDebug('[Torrent Probe] Invalid, empty, or fallback probe result (duration=0)');
              return;
            }
            logDebug(`[Torrent Probe] Result: duration=${meta.duration}s, needsTranscode=${meta.needsTranscode}, vcodec=${meta.videoCodec}, acodec=${meta.audioCodec}`);
            const d = Number(meta.duration);
            if (d > 0) setMediaDuration(d);
            setNeedsTranscode(!!meta.needsTranscode);
            setVcodec(meta.videoCodec || '');
            // Preserve the actual source audio codec so server transcode/HLS
            // knows when audio must be converted (e.g. ac3/eac3/dts -> aac).
            setAcodec(meta.audioCodec || '');
            setBrokenMp4Index(Boolean(meta.brokenMp4Index));
          })
          .catch(err => {
            logDebug(`[Torrent Probe] Background probe failed: ${err.message}`);
          });
      } else {
        // No files yet (e.g. magnet link): open player loading stage & flow pipeline immediately
        setPlayerLoading(true);
        setPlayerLoaderMessage('Finding peers');
        setTorrentStats({
          name: initialInfo.name || 'Resolving torrent metadata…',
          status: 'adding',
          numPeers: 0,
          numSeeds: 0,
          downloadSpeed: 0,
          uploadSpeed: 0,
          progress: 0,
          piecesDownloaded: 0,
        });
      }

      if ((!initialInfo.files || initialInfo.files.length === 0) && magnetUri) {
        let waitBase = 0;
        while (!backendUrlResolvedRef.current && waitBase < 30) {
          await new Promise((r) => setTimeout(r, 100));
          waitBase++;
        }
        if (isStale()) return;
        const resolvedBase = getStreamApiBase();
        const noBackend = isOfflineMode || (isStaticHost() && !resolvedBase) || backendReachable === false;
        const infoPromise = noBackend
          ? Promise.resolve(null)
          : fetchTorrentInfo(magnetUri, 40000);

        infoPromise.then(async (backendInfo) => {
          if (isStale()) return;
          if (backendInfo && backendInfo.status === 'adding') {
            // Backend is resolving metadata in the background — poll until ready while keeping pipeline live.
            logDebug(`[Torrent] Backend adding torrent ${backendInfo.infoHash}, waiting for metadata...`);
            setPlayerLoaderMessage('Resolving torrent metadata (finding peers)...');
            const resolved = await waitForTorrentReady(
              backendInfo.infoHash,
              180000,
              (statusData) => {
                if (isStale()) return;
                setTorrentStats((prev) => ({
                  ...(prev || {}),
                  ...statusData,
                  name: statusData.name || initialInfo.name || prev?.name || 'Torrent stream',
                }));
              },
              isStale,
              magnetUri
            );
            if (isStale()) return;
            if (resolved && (resolved.infoHash === initialInfo.infoHash || resolved.status === 'offline')) {
              backendInfo = resolved;
            } else {
              backendInfo = null;
            }
          }
          if (isStale()) return;

          if (backendInfo && backendInfo.status === 'offline') {
            logDebug(`[Torrent] Torrent backend offline: ${backendInfo.error}`);
            addToast(backendInfo.error || 'Torrent server is unreachable (laptop/VM off).', 'error');
            setPlayerLoading(false);
            setPlayerLoaderMessage('');
            return;
          }

          if (backendInfo && backendInfo.infoHash === initialInfo.infoHash) {
            const mergedInfo = {
              ...initialInfo,
              name: backendInfo.name || initialInfo.name,
              duration: Number(backendInfo.duration) || initialInfo.duration || 0,
              probes: backendInfo.probes || null,
              files: backendInfo.files || initialInfo.files
            };
            if (
              !skipAdultGate &&
              !hasAdultConsent(mergedInfo.infoHash) &&
              isAdultTorrentCandidate({
                infoHash: mergedInfo.infoHash,
                title: mergedInfo.name,
                magnetUri,
                files: mergedInfo.files
              })
            ) {
              setPlayerLoading(false);
              setPlayerLoaderMessage('');
              setCurrentVideo(null);
              setTorrentStats(null);
              setActiveTorrentInfo(null);
              setPendingAdultGate({
                infoHash: mergedInfo.infoHash,
                title: cleanMovieTitle(mergedInfo.name || 'Torrent Title') || mergedInfo.name || 'Torrent Title',
                torrentSource,
                resumeSource
              });
              return;
            }
            setActiveTorrentInfo(mergedInfo);
            if (mergedInfo.files && mergedInfo.files.length > 0) {
              // Use saved file index from history if available, otherwise find preferred file
              let targetFile = null;
              let targetIndex = 0;
              if (resumeFileIndex !== null && mergedInfo.files[resumeFileIndex]) {
                targetFile = mergedInfo.files[resumeFileIndex];
                targetIndex = resumeFileIndex;
                logDebug(`[loadTorrent] Resuming from history using saved file index: ${targetIndex} (${targetFile.name})`);
              } else {
                targetFile = findPreferredTorrentFile(mergedInfo.files);
                targetIndex = targetFile ? targetFile.index : 0;
              }
              const newStreamUrl = buildTorrentServerStreamUrl(mergedInfo.infoHash, targetIndex);

              const cachedProbe = mergedInfo.probes?.[String(targetIndex)];
              if (cachedProbe && Number(cachedProbe.duration) > 0) {
                setNeedsTranscode(!!cachedProbe.needsTranscode);
                setMediaDuration(Number(cachedProbe.duration));
                setVcodec(cachedProbe.videoCodec || '');
                setAcodec(cachedProbe.audioCodec || '');
                setBrokenMp4Index(Boolean(cachedProbe.brokenMp4Index));
                logDebug(`[Torrent Probe] Using cached metadata: duration=${cachedProbe.duration}s, needsTranscode=${!!cachedProbe.needsTranscode}, vcodec=${cachedProbe.videoCodec}, acodec=${cachedProbe.audioCodec}`);
              } else {
                // Start with direct playback; the background probe below decides
                // whether this torrent truly needs re-encoding (e.g. HEVC/x265).
                setNeedsTranscode(false);
                setMediaDuration(Number(mergedInfo.duration) > 0 ? Number(mergedInfo.duration) : 0);
                setVcodec('');  // empty -> server won't -c:v copy unsupported HEVC
                setAcodec('');  // populated once probe identifies source audio codec
                setBrokenMp4Index(Boolean(cachedProbe?.brokenMp4Index));
              }

              const videoObj = attachResumeProgress({
                id: mergedInfo.infoHash,
                title: targetFile ? targetFile.name : mergedInfo.name,
                originalUrl: magnetUri,
                streamUrl: newStreamUrl,
                rawStreamUrl: `/api/torrent/stream?infoHash=${encodeURIComponent(mergedInfo.infoHash)}&fileIndex=${encodeURIComponent(targetIndex)}`,
                service: 'torrent',
                torrentFileIndex: targetIndex,
                serverTorrentReady: !!(backendInfo.cached || (backendInfo.files && backendInfo.files.length > 0)),
                timestamp: Date.now()
              }, resumeSource);

              setCurrentVideo(videoObj);
              setPlayerLoading(false);
              setPlayerLoaderMessage('');
              addToHistory(videoObj);

              logDebug(`[Torrent Background] Server torrent stream ready: ${newStreamUrl}`);

              if (!(cachedProbe && Number(cachedProbe.duration) > 0)) {
                // Probe in the background so native sources stay direct-play and
                // only genuinely unsupported codecs switch to server transcoding.
                const magnetProbeUrl = buildTorrentProbeUrl(mergedInfo.infoHash, targetIndex);
                const runMagnetProbe = async () => {
                  let waitCount = 0;
                  while (!backendUrlResolvedRef.current && waitCount < 40) {
                    await new Promise(r => setTimeout(r, 100));
                    waitCount++;
                  }
                  const base = getStreamApiBase();
                  if (isStaticHost() && !base) return;
                  const res = await fetchWithTunnel(appendHevcQuery(`${base}/api/probe?url=${encodeURIComponent(magnetProbeUrl)}`));
                  if (res.ok) return res.json();
                  throw new Error(`HTTP ${res.status}`);
                };
                runMagnetProbe()
                  .then(meta => {
                    // Ignore fallback results (duration=0 means probe timed out, no real metadata)
                    if (!meta || typeof meta.duration === 'undefined' || meta.duration === 0) {
                      logDebug('[Torrent Probe] Invalid, empty, or fallback probe result (duration=0)');
                      return;
                    }
                    logDebug(`[Torrent Probe] Result: duration=${meta.duration}s, needsTranscode=${meta.needsTranscode}, vcodec=${meta.videoCodec}, acodec=${meta.audioCodec}`);
                    const d = Number(meta.duration);
                    if (d > 0) setMediaDuration(d);
                    setNeedsTranscode(!!meta.needsTranscode);
                    setVcodec(meta.videoCodec || '');
                    setAcodec(meta.audioCodec || '');
                    setBrokenMp4Index(Boolean(meta.brokenMp4Index));
                  })
                  .catch(err => logDebug(`[Torrent Probe] Background probe failed: ${err.message}`));
              }
            } else {
              addToast('No files found in torrent.', 'error');
              setPlayerLoading(false);
            }
          } else if (isOfflineMode || (isStaticHost() && (!apiBaseUrl || backendReachable === false))) {
            // Only force browser P2P if backend is genuinely offline/unreachable on static hosts
            logDebug('[Torrent] Backend unreachable on static host. Falling back to browser P2P mode.');
            const p2pFileIndex = (resumeFileIndex !== null) ? resumeFileIndex : 0;
            const videoObj = attachResumeProgress({
              id: initialInfo.infoHash,
              title: initialInfo.name || 'Torrent Stream',
              originalUrl: magnetUri,
              streamUrl: magnetUri,
              rawStreamUrl: magnetUri,
              service: 'torrent',
              torrentFileIndex: p2pFileIndex,
              forceBrowserP2P: true,
              timestamp: Date.now()
            }, resumeSource);
            setCurrentVideo(videoObj);
            setPlayerLoading(false);
            setPlayerLoaderMessage('');
            addToHistory(videoObj);
            addToast('Streaming via browser P2P', 'info');
          } else {
            // Backend server is available: use server torrent stream route so FFmpeg transcodes MKV/H.265 files for full video display
            logDebug('[Torrent] Using server stream route for torrent playback.');
            const serverFileIndex = (resumeFileIndex !== null) ? resumeFileIndex : 0;
            const newStreamUrl = buildTorrentServerStreamUrl(initialInfo.infoHash, serverFileIndex);
            setNeedsTranscode(false);
            const videoObj = attachResumeProgress({
              id: initialInfo.infoHash,
              title: initialInfo.name || 'Torrent Stream',
              originalUrl: magnetUri,
              streamUrl: newStreamUrl,
              rawStreamUrl: `/api/torrent/stream?infoHash=${encodeURIComponent(initialInfo.infoHash)}&fileIndex=${encodeURIComponent(serverFileIndex)}`,
              service: 'torrent',
              torrentFileIndex: serverFileIndex,
              timestamp: Date.now()
            }, resumeSource);
            setCurrentVideo(videoObj);
            setPlayerLoading(false);
            setPlayerLoaderMessage('');
            addToHistory(videoObj);
          }
        }).catch((err) => {
          logDebug(`[Torrent] Background metadata fetch failed: ${err.message}`);
          addToast('Failed to resolve torrent metadata.', 'error');
          setPlayerLoading(false);
        });
      }
    } catch (err) {
      logDebug(`Torrent load failed: ${err.message}`);
      addToast(err.message || 'Torrent stream initialization failed.', 'error');
      setPlayerLoading(false);
      setPlayerLoaderMessage('');
    }
  };

  const selectTorrentFile = (info, file) => {
    logDebug(`Switching to torrent file: "${file.name}"`);
    const magnetUri = `magnet:?xt=urn:btih:${info.infoHash}&dn=${encodeURIComponent(info.name)}`;
    const streamUrl = buildTorrentServerStreamUrl(info.infoHash, file.index);

    // Direct play first; the background probe promotes to transcode if needed.
    setNeedsTranscode(false);
    setMediaDuration(0);
    setVcodec('');
    setAcodec('');
    setBrokenMp4Index(false);

    const directTorrentUrl = `/api/torrent/stream?infoHash=${encodeURIComponent(info.infoHash)}&fileIndex=${encodeURIComponent(file.index)}`;
    const videoObj = {
      id: info.infoHash,
      title: file.name,
      originalUrl: magnetUri,
      streamUrl,
      rawStreamUrl: directTorrentUrl,
      service: 'torrent',
      torrentFileIndex: file.index,
      serverTorrentReady: true,
      timestamp: Date.now()
    };
    setCurrentVideo(videoObj);
    addToHistory(videoObj);

    // Perform probe asynchronously in the background
    logDebug(`[Torrent File Probe] Initiating background probe for index ${file.index}...`);
    const probeUrl = buildTorrentProbeUrl(info.infoHash, file.index);
    fetchWithTunnel(appendHevcQuery(`${streamApiBaseUrl}/api/probe?url=${encodeURIComponent(probeUrl)}`))
      .then(res => {
        if (res.ok) return res.json();
        throw new Error(`HTTP ${res.status}`);
      })
      .then(meta => {
        logDebug(`[Torrent File Probe] Result: duration=${meta.duration}s, needsTranscode=${meta.needsTranscode}`);
        const d = Number(meta.duration);
        if (d > 0) setMediaDuration(d);
        setNeedsTranscode(!!meta.needsTranscode);
        setVcodec(meta.videoCodec || '');
        setAcodec(meta.audioCodec || '');
        setBrokenMp4Index(Boolean(meta.brokenMp4Index));
      })
      .catch(err => {
        logDebug(`[Torrent File Probe] Background probe failed: ${err.message}`);
      });
  };

  const handleFormSubmit = (e) => {
    e.preventDefault();
    const url = streamUrlInput.trim();
    if (!url) return;
    loadVideoFromUrl(url);
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const pasteFromClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      handleUrlInputChange(text);
      addToast('URL pasted from clipboard', 'info');
    } catch (err) {
      addToast('Clipboard blocked. Paste manually using Cmd+V/Ctrl+V.', 'error');
    }
  };

  const clearInput = () => {
    setStreamUrlInput('');
    setDetectedService('unknown');
    clearTorrentPolling();
    setTorrentStats(null);
  };

  // Keyboard Shortcuts handler query params
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.has('debug') || params.get('debug') === 'true') {
      setShowDebug(true);
    }
  }, []);

  // Show loading while backend URL is being resolved (only on static hosts)
  if (!backendUrlResolved && isStaticHost()) {
    return (
      <div className="app-container" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', background: 'var(--bg)' }}>
        <div style={{ textAlign: 'center', color: 'var(--ink-soft)' }}>
          <div className="spinner" style={{ width: '40px', height: '40px', border: '3px solid var(--border)', borderTopColor: 'var(--accent-primary)', borderRadius: '50%', animation: 'spin 1s linear infinite', margin: '0 auto 1rem' }} />
          <p>Loading configuration...</p>
        </div>
      </div>
    );
  }

  const handleDeclineAdultGate = (showMessage = false) => {
    const infoHash = pendingAdultGate?.infoHash;
    setPendingAdultGate(null);
    clearInput();
    if (infoHash && historyList.some((h) => String(h.id).toLowerCase() === String(infoHash).toLowerCase())) {
      void deleteHistoryItem(infoHash);
    }
    if (showMessage) {
      addToast('Title not added — requires 18+ confirmation.', 'info');
    }
    handleLogoClick();
  };

  return (
    <div ref={appRootRef} className={`app-container ${isPlayerPlaying ? 'lights-down' : ''}`} onDragOver={(e) => { e.preventDefault(); setDragOver(true); }} onDragLeave={() => setDragOver(false)} onDrop={async (e) => {
      e.preventDefault();
      setDragOver(false);
      const files = e.dataTransfer.files;
      if (files && files.length > 0) {
        const file = files[0];
        if (file.name.endsWith('.torrent')) {
          logDebug(`Torrent dropped: ${file.name}`);
          addToast(`Reading file: ${file.name}`, 'info');
          const reader = new FileReader();
          reader.onload = (evt) => {
            const buffer = new Uint8Array(evt.target.result);
            loadTorrent(buffer);
          };
          reader.readAsArrayBuffer(file);
        } else if (file.type.startsWith('video/') || ['.mp4', '.mkv', '.mov', '.webm', '.avi'].some(ext => file.name.toLowerCase().endsWith(ext))) {
          logDebug(`Local video dropped: ${file.name}`);
          addToast(`Loading local file: ${file.name}`, 'info');
          const localUrl = URL.createObjectURL(file);
          const videoObj = {
            id: 'local_' + Date.now(),
            title: file.name,
            originalUrl: localUrl,
            streamUrl: localUrl,
            service: 'local',
            timestamp: Date.now()
          };
          setCurrentVideo(videoObj);
        } else {
          addToast('Please drop a valid .torrent or video file.', 'error');
        }
      }
    }}>
      <FluidCinemaBackdrop reduceMotion={disableFx} />

      {/* Dynamic Toast Container */}
      <div className="toast-container">
        {toasts.map(t => (
          <div key={t.id} className={`toast-item ${t.exit ? 'exit' : ''}`}>
            {t.type === 'success' && <CheckCircle2 size={16} style={{ color: 'var(--accent-secondary)' }} />}
            {t.type === 'error' && <AlertCircle size={16} style={{ color: '#ef4444' }} />}
            {t.type === 'info' && <Info size={16} style={{ color: 'var(--accent-primary)' }} />}
            <span>{t.message}</span>
          </div>
        ))}
      </div>

      {/* Header */}
      <header className="app-header">
        <div className="header-inner">
          <div className="header-logo">
            <button
              type="button"
              className="header-logo-btn"
              onClick={handleLogoClick}
              aria-label={(session.token || isOfflineMode) ? 'Back to movie carousel' : 'RawStream home'}
              title={(session.token || isOfflineMode) ? 'Back to library carousel' : 'RawStream home'}
            >
              <BrandMark className="logo-icon rs-brand-mark" />
              <h1>Raw<span>Stream</span></h1>
            </button>
            {isOfflineMode && (
              <span className="demo-mode-badge" style={{
                background: 'rgba(245, 158, 11, 0.15)',
                border: '1px solid rgba(245, 158, 11, 0.3)',
                color: '#f59e0b',
                padding: '0.15rem 0.5rem',
                borderRadius: '12px',
                fontSize: '0.7rem',
                fontWeight: '600',
                marginLeft: '0.75rem',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                whiteSpace: 'nowrap'
              }}>
                Demo
              </span>
            )}
            {!isOfflineMode && backendReachable === false && (
              <span className="demo-mode-badge" style={{
                background: 'rgba(239, 68, 68, 0.15)',
                border: '1px solid rgba(239, 68, 68, 0.3)',
                color: '#ef4444',
                padding: '0.15rem 0.5rem',
                borderRadius: '12px',
                fontSize: '0.7rem',
                fontWeight: '600',
                marginLeft: '0.75rem',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                whiteSpace: 'nowrap'
              }}>
                Server Offline
              </span>
            )}
          </div>
          <div className="header-actions">
            {(session.token || isOfflineMode) && (
              <button
                type="button"
                id="open-add-link-btn"
                className="header-btn header-add-btn"
                onClick={() => setShowAddModal(true)}
              >
                <Plus size={16} />
                <span>Add link</span>
              </button>
            )}
            {!session.token && !isOfflineMode && (
              <button
                type="button"
                className="header-btn header-signin-btn"
                onClick={() => setShowAuth(true)}
              >
                <span>Sign in</span>
              </button>
            )}
            {session.token && (
              <div className="user-profile-badge">
                <User size={15} />
                <span>{session.username}</span>
                <button className="logout-btn" aria-label="Log out" title="Log Out" onClick={handleClearSession}>
                  <LogOut size={15} />
                  <span>Log Out</span>
                </button>
              </div>
            )}
            {session.isAdmin && (
              <button className="header-btn" aria-label="Open admin dashboard" title="Admin Dashboard" onClick={() => setShowAdmin(true)}>
                <HardDrive size={16} />
                <span>Admin</span>
              </button>
            )}
            {session.isAdmin && (
              <button className={`header-btn ${showDebug ? 'active' : ''}`} aria-label="Toggle debug logs" title="Toggle Debug Logs" onClick={() => setShowDebug(!showDebug)}>
                <FileText size={16} />
                <span>Debug</span>
              </button>
            )}
            <button className="header-btn help-header-btn" aria-label="Keyboard shortcuts" title="Keyboard shortcuts" onClick={() => setShowShortcuts(true)}>
              <HelpCircle size={16} />
              <span>Shortcuts</span>
            </button>
            <button className="header-btn" aria-label="Open settings" title="Open Settings" onClick={() => setShowSettings(true)}>
              <Settings size={16} />
              <span>Settings</span>
            </button>
          </div>
        </div>
      </header>

      {/* Friendly failure when the backend can't be reached */}
      {!isOfflineMode && apiBaseUrl && backendReachable === false && (
        <div className="glass-panel" style={{
          background: 'rgba(239, 68, 68, 0.1)',
          border: '1px solid rgba(239, 68, 68, 0.3)',
          borderRadius: '8px',
          padding: '1.5rem',
          margin: '1rem',
          color: '#1a1a1a'
        }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.75rem', marginBottom: '1rem' }}>
            <span style={{ fontSize: '1.5rem' }}>⚠️</span>
            <div>
              <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: '600' }}>Can't reach the server</h3>
              <p style={{ margin: '0.25rem 0 0 0', fontSize: '0.85rem', color: 'var(--muted)' }}>
                Check that Tailscale is connected on this device, or try Browser P2P.
              </p>
            </div>
          </div>
          <p style={{ margin: '0 0 1rem 0', fontSize: '0.85rem', color: 'var(--muted)' }}>
            Backend: <code style={{ color: 'var(--accent-primary)' }}>{apiBaseUrl}</code>
          </p>
          <button
            onClick={() => {
              setBackendReachable(null);
              void (async () => {
                try {
                  const res = await fetchWithTunnel(`${apiBaseUrl}/api/config`);
                  if (res.ok) {
                    setBackendReachable(true);
                    addToast('Server reachable ✅', 'success');
                  } else {
                    setBackendReachable(false);
                    addToast('Still unreachable', 'error');
                  }
                } catch {
                  setBackendReachable(false);
                  addToast('Still unreachable', 'error');
                }
              })();
            }}
            style={{
              background: 'var(--accent-primary)',
              border: 'none',
              borderRadius: '6px',
              padding: '0.5rem 1rem',
              color: '#ffffff',
              fontSize: '0.85rem',
              fontWeight: '500',
              cursor: 'pointer'
            }}
          >
            Retry
          </button>
        </div>
      )}

      {/* Logged-out Landing Page vs Main Content Layout */}
      {!session.token && !isOfflineMode ? (
        <LandingPage onSignIn={() => setShowAuth(true)} reduceMotion={disableFx} />
      ) : (
        <div className={`main-layout ${showHistory ? '' : 'sidebar-collapsed'}`}>
          <main className="player-panel">
            {/* Show Add a title inline only when user has no history yet and nothing is loading, or inside the + Add link modal */}
            {(showAddModal || (!currentVideo && !playerLoading && historyList.length === 0) || dragOver) && (
              <div
                className={showAddModal ? 'add-modal-backdrop' : 'add-inline-wrap'}
                onClick={(e) => {
                  if (showAddModal && e.target === e.currentTarget) setShowAddModal(false);
                }}
              >
                <section className={`input-card ticket-window glass-panel ${dragOver ? 'drag-over' : ''} ${showAddModal ? 'is-modal-card' : ''}`}>
                  <div className="add-card-header-row">
                    <h2>Add a title</h2>
                    {showAddModal && (
                      <button
                        type="button"
                        className="close-dialog-btn"
                        aria-label="Close Add a title"
                        onClick={() => setShowAddModal(false)}
                      >
                        <X size={18} />
                      </button>
                    )}
                  </div>
                  <p className="subtitle">Paste a magnet, Drive or OneDrive link, or drop a .torrent file.</p>

                  <form
                    onSubmit={(e) => {
                      handleFormSubmit(e);
                      setShowAddModal(false);
                    }}
                    className="media-parser-form-container"
                  >
                    <div className="url-box-wrapper ticket-stub-box">
                      <input
                        id="url-input"
                        type="text"
                        value={streamUrlInput}
                        onChange={(e) => handleUrlInputChange(e.target.value)}
                        placeholder="Paste a magnet, Drive or OneDrive link, or drop a .torrent file"
                        required
                        autoFocus={showAddModal}
                        autoComplete="off"
                        aria-label="Video or Torrent Link"
                      />
                      <button type="button" className="clip-paste-action ticket-stub-btn" title="Paste from clipboard" onClick={pasteFromClipboard}>
                        <Clipboard size={14} />
                        <span className="btn-text">Paste</span>
                      </button>
                    </div>
                    <div className="controls-box-row">
                      <button id="stream-btn" type="submit" className="load-media-action cinema-primary-btn">
                        <Play size={16} fill="currentColor" />
                        Play
                      </button>
                      <button type="button" className="reset-fields-action" onClick={clearInput}>Clear</button>
                    </div>
                  </form>

                  <div className="form-metadata-row">
                    {detectedService !== 'unknown' && (
                      <div className="detection-badge">
                        <span className="badge-dot"></span>
                        <span>{
                          detectedService === 'google' ? 'Google Drive' :
                            detectedService === 'onedrive' ? 'OneDrive' :
                              detectedService === 'torrent' ? 'BitTorrent magnet' : detectedService === 'direct' ? 'Direct video' : 'Local file'
                        }</span>
                      </div>
                    )}
                    <div className="drag-drop-hint">
                      <span>Drop a <strong>.torrent</strong> or <strong>video file</strong> anywhere</span>
                    </div>
                  </div>
                </section>
              </div>
            )}

            {/* Streaming flow pipeline above the movie player */}
            {currentVideo && (
              <TorrentStats stats={torrentStats} duration={mediaDuration} isPlaying={isPlayerPlaying} />
            )}

            {/* Core Player container + Next Movie button */}
            <div className="player-stage-row">
              <Player
                currentVideo={currentVideo}
                session={session}
                mediaDuration={mediaDuration}
                setMediaDuration={setMediaDuration}
                needsTranscode={needsTranscode}
                vcodec={vcodec}
                acodec={acodec}
                selectedQuality={selectedQuality}
                setSelectedQuality={setSelectedQuality}
                historyList={historyList}
                authenticatedFetch={authenticatedFetch}
                addToast={addToast}
                logDebug={logDebug}
                playerLoading={playerLoading}
                playerLoaderMessage={playerLoaderMessage}
                onRecoverTorrent={loadTorrent}
                googleAuth={googleAuth}
                onSyncProgress={updateHistoryProgress}
                onTorrentStats={handleTorrentStats}
                torrentInfo={activeTorrentInfo}
                torrentStats={torrentStats}
                onPlayingChange={setIsPlayerPlaying}
                apiBaseUrl={streamApiBaseUrl}
                brokenMp4Index={brokenMp4Index}
                disableFx={disableFx}
              />
              {currentVideo && historyList.length > 1 && (() => {
                const curIdx = historyList.findIndex((it) => it.id === currentVideo.id || it.originalUrl === currentVideo.originalUrl);
                const nextItem = historyList[(curIdx >= 0 ? curIdx + 1 : 0) % historyList.length];
                if (!nextItem) return null;
                const nextTitle = cleanMovieTitle(nextItem.title);
                return (
                  <button
                    type="button"
                    className="player-next-btn"
                    title={`Next: ${nextTitle}`}
                    aria-label={`Play next movie: ${nextTitle}`}
                    onClick={() => {
                      handleUrlInputChange(nextItem.originalUrl);
                      loadVideoFromUrl(nextItem.originalUrl, nextItem.title, nextItem);
                    }}
                  >
                    <ChevronRight size={22} />
                  </button>
                );
              })()}
            </div>

            {/* Multi-file Torrent Explorer (only shown for multi-video packs) */}
            <TorrentFilesExplorer
              torrentInfo={activeTorrentInfo}
              onPlayFile={selectTorrentFile}
              currentVideo={currentVideo}
              apiBaseUrl={streamApiBaseUrl}
            />

            {/* 3D Cylindrical "Continue watching" carousel (hidden while a movie is opening or playing) */}
            {!currentVideo && !playerLoading && (
              <FilmStripRail
                list={historyList}
                currentVideoId={currentVideo?.id}
                isPlayerActive={false}
                reduceMotion={localStorage.getItem('rawstream_disable_fx') === 'true'}
                activeTorrentInfo={activeTorrentInfo}
                apiBaseUrl={streamApiBaseUrl}
                onSelect={(item) => {
                  const open = () => {
                    handleUrlInputChange(item.originalUrl);
                    loadVideoFromUrl(item.originalUrl, item.title, item);
                  };
                  if (typeof document !== 'undefined' && typeof document.startViewTransition === 'function' && !disableFx) {
                    document.startViewTransition(open);
                  } else {
                    open();
                  }
                }}
              />
            )}
          </main>
        </div>
      )}

      <footer className="site-footer">
        <div className="site-footer-inner">
          <p className="site-footer-credit">
            Proudly made, presented, and handled by{' '}
            <a
              href="https://github.com/abhimshr08"
              target="_blank"
              rel="noopener noreferrer"
              className="site-footer-author"
            >
              Abhishek Mishra
            </a>
          </p>
          <a
            href="https://github.com/abhimshr08/Rawstream"
            target="_blank"
            rel="noopener noreferrer"
            className="site-footer-repo"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
            </svg>
            <span>abhimshr08/Rawstream</span>
          </a>
        </div>
      </footer>

      {/* Settings Panel dialog drawer */}
      <dialog
        ref={settingsDialogRef}
        id="settings-dialog"
        className="glass-dialog settings-dialog"
        onClose={() => setShowSettings(false)}
      >
        <div className="dialog-header" style={{ padding: '1.25rem 1.5rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h3 style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', margin: 0, color: '#1a1a1a' }}>
            <Settings size={18} style={{ color: 'var(--accent-primary)' }} />
            Application Settings
          </h3>
          <button
            className="close-dialog-btn"
            aria-label="Close settings"
            onClick={() => setShowSettings(false)}
            style={{ background: 'none', border: 'none', color: 'var(--text-dimmed)', cursor: 'pointer' }}
          >
            <X size={20} />
          </button>
        </div>

        <div className="dialog-body admin-dialog-body" style={{ padding: '1.5rem', display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
          <div className="auth-input-group" style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
            <label htmlFor="settings-client-id" style={{ fontSize: '0.85rem', color: 'var(--muted)', fontWeight: '500' }}>Google OAuth Client ID</label>
            <input
              type="text"
              id="settings-client-id"
              placeholder="Paste Google OAuth Client ID here..."
              defaultValue={googleAuth.clientId || ''}
              onChange={(e) => {
                googleAuth.setClientId(e.target.value.trim());
              }}
              style={{
                background: 'var(--paper)',
                border: '1px solid var(--line)',
                borderRadius: '6px',
                padding: '0.5rem 0.75rem',
                color: '#1a1a1a',
                fontSize: '0.85rem',
                width: '100%',
                boxSizing: 'border-box'
              }}
            />
            <p style={{ fontSize: '0.72rem', color: 'var(--muted)', margin: '0.25rem 0 0 0', lineHeight: '1.4' }}>
              Configure a Google OAuth Client ID to bypass download quotas on private Google Drive files. The client ID is stored locally in your browser.
            </p>
          </div>

          <div className="auth-input-group" style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', background: 'var(--paper)', padding: '0.75rem', borderRadius: '6px', border: '1px solid var(--line)' }}>
            <label htmlFor="settings-server-address" style={{ fontSize: '0.85rem', color: 'var(--muted)', fontWeight: '500' }}>Server address</label>
            <div style={{ display: 'flex', gap: '0.5rem' }}>
              <input
                id="settings-server-address"
                placeholder="https://&lt;machine&gt;.&lt;tailnet&gt;.ts.net"
                defaultValue={serverAddressInput}
                onChange={(e) => setServerAddressInput(e.target.value.trim())}
                style={{
                  background: 'transparent',
                  border: 'none',
                  borderRadius: '4px',
                  padding: '0.4rem 0.6rem',
                  color: '#1a1a1a',
                  fontSize: '0.85rem',
                  flex: 1,
                  boxSizing: 'border-box'
                }}
              />
              <button
                onClick={() => void saveServerAddress(serverAddressInput)}
                disabled={connectionTesting}
                style={{
                  background: 'var(--accent-primary)',
                  border: 'none',
                  borderRadius: '4px',
                  padding: '0.4rem 0.8rem',
                  color: '#ffffff',
                  fontSize: '0.85rem',
                  cursor: connectionTesting ? 'not-allowed' : 'pointer',
                  fontWeight: '500'
                }}
              >
                {connectionTesting ? 'Testing…' : 'Save'}
              </button>
            </div>
            <button
              onClick={() => void testConnection(serverAddressInput || streamApiBaseUrl || apiBaseUrl)}
              disabled={connectionTesting || (!serverAddressInput && !streamApiBaseUrl && !apiBaseUrl)}
              style={{
                background: 'transparent',
                border: '1px solid var(--line)',
                borderRadius: '4px',
                padding: '0.4rem 0.8rem',
                color: '#1a1a1a',
                fontSize: '0.75rem',
                cursor: connectionTesting ? 'not-allowed' : 'pointer',
                fontWeight: '500'
              }}
            >
              {connectionTesting ? 'Testing…' : 'Test connection'}
            </button>
            {connectionTestResult === 'ok' && (
              <p style={{ fontSize: '0.72rem', color: 'var(--accent-secondary)', margin: '0.25rem 0 0 0', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                <span style={{ fontSize: '1rem' }}>✅</span> Server reachable
              </p>
            )}
            {connectionTestResult === 'fail' && connectionTestError && (
              <p style={{ fontSize: '0.72rem', color: '#ef4444', margin: '0.25rem 0 0 0', display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                <span style={{ fontSize: '1rem' }}>❌</span> {connectionTestError}
              </p>
            )}
            <p style={{ fontSize: '0.72rem', color: 'var(--muted)', margin: '0.25rem 0 0 0', lineHeight: '1.4' }}>
              Backend URL for the GitHub Pages frontend. Use your Tailscale Serve
              URL (e.g. https://&lt;machine&gt;.&lt;tailnet&gt;.ts.net) or leave blank for
              same-origin. Stored locally in your browser.
            </p>
          </div>

          {!isOfflineMode && session.token && !session.isAdmin && (
            <div className="auth-input-group" style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', background: 'var(--paper)', padding: '0.75rem', borderRadius: '6px', border: '1px solid var(--line)' }}>
              <span style={{ fontSize: '0.85rem', color: 'var(--ink)', fontWeight: '500' }}>Account Recovery Key</span>
              <span style={{ fontSize: '0.72rem', color: 'var(--muted)', lineHeight: '1.35' }}>
                Generate a one-time key (`RAW-...`) so you can reset your password if you ever forget it. Generating a new key replaces any previous one.
              </span>
              {generatedRecoveryKey && (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0.45rem 0.65rem', borderRadius: '6px', background: 'rgba(99, 102, 241, 0.08)', border: '1px solid rgba(99, 102, 241, 0.25)', fontFamily: 'monospace', fontSize: '0.85rem', fontWeight: 600 }}>
                  <span>{generatedRecoveryKey}</span>
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(generatedRecoveryKey);
                        addToast('Recovery key copied!', 'success');
                      } catch { /* ignore */ }
                    }}
                    style={{ background: 'transparent', border: '1px solid var(--line)', borderRadius: '4px', padding: '0.2rem 0.5rem', fontSize: '0.72rem', cursor: 'pointer', color: 'var(--ink)' }}
                  >
                    Copy
                  </button>
                </div>
              )}
              <button
                type="button"
                disabled={recoveryKeyLoading}
                onClick={async () => {
                  setRecoveryKeyLoading(true);
                  try {
                    const res = await sessionFetch(session, '/api/auth/recovery-key', { method: 'POST' });
                    const data = await res.json();
                    if (res.ok && data.recoveryKey) {
                      setGeneratedRecoveryKey(data.recoveryKey);
                      addToast('Recovery key generated — save it somewhere safe!', 'success');
                    } else {
                      addToast(data.error || 'Failed to generate recovery key', 'error');
                    }
                  } catch {
                    addToast('Failed to generate recovery key', 'error');
                  } finally {
                    setRecoveryKeyLoading(false);
                  }
                }}
                style={{
                  alignSelf: 'flex-start',
                  background: 'var(--accent-primary)',
                  border: 'none',
                  borderRadius: '4px',
                  padding: '0.4rem 0.8rem',
                  color: '#ffffff',
                  fontSize: '0.78rem',
                  cursor: recoveryKeyLoading ? 'not-allowed' : 'pointer',
                  fontWeight: '500'
                }}
              >
                {recoveryKeyLoading ? 'Generating…' : (generatedRecoveryKey ? 'Rotate Recovery Key' : 'Generate Recovery Key')}
              </button>
            </div>
          )}

          <div className="auth-input-group" style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: '0.75rem', background: 'var(--paper)', padding: '0.75rem', borderRadius: '6px', border: '1px solid var(--line)' }}>
            <input
              type="checkbox"
              id="settings-offline-mode"
              checked={isOfflineMode}
              onChange={(e) => {
                const checked = e.target.checked;
                setIsOfflineMode(checked);
                if (checked) {
                  localStorage.setItem('rawstream_offline_mode', 'true');
                  addToast('Switched to Offline Demo Mode (local storage)', 'info');
                } else {
                  localStorage.removeItem('rawstream_offline_mode');
                  addToast('Switched to Real Backend Mode', 'info');
                }
              }}
              style={{
                cursor: 'pointer',
                width: '16px',
                height: '16px',
                accentColor: 'var(--accent-primary)'
              }}
            />
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
              <label htmlFor="settings-offline-mode" style={{ fontSize: '0.85rem', color: 'var(--ink)', fontWeight: '500', cursor: 'pointer', margin: 0 }}>Offline Demo Mode</label>
              <span style={{ fontSize: '0.7rem', color: 'var(--muted)', lineHeight: '1.3' }}>
                Use mock browser storage instead of the Express backend database. Helpful for static previews.
              </span>
            </div>
          </div>

          <div className="auth-input-group" style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: '0.75rem', background: 'var(--paper)', padding: '0.75rem', borderRadius: '6px', border: '1px solid var(--line)' }}>
            <input
              type="checkbox"
              id="settings-disable-fx"
              checked={disableFx}
              onChange={(e) => {
                const checked = e.target.checked;
                setDisableFx(checked);
                if (checked) {
                  localStorage.setItem('rawstream_disable_fx', 'true');
                  addToast('Reduced motion enabled', 'info');
                } else {
                  localStorage.setItem('rawstream_disable_fx', 'false');
                  addToast('Reduced motion disabled', 'info');
                }
              }}
              style={{
                cursor: 'pointer',
                width: '16px',
                height: '16px',
                accentColor: 'var(--accent-primary)'
              }}
            />
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.2rem' }}>
              <label htmlFor="settings-disable-fx" style={{ fontSize: '0.85rem', color: 'var(--ink)', fontWeight: '500', cursor: 'pointer', margin: 0 }}>Reduce motion</label>
              <span style={{ fontSize: '0.7rem', color: 'var(--muted)', lineHeight: '1.3' }}>
                Disables the projector beam, dust motes, ambient glow, and view transitions.
              </span>
            </div>
          </div>

          <div style={{ borderTop: '1px solid var(--line)', paddingTop: '1.25rem', marginTop: '0.5rem' }}>
            <h4 className="dialog-danger-label">Danger Zone</h4>
            <button
              onClick={() => {
                if (window.confirm('This will wipe all local users, stream history, and settings. Are you sure?')) {
                  localStorage.clear();
                  addToast('All local storage wiped. Reloading page...', 'success');
                  setTimeout(() => window.location.reload(), 1000);
                }
              }}
              style={{
                background: 'rgba(239, 68, 68, 0.1)',
                border: '1px solid rgba(239, 68, 68, 0.3)',
                color: '#ef4444',
                padding: '0.5rem 1rem',
                borderRadius: '6px',
                fontSize: '0.85rem',
                cursor: 'pointer',
                fontWeight: '500',
                transition: 'all 0.2s'
              }}
            >
              Clear All Local Data & Reset
            </button>
          </div>
        </div>
      </dialog>

      {/* Admin Panel dialog drawer */}
      <AdminDashboard
        open={showAdmin}
        onClose={() => setShowAdmin(false)}
        authenticatedFetch={authenticatedFetch}
        addToast={addToast}
        isOfflineMode={isOfflineMode || !!session.token?.startsWith('mock-token-')}
      />

      {/* Admin Live debugger panel */}
      <DebugPanel
        show={showDebug && session.isAdmin}
        logs={debugLogs}
        onClear={() => setDebugLogs('[Logs cleared]')}
      />

      {/* Shortcuts modal dialog popup */}
      {showShortcuts && (
        <div className="shortcuts-overlay" onClick={(e) => { if (e.target === e.currentTarget) setShowShortcuts(false); }}>
          <div className="shortcuts-dialog-modal glass-panel" role="dialog" aria-modal="true" aria-labelledby="shortcuts-title" style={{ display: 'flex', flexDirection: 'column' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.2rem' }}>
              <h3 id="shortcuts-title" style={{ margin: 0, fontSize: '1.5rem' }}>Keyboard Shortcuts</h3>
              <button className="dialog-close-action" onClick={() => setShowShortcuts(false)} style={{ background: 'none', border: 'none', color: 'var(--text-dimmed)', cursor: 'pointer' }}>
                <X size={20} />
              </button>
            </div>
            <div className="shortcuts-list" style={{ display: 'flex', flexDirection: 'column', gap: '0.8rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>Play / Pause</span>
                <kbd className="kbd-key">Space</kbd>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>Rewind 10 Seconds</span>
                <kbd className="kbd-key">←</kbd>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>Forward 10 Seconds</span>
                <kbd className="kbd-key">→</kbd>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>Volume Up</span>
                <kbd className="kbd-key">↑</kbd>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>Volume Down</span>
                <kbd className="kbd-key">↓</kbd>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>Mute / Unmute</span>
                <kbd className="kbd-key">M</kbd>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>Toggle Fullscreen</span>
                <kbd className="kbd-key">F</kbd>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span>Toggle Theater Mode</span>
                <kbd className="kbd-key">T</kbd>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 18+ Explicit Consent Confirmation Modal */}
      {pendingAdultGate && (
        <div
          className="shortcuts-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="adult-gate-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) handleDeclineAdultGate(false);
          }}
        >
          <div className="shortcuts-modal glass-panel" style={{ maxWidth: '460px', width: '92vw', padding: '1.5rem' }}>
            <div className="dialog-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.85rem' }}>
              <h3 id="adult-gate-title" style={{ margin: 0, fontSize: '1.25rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <AlertCircle size={20} style={{ color: 'var(--accent-primary, #f59e0b)' }} />
                18+ Adult Content Warning
              </h3>
              <button
                type="button"
                className="dialog-close-action"
                aria-label="Decline and return home"
                onClick={() => handleDeclineAdultGate(false)}
                style={{ background: 'none', border: 'none', color: 'var(--text-dimmed)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>
            <p style={{ margin: '0 0 0.75rem 0', fontSize: '0.95rem', lineHeight: '1.5', color: 'var(--ink)' }}>
              <strong>{pendingAdultGate.title}</strong> appears to contain sexually explicit / adult (18+) material.
            </p>
            <p style={{ margin: '0 0 1.25rem 0', fontSize: '0.84rem', lineHeight: '1.45', color: 'var(--muted)' }}>
              Confirm you are 18 years or older and consent before adding this title to your library or playing it. If you decline, nothing is saved to your carousel.
            </p>
            <div style={{ display: 'flex', gap: '0.65rem', justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="reset-fields-action"
                onClick={() => handleDeclineAdultGate(true)}
              >
                Under 18 / Go back
              </button>
              <button
                type="button"
                className="load-media-action cinema-primary-btn"
                onClick={() => {
                  const gate = pendingAdultGate;
                  grantAdultConsent(gate.infoHash);
                  setPendingAdultGate(null);
                  void loadTorrent(gate.torrentSource, gate.resumeSource, null, { skipAdultGate: true });
                }}
              >
                I am 18+ — Add &amp; Play
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Existing-user Recovery Key Setup Pop-up */}
      {recoverySetupModal && !showAuth && (
        <div
          className="shortcuts-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="recovery-setup-title"
        >
          <div className="shortcuts-modal glass-panel" style={{ maxWidth: '460px', width: '92vw', padding: '1.5rem' }}>
            <div className="dialog-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.85rem' }}>
              <h3 id="recovery-setup-title" style={{ margin: 0, fontSize: '1.2rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <Key size={18} style={{ color: 'var(--accent-primary)' }} />
                {recoverySetupModal.key ? 'Save Your Recovery Key' : 'Generate a Recovery Key'}
              </h3>
              <button
                type="button"
                className="dialog-close-action"
                aria-label="Remind me later"
                onClick={() => setRecoverySetupModal(null)}
                style={{ background: 'none', border: 'none', color: 'var(--text-dimmed)', cursor: 'pointer' }}
              >
                <X size={20} />
              </button>
            </div>
            <p style={{ margin: '0 0 1rem', color: 'var(--text-muted)', fontSize: '0.9rem', lineHeight: 1.5 }}>
              {recoverySetupModal.key
                ? 'Save this one-time recovery key somewhere safe. It is the only way to reset your password if you forget it.'
                : 'Your account does not have a recovery key yet. Generate one now so you can reset your password anytime if you forget it.'}
            </p>
            {recoverySetupModal.error && (
              <p style={{ margin: '0 0 0.85rem', color: '#ef4444', fontSize: '0.85rem' }}>{recoverySetupModal.error}</p>
            )}
            {recoverySetupModal.key ? (
              <>
                <div style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.5rem',
                  padding: '0.75rem 0.9rem',
                  marginBottom: '1rem',
                  borderRadius: '10px',
                  background: 'rgba(99, 102, 241, 0.08)',
                  border: '1px solid rgba(99, 102, 241, 0.28)',
                  fontFamily: 'monospace',
                  fontSize: '0.95rem',
                  fontWeight: 600,
                  letterSpacing: '0.04em'
                }}>
                  <span>{recoverySetupModal.key}</span>
                  <button
                    type="button"
                    className="auth-switch-btn"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(recoverySetupModal.key);
                        setRecoverySetupModal((prev) => prev ? { ...prev, copied: true } : prev);
                        setTimeout(() => setRecoverySetupModal((prev) => prev ? { ...prev, copied: false } : prev), 2000);
                      } catch { /* ignore */ }
                    }}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                  >
                    {recoverySetupModal.copied ? <Check size={14} /> : <Copy size={14} />}
                    <span>{recoverySetupModal.copied ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
                <button
                  type="button"
                  className="auth-submit-btn"
                  style={{ width: '100%' }}
                  onClick={() => setRecoverySetupModal(null)}
                >
                  I saved it — Continue
                </button>
              </>
            ) : (
              <div style={{ display: 'flex', gap: '0.75rem', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="header-btn"
                  onClick={() => setRecoverySetupModal(null)}
                  disabled={recoverySetupModal.loading}
                >
                  Later
                </button>
                <button
                  type="button"
                  className="cinema-primary-btn"
                  disabled={recoverySetupModal.loading}
                  onClick={async () => {
                    setRecoverySetupModal((prev) => prev ? { ...prev, loading: true, error: '' } : prev);
                    try {
                      const res = await fetchWithTunnel(`${apiBaseUrl}/api/auth/recovery-key`, {
                        method: 'POST',
                        headers: { Authorization: `Bearer ${session.token}` }
                      });
                      const data = await res.json();
                      if (res.ok && data.success && data.recoveryKey) {
                        setRecoverySetupModal((prev) => prev ? { ...prev, key: data.recoveryKey, loading: false } : prev);
                      } else {
                        setRecoverySetupModal((prev) => prev ? { ...prev, loading: false, error: data.error || 'Could not generate recovery key.' } : prev);
                      }
                    } catch (e) {
                      setRecoverySetupModal((prev) => prev ? { ...prev, loading: false, error: 'Network error generating recovery key.' } : prev);
                    }
                  }}
                >
                  {recoverySetupModal.loading ? 'Generating...' : 'Generate Recovery Key'}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Auth Screen Overlay overlay */}
      <AuthOverlay
        show={showAuth}
        onSuccess={handleSetSession}
        apiBaseUrl={apiBaseUrl}
        isOfflineMode={isOfflineMode}
        backendReachable={backendReachable}
        onToggleOfflineMode={(val) => {
          setIsOfflineMode(val);
          if (val) {
            localStorage.setItem('rawstream_offline_mode', 'true');
          } else {
            localStorage.removeItem('rawstream_offline_mode');
          }
        }}
      />
    </div>
  );
}
// cache bust Tue Dec 15 00:33:25 IST 2026
