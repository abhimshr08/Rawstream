import { chromium } from 'playwright';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function run() {
  console.log('=== UAT Test: Christmas Carol Torrent on GitHub Pages ===');
  console.log('Target URL: https://abhimshr08.github.io/Rawstream/');

  const browser = await chromium.launch({
    headless: false,
    args: ['--disable-features=site-per-process', '--autoplay-policy=no-user-gesture-required']
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });

  // Pre-load a dev session so the UI skips sign-in overlay
  // Use a mock token that the backend will recognize as local/dev
  await context.addInitScript(() => {
    try {
      localStorage.setItem('rawstream_session_username', 'uat_tester');
      localStorage.setItem('rawstream_session_token', 'mock-token-uat-tester');
      localStorage.setItem('rawstream_session_is_admin', 'true');
    } catch (e) {}
  });
  const page = await context.newPage();

  page.on('console', msg => console.log('[browser console]', msg.type(), msg.text()));
  page.on('pageerror', err => console.error('[browser pageerror]', err));
  page.on('requestfailed', req => console.log('[request failed]', req.url(), req.failure()?.errorText));
  page.on('response', resp => {
    if (resp.url().includes('/api/') && resp.status() >= 400) {
      console.log('[api error]', resp.status(), resp.url());
    }
    if (resp.url().includes('/torrent/stream')) {
      console.log('[torrent stream response]', resp.status(), resp.url(), resp.headers()['content-type'], resp.headers()['content-length']);
    }
  });

  console.log('Navigating to GitHub Pages...');
  await page.goto('https://abhimshr08.github.io/Rawstream/', { waitUntil: 'domcontentloaded', timeout: 60000 });

  // Wait for app to fully load
  await page.waitForTimeout(2000);

  // Check backend connection status
  const backendStatus = await page.evaluate(() => {
    const badge = document.querySelector('.demo-mode-badge');
    return badge ? badge.textContent : 'unknown';
  });
  console.log('Backend status badge:', backendStatus);

  // The magnet link to test
  const magnet = 'magnet:?xt=urn:btih:9625ABF2956D8B528BFD2BC583F4DB659DE98E6A&dn=A.Christmas.Carol.2009.1080p.BluRay.H264.AAC-GoodFilms&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337&tr=udp%3A%2F%2Fopen.stealth.si%3A80%2Fannounce&tr=udp%3A%2F%2Ftracker.torrent.eu.org%3A451%2Fannounce&tr=udp%3A%2F%2Ftracker.bittor.pw%3A1337%2Fannounce&tr=udp%3A%2F%2Fpublic.popcorn-tracker.org%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.dler.org%3A6969%2Fannounce&tr=udp%3A%2F%2Fexodus.desync.com%3A6969&tr=udp%3A%2F%2Fopen.demonii.com%3A1337%2Fannounce&tr=udp%3A%2F%2Fglotorrents.pw%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.coppersurfer.tk%3A6969&tr=udp%3A%2F%2Ftorrent.gresille.org%3A80%2Fannounce&tr=udp%3A%2F%2Fp4p.arenabg.com%3A1337&tr=udp%3A%2F%2Ftracker.internetwarriors.net%3A1337&tr=udp%3A%2F%2Ftracker.openbittorrent.com%3A80%2Fannounce&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=udp%3A%2F%2Fexodus.desync.com%3A6969&tr=udp%3A%2F%2Ftracker.moeking.me%3A6969&tr=udp%3A%2F%2Ftracker.tiny-vps.com%3A6969&tr=udp%3A%2F%2Ftracker.pirateparty.gr%3A6969&tr=http%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce&tr=http%3A%2F%2Ftracker.openbittorrent.com%3A80%2Fannounce&tr=https%3A%2F%2Ftracker.gbitt.info%2Fannounce&tr=https%3A%2F%2Ftracker.lilithraws.org%2Fannounce&tr=wss%3A%2F%2Ftracker.openwebtorrent.com&tr=wss%3A%2F%2Ftracker.btorrent.xyz&tr=wss%3A%2F%2Ftracker.fastcast.nz&tr=wss%3A%2F%2Ftracker.files.fm';

  console.log('Pasting magnet link...');
  const input = await page.$('input[type="text"]');
  const submit = await page.$('button[type="submit"]');
  if (!input || !submit) throw new Error('UI elements not found');

  await input.fill(magnet);
  await submit.click({ force: true });

  console.log('Waiting for torrent processing...');

  // Monitor for video element appearance and playback
  let playing = false;
  let videoState = null;
  let lastLogTime = 0;

  for (let i = 0; i < 180; i++) { // 180 seconds max
    await page.waitForTimeout(1000);

    const state = await page.evaluate(() => {
      const v = document.querySelector('video');
      if (!v) return { exists: false };

      // Also check for torrent files explorer
      const filesList = document.querySelector('.torrent-files-explorer') || document.querySelector('[data-testid="torrent-files"]');
      const fileCount = filesList ? filesList.querySelectorAll('li, .file-item, [role="listitem"]').length : 0;

      // Check for error toasts
      const errorToast = document.querySelector('.toast-item.exit .error, .toast-item[style*="ef4444"]');
      // Check video error
      const videoError = v ? v.error ? { code: v.error.code, message: v.error.message } : null : null;

      return {
        exists: true,
        readyState: v.readyState,
        currentTime: v.currentTime,
        paused: v.paused,
        src: v.currentSrc,
        duration: v.duration,
        fileCount,
        errorToast: errorToast ? errorToast.textContent : null,
        videoError
      };
    });

    if (state.exists) {
      const now = Date.now();
      if (now - lastLogTime > 5000) { // Log every 5 seconds
        console.log(`[t=${i}s] Video state:`, state);
        lastLogTime = now;
      }

      if (!state.paused && state.currentTime > 0) {
        console.log('✅ Video started playing!');
        playing = true;
        break;
      }

      if (state.errorToast) {
        console.error('❌ Error detected:', state.errorToast);
        break;
      }
    } else {
      console.log(`[t=${i}s] No video element yet...`);
    }
  }

  if (!playing) {
    console.log('Video did not auto-start. Checking if we need to click play...');

    // Try clicking play overlay
    const clicked = await page.evaluate(() => {
      const overlayBtn = document.querySelector('#play-overlay button.large-play-btn') ||
                         document.querySelector('#play-overlay') ||
                         document.querySelector('button[aria-label="Play"]') ||
                         document.querySelector('.play-btn');
      if (overlayBtn) {
        overlayBtn.click();
        return true;
      }
      const v = document.querySelector('video');
      if (v) {
        v.muted = true;
        v.play().catch(e => console.log('play() failed:', e));
        return true;
      }
      return false;
    });

    if (clicked) {
      console.log('Clicked play, waiting for playback...');
      for (let i = 0; i < 60; i++) {
        await page.waitForTimeout(1000);
        const state = await page.evaluate(() => {
          const v = document.querySelector('video');
          if (!v) return { exists: false };
          return { exists: true, readyState: v.readyState, currentTime: v.currentTime, paused: v.paused };
        });
        console.log(`[t=${i}s after click] Video state:`, state);
        if (state.exists && !state.paused && state.currentTime > 0) {
          console.log('✅ Video started playing after click!');
          playing = true;
          break;
        }
      }
    }
  }

  // Try to force server-transcoded stream as fallback
  if (!playing) {
    console.log('Trying server-transcoded fallback...');
    const infoHash = '9625abf2956d8b528bfd2bc583f4db659de98e6a';
    const serverStream = `https://signature-cap-marijuana-jewellery.trycloudflare.com/api/stream?url=${encodeURIComponent(`https://signature-cap-marijuana-jewellery.trycloudflare.com/api/torrent/stream?infoHash=${infoHash}&fileIndex=0`)}&transcode=true`;

    await input.fill(serverStream);
    await submit.click({ force: true });
    await page.waitForTimeout(3000);

    await page.evaluate(() => {
      const v = document.querySelector('video');
      if (v) {
        v.muted = true;
        v.play().catch(e => console.log('play() failed:', e));
      }
      const overlayBtn = document.querySelector('#play-overlay button.large-play-btn') || document.querySelector('#play-overlay');
      if (overlayBtn) overlayBtn.click();
    });

    for (let i = 0; i < 60; i++) {
      await page.waitForTimeout(1000);
      const state = await page.evaluate(() => {
        const v = document.querySelector('video');
        if (!v) return { exists: false };
        return { exists: true, readyState: v.readyState, currentTime: v.currentTime, paused: v.paused };
      });
      console.log(`[t=${i}s fallback] Video state:`, state);
      if (state.exists && !state.paused && state.currentTime > 0) {
        console.log('✅ Fallback stream playing!');
        playing = true;
        break;
      }
    }
  }

  // Take screenshot
  await page.screenshot({ path: '/tmp/uat_result.png', fullPage: true });
  console.log('Screenshot saved to /tmp/uat_result.png');

  // Final state
  const finalState = await page.evaluate(() => {
    const v = document.querySelector('video');
    if (!v) return { exists: false };
    return {
      exists: true,
      readyState: v.readyState,
      currentTime: v.currentTime,
      paused: v.paused,
      src: v.currentSrc,
      duration: v.duration,
      muted: v.muted
    };
  });
  console.log('=== FINAL STATE ===', finalState);

  if (!playing && finalState.exists && finalState.readyState > 0) {
    console.log('⚠️  Video loaded but not playing (may need user interaction)');
  } else if (!finalState.exists) {
    console.log('❌ No video element found - torrent failed to load');
  }

  console.log('Test complete. Browser will stay open for manual inspection.');
  console.log('Press Ctrl+C to close.');

  // Keep browser open for manual verification
  await new Promise(() => {});
}

run().catch(err => {
  console.error('UAT test failed:', err);
  process.exit(1);
});