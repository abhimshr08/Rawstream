const { chromium, webkit } = require('playwright');

const MAGNET_LINK = 'magnet:?xt=urn:btih:9625ABF2956D8B528BFD2BC583F4DB659DE98E6A&dn=A.Christmas.Carol.2009.1080p.BluRay.H264.AAC-GoodFilms&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337&tr=udp%3A%2F%2Fopen.stealth.si%3A80%2Fannounce&tr=udp%3A%2F%2Ftracker.torrent.eu.org%3A451%2Fannounce&tr=udp%3A%2F%2Ftracker.bittorrent.pw%3A1337%2Fannounce&tr=udp%3A%2F%2Fpublic.popcorn-tracker.org%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.dler.org%3A6969%2Fannounce&tr=udp%3A%2F%2Fexodus.desync.com%3A6969&tr=udp%3A%2F%2Fopen.demonii.com%3A1337&tr=udp%3A%2F%2Fglotorrents.pw%3A6969%2Fannounce&tr=udp%3A%2F%2Ftracker.coppersurfer.tk%3A6969&tr=udp%3A%2F%2Ftorrent.gresille.org%3A80%2Fannounce&tr=udp%3A%2F%2Fp4p.arenabg.com%3A1337&tr=udp%3A%2F%2Ftracker.internetwarriors.net%3A1337';

const URL = 'https://abhimshr08.github.io/Rawstream/';

async function runIOSFullscreenTest() {
  console.log('🚀 Starting iOS fullscreen test (simulated via WebKit)...');
  console.log(`📺 URL: ${URL}`);

  // Use WebKit to simulate iOS Safari/Chrome behavior
  const browser = await webkit.launch({
    headless: false,
    slowMo: 300
  });

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, // iPhone 12/13/14 Pro
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 3
  });

  const page = await context.newPage();

  page.on('console', msg => console.log(`[BROWSER] ${msg.type()}: ${msg.text().substring(0, 200)}`));
  page.on('pageerror', err => console.log(`[BROWSER ERROR] ${err.message}`));

  try {
    // Navigate to site
    console.log('\n📍 Navigating to GitHub Pages...');
    await page.goto(URL, { waitUntil: 'networkidle', timeout: 60000 });
    console.log('✅ Page loaded');

    // Wait for auth overlay
    await page.waitForSelector('.auth-overlay', { timeout: 15000 });
    console.log('🔐 Auth overlay detected');

    // Wait for login form (backend check complete)
    await page.waitForSelector('input[id="login-username"]', { timeout: 30000 });
    console.log('✅ Login form visible - backend check complete');

    // Sign in with admin/admin
    console.log('\n🔑 Signing in with admin/admin...');
    await page.fill('input[id="login-username"]', 'admin');
    await page.fill('input[id="login-password"]', 'admin');
    await page.click('button.auth-submit-btn:has-text("Sign In")');
    console.log('✅ Sign in clicked');

    // Wait for auth overlay to close
    await page.waitForSelector('.auth-overlay', { state: 'detached', timeout: 30000 });
    console.log('✅ Auth overlay closed - signed in!');

    // Wait for main app
    const input = await page.locator('input[placeholder="Video or Torrent Link"]').first();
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

    // Wait for torrent metadata
    console.log('\n⏳ Waiting for torrent metadata (up to 60s)...');
    await page.waitForSelector('text=Files in Torrent, text=A.Christmas.Carol', { timeout: 120000 });
    console.log('✅ Torrent metadata loaded!');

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

    // Wait for playback to start
    console.log('\n⏱️ Waiting 10 seconds for playback...');
    await page.waitForTimeout(10000);

    // Test fullscreen button
    console.log('\n🔍 Looking for fullscreen button...');
    const fullscreenBtn = await page.locator('button[aria-label="Toggle fullscreen"], button:has(svg.lucide-maximize), button:has(svg.lucide-minimize)').first();
    if (await fullscreenBtn.isVisible({ timeout: 5000 })) {
      console.log('✅ Fullscreen button found, clicking...');
      await fullscreenBtn.click();
      console.log('✅ Fullscreen button clicked!');

      // Wait for fullscreen/immersive to activate
      await page.waitForTimeout(3000);

      // Check if immersive mode activated
      const isImmersive = await page.evaluate(() => {
        const container = document.querySelector('.player-container');
        return container ? container.classList.contains('immersive') : false;
      });
      console.log(`📱 Immersive mode active: ${isImmersive}`);

      // Check native fullscreen
      const nativeFullscreen = await page.evaluate(() => !!document.fullscreenElement || !!document.webkitFullscreenElement);
      console.log(`📱 Native fullscreen active: ${nativeFullscreen}`);

      // Check video dimensions
      const videoDims = await page.evaluate(() => {
        const video = document.querySelector('video');
        if (!video) return { found: false };
        const rect = video.getBoundingClientRect();
        return {
          width: rect.width,
          height: rect.height,
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight
        };
      });
      console.log('📐 Video dimensions:', JSON.stringify(videoDims, null, 2));

      if (isImmersive || nativeFullscreen) {
        console.log('✅ FULLSCREEN TEST PASSED!');
      } else {
        console.log('❌ FULLSCREEN TEST FAILED - no immersive or native fullscreen detected');
      }
    } else {
      console.log('⚠️ Fullscreen button not found');
    }

    // Take screenshot
    await page.screenshot({ path: 'ios-fullscreen-test.png', fullPage: true });
    console.log('\n📸 Screenshot saved to ios-fullscreen-test.png');

    console.log('\n✅ Test complete - browser staying open for manual inspection');
    await new Promise(() => {});

  } catch (error) {
    console.error('\n❌ TEST FAILED:', error.message);
    console.error(error.stack);

    await page.screenshot({ path: 'ios-fullscreen-failure.png', fullPage: true });
    console.log('📸 Screenshot saved to ios-fullscreen-failure.png');

    await new Promise(() => {});
  }
}

runIOSFullscreenTest().catch(console.error);