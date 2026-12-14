const { chromium } = require('playwright');

const MAGNET_LINK = 'magnet:?xt=urn:btih:9625ABF2956D8B528BFD2BC583F4DB659DE98E6A&dn=A.Christmas.Carol.2009.1080p.BluRay.H264.AAC-GoodFilms&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337&tr=udp%3A%2F%2Fopen.stealth.si%3A80%2Fannounce&tr=udp%3A%2F%2Ftracker.torrent.eu.org%3A451%2Fannounce&tr=udp%3A%2F%2Ftracker.bittorrent.pw%3A1337%2Fannounce&tr=udp%3A%2F%2Fpublic.popcorn-tracker.org%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.dler.org%3A6969%2Fannounce&tr=udp%3A%2F%2Fexodus.desync.com%3A6969&tr=udp%3A%2F%2Fopen.demonii.com%3A1337&tr=udp%3A%2F%2Fglotorrents.pw%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.coppersurfer.tk%3A6969&tr=udp%3A%2F%2Ftorrent.gresille.org%3A80%2Fannounce&tr=udp%3A%2F%2Fp4p.arenabg.com%3A1337&tr=udp%3A%2F%2Ftracker.internetwarriors.net%3A1337';

const URL = 'https://abhimshr08.github.io/Rawstream/';

async function runUAT() {
  console.log('🚀 Starting visible UAT test (cloudflare tunnel)...');
  console.log(`📺 URL: ${URL}`);

  const browser = await chromium.launch({
    headless: false,
    slowMo: 300
  });

  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 }
  });

  const page = await context.newPage();

  page.on('console', msg => console.log(`[BROWSER] ${msg.type()}: ${msg.text().substring(0, 200)}`));
  page.on('pageerror', err => console.log(`[BROWSER ERROR] ${err.message}`));
  page.on('request', req => {
    if (req.url().includes('trycloudflare.com')) {
      console.log(`[REQUEST] ${req.method()} ${req.url()}`);
    }
  });
  page.on('response', res => {
    if (res.url().includes('trycloudflare.com')) {
      console.log(`[RESPONSE] ${res.status()} ${res.url()}`);
    }
  });

  try {
    // Navigate to site
    console.log('\n📍 Navigating to GitHub Pages...');
    await page.goto(URL, { waitUntil: 'networkidle', timeout: 60000 });
    console.log('✅ Page loaded');

    // Wait for auth overlay to appear
    await page.waitForSelector('.auth-overlay', { timeout: 15000 });
    console.log('🔐 Auth overlay detected');

    // Wait for login form to be visible (means backend check completed)
    console.log('\n⏳ Waiting for login form...');
    await page.waitForSelector('input[id="login-username"]', { timeout: 30000 });
    console.log('✅ Login form visible - backend check complete');

    // Sign in with admin/password from .env
    console.log('\n🔑 Signing in with admin...');
    await page.fill('input[id="login-username"]', 'admin');
    await page.fill('input[id="login-password"]', 'gkdHCxYCGW92Kv2DkLLAO3b3');
    await page.click('button.auth-submit-btn:has-text("Sign In")');
    console.log('✅ Sign in clicked');

    // Wait for auth overlay to close
    await page.waitForSelector('.auth-overlay', { state: 'detached', timeout: 30000 });
    console.log('✅ Auth overlay closed - signed in!');

    // Debug: dump the page content
    const pageContent = await page.evaluate(() => document.body.innerHTML.substring(0, 5000));
    console.log('🔍 Page content after sign in:', pageContent);

    // Check if we're in the main app now - wait for the input card section first
    await page.waitForSelector('.input-card', { timeout: 10000 });
    console.log('✅ Input card section visible');

    // Wait a bit more for input to render
    await page.waitForTimeout(2000);

    // Find the input field - try multiple selectors
    const input = await page.locator('input[placeholder*="Video"], input[placeholder*="Torrent"], input[placeholder*="Link"], .input-card input').first();
    await input.waitFor({ state: 'visible', timeout: 10000 });
    console.log('✅ Main app loaded, input field visible');

    // Paste magnet link
    console.log('\n📋 Pasting magnet link...');
    await input.fill(MAGNET_LINK);
    console.log('✅ Magnet link pasted');

    // Click Load Stream
    console.log('\n▶️ Clicking Load Stream...');
    await page.click('button:has-text("Load Stream")');
    console.log('✅ Load Stream clicked');

    // Wait for torrent metadata to load
    console.log('\n⏳ Waiting for torrent metadata (up to 180s)...');
    // Try multiple selectors separately
    try {
      await page.waitForSelector('.torrent-files-card', { timeout: 180000 });
    } catch {
      try {
        await page.waitForSelector('.file-row', { timeout: 30000 });
      } catch {
        await page.waitForSelector('text=Files in Torrent', { timeout: 30000 });
      }
    }
    console.log('✅ Torrent metadata loaded!');

    // Check for file list
    const fileRows = await page.locator('.file-row').all();
    console.log(`📁 Found ${fileRows.length} file(s) in torrent`);

    for (let i = 0; i < fileRows.length; i++) {
      const text = await fileRows[i].textContent();
      console.log(`  File ${i}: ${text.trim().substring(0, 100)}`);
    }

    // Click Stream button on first video file
    const streamButtons = await page.locator('button:has-text("Stream")').all();
    if (streamButtons.length > 0) {
      console.log('\n▶️ Clicking Stream on first video file...');
      await streamButtons[0].click();
      console.log('✅ Stream button clicked');
    }

    // Wait for video element
    console.log('\n⏳ Waiting for video element...');
    await page.waitForSelector('video', { timeout: 30000 });

    // Check video state
    const videoState = await page.evaluate(() => {
      const video = document.querySelector('video');
      if (!video) return { found: false };
      return {
        found: true,
        src: video.src ? video.src.substring(0, 150) : null,
        currentTime: video.currentTime,
        duration: video.duration,
        paused: video.paused,
        ended: video.ended,
        readyState: video.readyState,
        error: video.error ? video.error.message : null
      };
    });
    console.log('📹 Video state:', JSON.stringify(videoState, null, 2));

    // Check torrent stats
    const statsText = await page.locator('#torrent-stats-card').textContent().catch(() => 'Not found');
    console.log('\n📊 Torrent stats:', statsText.substring(0, 500));

    // Wait a bit for playback
    console.log('\n⏱️ Waiting 30 seconds for playback...');
    await page.waitForTimeout(30000);

    const videoState2 = await page.evaluate(() => {
      const video = document.querySelector('video');
      if (!video) return { found: false };
      return {
        currentTime: video.currentTime,
        duration: video.duration,
        paused: video.paused,
        ended: video.ended,
        readyState: video.readyState,
        buffered: video.buffered.length > 0 ? `0-${video.buffered.end(0).toFixed(1)}` : 'empty'
      };
    });
    console.log('📹 Video state after 30s:', JSON.stringify(videoState2, null, 2));

    // Take success screenshot
    await page.screenshot({ path: 'uat-success.png', fullPage: true });
    console.log('\n📸 Screenshot saved to uat-success.png');

    console.log('\n✅ UAT COMPLETE - Browser staying open for manual inspection');
    console.log('Press Ctrl+C to close');

    await new Promise(() => {});

  } catch (error) {
    console.error('\n❌ UAT FAILED:', error.message);
    console.error(error.stack);

    await page.screenshot({ path: 'uat-failure.png', fullPage: true });
    console.log('📸 Screenshot saved to uat-failure.png');

    await new Promise(() => {});
  }
}

runUAT().catch(console.error);