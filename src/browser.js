import { USER_AGENT, limiter, normalizeUrl, sleep } from './util.js';

const MAX_PAGES = Number(process.env.DANCRAWL_MAX_PAGES) || 4;
const IDLE_CLOSE_MS = Number(process.env.DANCRAWL_BROWSER_IDLE_MS) || 5 * 60 * 1000;

// Never needed to read a page.
const SKIPPED_RESOURCES = new Set(['image', 'media', 'font']);
// Analytics and ad hosts: they add requests, keep pages "busy" forever, and carry no content.
const TRACKERS =
  /(^|\.)(google-analytics\.com|googletagmanager\.com|googlesyndication\.com|doubleclick\.net|adservice\.google\.com|facebook\.net|hotjar\.com|segment\.io|segment\.com|mixpanel\.com|amplitude\.com|fullstory\.com|clarity\.ms|newrelic\.com|nr-data\.net|sentry\.io|optimizely\.com|scorecardresearch\.com|criteo\.com|criteo\.net|taboola\.com|outbrain\.com|quantserve\.com|adsrvr\.org|amazon-adsystem\.com|chartbeat\.com|parsely\.com)$/i;

const QUIET_MS = 250; // the page counts as settled once nothing changed for this long
const MIN_TEXT = 300; // below this much visible text a page is "thin" and may still be drawing
const STABLE_MS = 1200; // a busy page is done once its text stopped growing for this long
const THIN_PAGE_MS = 8000; // how long a nearly empty page may take to fill in
const MAX_SETTLE_MS = 15000;
const BACKGROUND_REQUEST_MS = 3000; // a request open this long is a stream or long poll, not page content
// Refusal pages that never turn into content, however long we wait.
const HARD_BLOCK = /attention required|access denied|request blocked|are you a robot|unusual traffic|pardon our interruption/i;

/**
 * Runs inside every page before its own scripts. It records when the DOM last
 * changed and which short one-shot timers are still pending, so we can tell
 * "finished" from "about to draw the content" without guessing a fixed delay.
 */
const PAGE_PROBE = `(() => {
  if (window.__dancrawl) return;
  const state = { changed: performance.now(), timers: new Set() };
  Object.defineProperty(window, '__dancrawl', { value: state });
  const touch = () => { state.changed = performance.now(); };
  new MutationObserver(touch).observe(document, { childList: true, subtree: true, characterData: true });

  // Timers started from inside timers (polling loops, carousels) are "chained".
  // Only the first two links of a chain can delay us; an endless loop cannot.
  let depth = 0;
  const nativeSet = window.setTimeout;
  const nativeClear = window.clearTimeout;
  window.setTimeout = function (handler, delay, ...args) {
    const ms = Number(delay) || 0;
    if (typeof handler !== 'function' || ms < 30 || ms > 12000 || depth >= 2) {
      return nativeSet.call(window, handler, delay, ...args);
    }
    const mine = depth;
    const id = nativeSet.call(window, function () {
      state.timers.delete(id);
      touch();
      const outer = depth;
      depth = mine + 1;
      try { return handler.apply(this, args); } finally { depth = outer; }
    }, delay);
    state.timers.add(id);
    return id;
  };
  window.clearTimeout = function (id) {
    state.timers.delete(id);
    return nativeClear.call(window, id);
  };
})();`;

/** Evaluated in the page: a snapshot of how far along it is. */
const PAGE_CHECK = () => {
  const state = window.__dancrawl;
  return {
    ready: document.readyState !== 'loading',
    quiet: state ? performance.now() - state.changed : 1e9,
    timers: state ? state.timers.size : 0,
    text: document.body ? document.body.innerText.trim().length : 0,
    title: document.title || '',
  };
};

const pageSlot = limiter(MAX_PAGES);
let browserPromise = null;
let idleTimer = null;
let openPages = 0;

/** Route the browser through a proxy when one is configured. */
function proxyFromEnv() {
  const raw = process.env.DANCRAWL_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy;
  if (!raw) return undefined;
  const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`);
  return {
    server: `${url.protocol}//${url.host}`,
    username: decodeURIComponent(url.username) || undefined,
    password: decodeURIComponent(url.password) || undefined,
    bypass: process.env.NO_PROXY || process.env.no_proxy || undefined,
  };
}

function getBrowser() {
  browserPromise ??= (async () => {
    // Loaded on first use: most pages never need a browser, and the import alone costs half a second.
    const { chromium } = await import('playwright');
    return chromium.launch({
      headless: true,
      // Containers give /dev/shm only 64 MB, which crashes Chromium on large pages; use the temp folder instead.
      args: ['--disable-dev-shm-usage'],
      proxy: proxyFromEnv(),
      executablePath: process.env.DANCRAWL_CHROMIUM_PATH || undefined,
    });
  })().catch((error) => {
    browserPromise = null;
    throw new Error(
      `Could not start Chromium (${error.message.split('\n')[0]}). Install it with: npx playwright install chromium`,
    );
  });
  return browserPromise;
}

