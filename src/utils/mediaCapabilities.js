/**
 * Detect whether the current browser's MediaSource supports hardware/native
 * 8-bit or 10-bit HEVC (H.265) decoding, returning URL query parameters
 * (hevc8=1 / hevc10=1) for /api/probe.
 */
export function getHevcQueryParams() {
  if (typeof window === 'undefined' || !window.MediaSource || typeof window.MediaSource.isTypeSupported !== 'function') {
    return '';
  }
  try {
    const ms = window.MediaSource;
    const hevc8 =
      ms.isTypeSupported('video/mp4; codecs="hvc1.1.6.L120.90"') ||
      ms.isTypeSupported('video/mp4; codecs="hev1.1.6.L120.90"');
    const hevc10 =
      ms.isTypeSupported('video/mp4; codecs="hvc1.2.4.L120.90"') ||
      ms.isTypeSupported('video/mp4; codecs="hev1.2.4.L120.90"');
    const params = new URLSearchParams();
    if (hevc8) params.set('hevc8', '1');
    if (hevc10) params.set('hevc10', '1');
    return params.toString();
  } catch (e) {
    return '';
  }
}

export function appendHevcQuery(url) {
  const qs = getHevcQueryParams();
  if (!qs) return url;
  return url + (url.includes('?') ? '&' : '?') + qs;
}
