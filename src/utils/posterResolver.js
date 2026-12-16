/**
 * Automatic multi-source movie & show poster resolver + coverage checker.
 * Priority:
 *   1. Non-promo embedded image inside active torrent files
 *   2. Year-aware Wikipedia REST Summary + Wikipedia Search API (CORS-enabled)
 *   3. iTunes Movie Search API (CORS-enabled)
 *   4. TVMaze Search API (CORS-enabled, series fallback)
 */

export const POSTER_CACHE_KEY = 'rawstream_poster_cache_v2';
const PROMO_BANNER_RE = /(yts|yify|rarbg|official[\s._-]*site|torrent|sample)/i;

export function cleanMovieTitle(raw = '') {
  let t = String(raw)
    .replace(/\.(mp4|mkv|avi|mov|webm|m4v|ts|srt)$/i, '')
    .replace(/[._]+/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .trim();

  const cut = t.search(
    /\b(19\d{2}|20\d{2}|2160p|1080p|720p|480p|4k|webrip|web-dl|bluray|bdrip|hdrip|brrip|x264|x265|hevc|h264|aac|ddp|dts|10bit|yts|rarbg)\b/i
  );
  if (cut > 2) {
    t = t.slice(0, cut);
  }
  t = t.replace(/[-–—\s]+$/g, '').trim();
  return (
    t ||
    String(raw)
      .replace(/\.(mp4|mkv|avi|mov|webm|srt)$/i, '')
      .replace(/[._]+/g, ' ')
      .trim() ||
    'Untitled stream'
  );
}

export function extractMovieYear(raw = '') {
  const m = String(raw).match(/\b(19\d{2}|20\d{2})\b/);
  return m ? m[1] : '';
}

export function readPosterCache() {
  try {
    const parsed = JSON.parse(localStorage.getItem(POSTER_CACHE_KEY) || '{}');
    // Prune any accidentally stored empty values so missing titles are always retried
    const cleaned = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v.trim()) {
        cleaned[k] = v;
      }
    }
    return cleaned;
  } catch {
    return {};
  }
}

export function writePosterCache(cache) {
  try {
    const compact = {};
    for (const [k, v] of Object.entries(cache || {})) {
      if (typeof v === 'string' && v.trim()) {
        compact[k] = v;
      }
    }
    localStorage.setItem(POSTER_CACHE_KEY, JSON.stringify(compact));
  } catch {
    // Ignore storage quota errors
  }
}

export function invalidatePosterCacheEntry(titleKey) {
  if (!titleKey) return;
  try {
    const cache = readPosterCache();
    if (cache[titleKey]) {
      delete cache[titleKey];
      writePosterCache(cache);
    }
  } catch {
    // Ignore storage errors
  }
}

