/**
 * HLS playback helpers.
 *
 * HLS is opt-in because it changes the playback pipeline:
 *   - `?hls=1` forces it on for this page load
 *   - `?hls=0` forces it off
 *   - TV / set-top browsers (LG webOS, Android TV, Tizen, …) enable it by default
 *
 * The choice is persisted in localStorage so a TV keeps using HLS after the
 * first load. If HLS fails fatally the player falls back to the progressive
 * fMP4 pipeline and remembers that for the rest of the session.
 */

const HLS_STORAGE_KEY = 'rawstream-hls-mode';

export function isTvBrowser() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /SmartTV|Tizen|Web0S|webOS|NetCast|BRAVIA|Android TV|Google TV|GoogleTV|AFT[A-Z0-9]|AppleTV|HbbTV|Opera TV|CrKey|Roku/i.test(ua);
}

export function getHlsMode() {
  if (typeof window === 'undefined') return 'off';
  try {
    const param = new URLSearchParams(window.location.search).get('hls');
    if (param === '1' || param === 'true') return 'on';
    if (param === '0' || param === 'false') return 'off';
  } catch (e) { /* ignore */ }
  try {
    const stored = window.localStorage.getItem(HLS_STORAGE_KEY);
    if (stored === 'on' || stored === 'off') return stored;
  } catch (e) { /* ignore */ }
  return isTvBrowser() ? 'on' : 'off';
}

export function setHlsMode(mode) {
  try {
    window.localStorage.setItem(HLS_STORAGE_KEY, mode === 'on' ? 'on' : 'off');
  } catch (e) { /* ignore */ }
}

export function buildHlsPlaylistUrl({ apiBaseUrl = '', infoHash, fileIndex = 0, duration = 0, vcodec = '', acodec = '' }) {
  const params = new URLSearchParams({
    infoHash,
    fileIndex: String(fileIndex),
    vcodec: vcodec || '',
    acodec: acodec || ''
  });
  if (Number(duration) > 0) params.set('duration', Number(duration).toFixed(3));
  return `${apiBaseUrl}/api/hls/playlist.m3u8?${params.toString()}`;
}