/** Start the browser ahead of the first JavaScript page (long-running servers). */
export function warmBrowser() {
  getBrowser().then(scheduleIdleClose, () => {});
}

export async function closeBrowser() {
  clearTimeout(idleTimer);
  const pending = browserPromise;
  browserPromise = null;
  if (pending) await (await pending.catch(() => null))?.close().catch(() => {});
}

/** Give the memory back when no page was rendered for a while. */
function scheduleIdleClose() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (openPages === 0) closeBrowser();
  }, IDLE_CLOSE_MS);
  idleTimer.unref();
}

/**
 * Wait until the page has finished drawing, and not a moment longer.
 *  - Calm page: network idle, DOM quiet, and (for a nearly empty page) no content timer pending.
 *  - Busy page (ads, live counters, polling): done once its text has stopped growing.
 *  - Nearly empty page: give it a few seconds to fill in, unless it is plainly a refusal page.
 */
async function settle(page, network, capMs) {
  const started = Date.now();
  let stableText = -1;
  let stableSince = 0;
  for (;;) {
    const now = Date.now();
    const elapsed = now - started;
    if (elapsed >= capMs) return;
    // A navigation in flight makes evaluate throw; that simply means "not settled yet".
    const probe = await page.evaluate(PAGE_CHECK).catch(() => null);
    if (probe?.ready) {
      const rich = probe.text >= MIN_TEXT;
      if (!rich && (elapsed >= THIN_PAGE_MS || HARD_BLOCK.test(probe.title))) return;

      let loading = now - network.last < 100;
      for (const startedAt of network.pending.values()) {
        if (now - startedAt < BACKGROUND_REQUEST_MS) loading = true;
      }
      if (!loading && probe.quiet >= QUIET_MS && (rich || probe.timers === 0)) return;

      if (rich) {
        if (stableText < 0 || Math.abs(probe.text - stableText) > 0.02 * stableText) {
          stableText = probe.text;
          stableSince = now;
        } else if (now - stableSince >= STABLE_MS) {
          return;
        }
      }
    }
    await sleep(75);
  }
}

/**
 * Load a page in headless Chromium and return its HTML after JavaScript ran.
 * @param {(url: string) => Promise<void>} [options.guard] Throws for URLs that must not be requested.
 * @param {{url: string, body: string}} [options.prefetched] HTML already downloaded for this page, so the
 *   browser does not download it a second time.
 */
export function render(url, { timeout = 30000, waitFor = 0, screenshot = false, guard, prefetched } = {}) {
  return pageSlot(async () => {
    const started = Date.now();
    const browser = await getBrowser();
    clearTimeout(idleTimer);
    openPages++;
    const context = await browser.newContext({
      userAgent: USER_AGENT,
      viewport: { width: 1366, height: 900 },
      locale: 'en-US',
    });
    try {
      await context.addInitScript(PAGE_PROBE);
      const page = await context.newPage();

      const network = { pending: new Map(), last: Date.now() };
      const finished = (request) => {
        network.pending.delete(request);
        network.last = Date.now();
      };
      page.on('request', (request) => {
        network.pending.set(request, Date.now());
        network.last = Date.now();
      });
      page.on('requestfinished', finished);
      page.on('requestfailed', finished);

      // A site may answer 403 with a browser check and then load the real page: report the last answer.
      let status = 0;
      page.on('response', (response) => {
        try {
          const request = response.request();
          if (request.isNavigationRequest() && request.frame() === page.mainFrame()) status = response.status();
        } catch {
          // the frame is already gone
        }
      });

      const target = prefetched ? prefetched.url : url;
      let reuse = prefetched ? normalizeUrl(prefetched.url) : null;
      await page.route('**/*', async (route) => {
        const request = route.request();
        if (reuse && request.isNavigationRequest() && normalizeUrl(request.url()) === reuse) {
          reuse = null; // only the first load; a reload or redirect back goes to the network
          return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: prefetched.body });
        }
        if (!screenshot && SKIPPED_RESOURCES.has(request.resourceType())) return route.abort();
        let host = '';
        try {
          host = new URL(request.url()).hostname;
        } catch {
          // data: and blob: URLs have no host
        }
        if (TRACKERS.test(host) && !request.isNavigationRequest()) return route.abort();
        if (guard) {
          try {
            await guard(request.url());
          } catch {
            return route.abort('blockedbyclient');
          }
        }
        return route.continue();
      });

      const response = await page.goto(target, { waitUntil: 'domcontentloaded', timeout });
      const left = timeout - (Date.now() - started);
      await settle(page, network, Math.max(0, Math.min(left, MAX_SETTLE_MS)));
      if (waitFor > 0) await page.waitForTimeout(waitFor);

      return {
        html: await page.content(),
        status: status || (response?.status() ?? 0),
        finalUrl: page.url(),
        screenshot: screenshot ? (await page.screenshot({ fullPage: true, type: 'png' })).toString('base64') : undefined,
      };
    } finally {
      await context.close().catch(() => {});
      openPages--;
      scheduleIdleClose();
    }
  });
}