async function fetchJson(url, timeoutMs = 4500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWikiSummaryImage(pageTitle, year = '') {
  const data = await fetchJson(
    `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle)}`
  );
  if (!data) return '';
  const summaryText = `${data.description || ''} ${data.extract || ''}`.toLowerCase();
  if (/disambiguation|may refer to/.test(summaryText)) return '';
  // If we know a modern release year (>= 1980), guard against ancient/unrelated bare articles
  if (year && Number(year) >= 1980 && pageTitle === cleanMovieTitle(pageTitle)) {
    const mentionsFilmOrYear =
      summaryText.includes('film') ||
      summaryText.includes('movie') ||
      summaryText.includes(year);
    if (!mentionsFilmOrYear) return '';
  }
  return data?.originalimage?.source || data?.thumbnail?.source || '';
}

function titleTokensMatch(candidateTitle, cleanTitle) {
  const normCandidate = String(candidateTitle || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ');
  const tokens = cleanTitle
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 1);
  if (tokens.length === 0) return true;
  const check = tokens.slice(0, Math.min(2, tokens.length));
  return check.every((w) => normCandidate.includes(w));
}

/**
 * Resolve a single item's poster URL across torrent files, Wikipedia, iTunes, and TVMaze.
 * Returns { cleanTitle, year, url, source }.
 */
export async function resolvePosterForItem(
  item,
  { activeTorrentInfo = null, apiBaseUrl = '' } = {}
) {
  const cleanTitle = cleanMovieTitle(item?.title);
  const year = extractMovieYear(item?.title);
  if (!cleanTitle || cleanTitle === 'Untitled stream' || /^broken/i.test(cleanTitle)) {
    return { cleanTitle, year, url: '', source: 'skipped' };
  }

  // 1. Embedded genuine poster inside currently active torrent
  if (
    activeTorrentInfo?.infoHash &&
    item?.originalUrl?.toLowerCase().includes(activeTorrentInfo.infoHash.toLowerCase())
  ) {
    const imgFiles = (activeTorrentInfo.files || []).filter(
      (f) => /\.(png|jpe?g|webp)$/i.test(f.name || '') && !PROMO_BANNER_RE.test(f.name || '')
    );
    const preferred =
      imgFiles.find((f) => /(poster|cover|folder|front)/i.test(f.name || '')) || imgFiles[0];
    if (preferred) {
      const torrentImg = `${apiBaseUrl}/api/torrent/stream?infoHash=${encodeURIComponent(
        activeTorrentInfo.infoHash
      )}&fileIndex=${preferred.index}`;
      return { cleanTitle, year, url: torrentImg, source: 'torrent' };
    }
  }

  // 2. Wikipedia exact slugs (year-aware first)
  const slugs = year
    ? [`${cleanTitle} (${year} film)`, `${cleanTitle} (film)`, cleanTitle]
    : [`${cleanTitle} (film)`, cleanTitle];
  for (const slug of slugs) {
    const img = await fetchWikiSummaryImage(slug, year);
    if (img) {
      return { cleanTitle, year, url: img, source: `wikipedia-slug:${slug}` };
    }
  }

  // 3. Wikipedia Search API (handles punctuation like colons, casing, and subtitles)
  const wikiQueries = year
    ? [`${cleanTitle} ${year} film`, `${cleanTitle} film`]
    : [`${cleanTitle} film`, cleanTitle];
  for (const q of wikiQueries) {
    const searchData = await fetchJson(
      `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
        q
      )}&srlimit=5&format=json&origin=*`
    );
    const hits = searchData?.query?.search || [];
    for (const hit of hits) {
      if (!titleTokensMatch(hit.title, cleanTitle)) continue;
      const img = await fetchWikiSummaryImage(hit.title, year);
      if (img) {
        return { cleanTitle, year, url: img, source: `wikipedia-search:${hit.title}` };
      }
    }
  }

  // 4. iTunes Movies Search API (CORS-enabled)
  const itunesData = await fetchJson(
    `https://itunes.apple.com/search?term=${encodeURIComponent(cleanTitle)}&media=movie&limit=6`
  );
  const itunesResults = itunesData?.results || [];
  const itunesMatch =
    itunesResults.find(
      (r) =>
        titleTokensMatch(r.trackName, cleanTitle) &&
        (!year || String(r.releaseDate || '').startsWith(year))
    ) || itunesResults.find((r) => titleTokensMatch(r.trackName, cleanTitle));
  if (itunesMatch?.artworkUrl100) {
    return {
      cleanTitle,
      year,
      url: itunesMatch.artworkUrl100.replace(/100x100bb\./, '800x800bb.'),
      source: 'itunes',
    };
  }

  // 5. TVMaze fallback for TV series
  const tvmazeData = await fetchJson(
    `https://api.tvmaze.com/search/shows?q=${encodeURIComponent(cleanTitle)}`
  );
  const tvmazeShow = Array.isArray(tvmazeData)
    ? tvmazeData.find((entry) => titleTokensMatch(entry?.show?.name, cleanTitle))?.show
    : null;
  const tvmazeImg = tvmazeShow?.image?.original || tvmazeShow?.image?.medium || '';
  if (tvmazeImg) {
    return { cleanTitle, year, url: tvmazeImg, source: 'tvmaze' };
  }

  return { cleanTitle, year, url: '', source: 'missing' };
}

/**
 * Audit poster coverage across a list of carousel items.
 * Returns { total, withPoster, missingCount, missingTitles, items }.
 */
export function auditPosterCoverage(items = [], posterMap = {}, loadedImgs = null) {
  const reportItems = (items || []).map((item) => {
    const cleanTitle = cleanMovieTitle(item?.title);
    const url = posterMap?.[cleanTitle] || '';
    const loadedImg = url && loadedImgs ? loadedImgs.get(url) : null;
    const isLoaded = loadedImgs ? Boolean(loadedImg && loadedImg.complete && loadedImg.naturalWidth > 0) : Boolean(url);
    return {
      rawTitle: item?.title || '',
      cleanTitle,
      hasPosterUrl: Boolean(url),
      isImageLoaded: isLoaded,
      url,
    };
  });
  const missingTitles = reportItems
    .filter((entry) => !entry.hasPosterUrl)
    .map((entry) => entry.cleanTitle);
  return {
    total: reportItems.length,
    withPoster: reportItems.length - missingTitles.length,
    missingCount: missingTitles.length,
    missingTitles,
    items: reportItems,
  };
}
