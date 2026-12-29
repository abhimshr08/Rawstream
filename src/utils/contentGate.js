// Explicit 18+ content detection & consent helpers.
// Prevents unconfirmed adult torrents from entering history, carousel, or playback.

const CONSENT_STORAGE_KEY = 'rawstream_adult_consent_hashes';

const ADULT_WORD_PATTERNS = [
  /\bxxx\b/i,
  /\bnsfw\b/i,
  /\bporn(o|ography|hub)?\b/i,
  /\bhentai\b/i,
  /\berotica\b/i,
  /\bonlyfans\b/i,
  /\bsexart\b/i,
  /\bxfans\b/i,
  /\bbrazzers\b/i,
  /\bxhamster\b/i,
  /\bxvideos\b/i,
  /\bxnxx\b/i,
  /\bmetart\b/i,
  /\btushy\b/i,
  /\bblacked(raw)?\b/i,
  /\bvixen\b/i,
  /\bnaughty\s*(america|athome)?\b/i,
  /\bbangbros\b/i,
  /\brealitykings\b/i,
  /\bmissax\b/i,
  /\bmofos\b/i,
  /\bcumshot\b/i,
  /\bcumpilation\b/i,
  /\bcreampie\b/i,
  /\bbukkake\b/i,
  /\bgangbang\b/i,
  /\bblowjob\b/i,
  /\bhandjob\b/i,
  /\bfootjob\b/i,
  /\banal\b/i,
  /\bpounding\b/i,
  /\bmilf\b/i,
  /\bbig\s*titty\b/i,
  /\bstep\s*sis\b/i,
  /\bstepsis\b/i,
  /\bstep\s*bro\b/i,
  /\bstepbro\b/i,
  /\bfuck(ing)?\b/i,
  /\b18\+\b/i
];

export function isAdultContentText(text) {
  if (!text || typeof text !== 'string') return false;
  let normalized = text;
  try {
    normalized = decodeURIComponent(text);
  } catch (_) {}
  normalized = normalized.replace(/[._+/]+/g, ' ');
  return ADULT_WORD_PATTERNS.some((rx) => rx.test(normalized));
}

export function isAdultTorrentCandidate({ infoHash, title, magnetUri, files } = {}) {
  if (isAdultContentText(title)) return true;
  if (isAdultContentText(magnetUri)) return true;
  if (Array.isArray(files)) {
    for (const f of files) {
      if (isAdultContentText(f?.name || f?.path || '')) return true;
    }
  }
  return false;
}

export function hasAdultConsent(infoHash) {
  if (!infoHash) return false;
  try {
    const raw = window.sessionStorage.getItem(CONSENT_STORAGE_KEY);
    if (!raw) return false;
    const set = JSON.parse(raw);
    return Array.isArray(set) && set.includes(String(infoHash).toLowerCase());
  } catch (_) {
    return false;
  }
}

export function grantAdultConsent(infoHash) {
  if (!infoHash) return;
  const clean = String(infoHash).toLowerCase();
  try {
    const raw = window.sessionStorage.getItem(CONSENT_STORAGE_KEY);
    const list = raw ? JSON.parse(raw) : [];
    const next = Array.isArray(list) ? [...new Set([...list, clean])].slice(-100) : [clean];
    window.sessionStorage.setItem(CONSENT_STORAGE_KEY, JSON.stringify(next));
  } catch (_) {}
}
