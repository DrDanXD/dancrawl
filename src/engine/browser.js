// Browser path, used only for pages that need JavaScript. One shared Chromium, a small pool of tabs,
// and images/video/fonts blocked so a rendered page costs as little as possible.

import { createRequire } from 'node:module';
import { assertPublicUrl, isPublicUrl, blockPrivateByDefault } from './guard.js';

const require = createRequire(import.meta.url);

function loadPlaywright() {
  try {
    return require('playwright');
  } catch {
    throw Object.assign(
      new Error('Browser mode needs Playwright. Run: npm install playwright && npx playwright install chromium'),
      { code: 'NO_BROWSER', fatal: true },
    );
  }
}

export class BrowserPool {
  constructor({ maxPages = 4, userAgent, proxyUrl, blockResources = ['image', 'media', 'font'], timeoutMs = 30_000, headers, log, blockPrivate = blockPrivateByDefault() } = {}) {
    this.blockPrivate = Boolean(blockPrivate);
    this.maxPages = maxPages;
    this.userAgent = userAgent;
    this.proxyUrl = proxyUrl || process.env.HTTPS_PROXY || process.env.https_proxy || null;
    this.blocked = new Set(blockResources);
    this.timeoutMs = timeoutMs;
    this.headers = headers;
    this.log = log;
    this.active = 0;
    this.waiters = [];
    this.starting = null;
    this.context = null;
    this.browser = null;
  }

  async _start() {
    const { chromium } = loadPlaywright();
    const launch = { headless: true };
    if (this.proxyUrl) {
      launch.proxy = { server: this.proxyUrl };
      const bypass = process.env.NO_PROXY || process.env.no_proxy;
      if (bypass) launch.proxy.bypass = bypass;
    }
    try {
      this.browser = await chromium.launch(launch);
    } catch (err) {
      const reason = String(err.message || err).split('\n')[0];
      throw Object.assign(new Error(`The browser could not start (${reason}). Run: npx playwright install chromium`), {
        code: 'NO_BROWSER',
        fatal: true,
      });
    }
    this.context = await this.browser.newContext({
      userAgent: this.userAgent,
      extraHTTPHeaders: this.headers && Object.keys(this.headers).length ? this.headers : undefined,
      viewport: { width: 1280, height: 900 },
    });
    if (this.blocked.size || this.blockPrivate) {
      await this.context.route('**/*', async (route) => {
        const request = route.request();
        if (this.blocked.has(request.resourceType())) return route.abort();
        if (this.blockPrivate && !(await isPublicUrl(request.url()))) return route.abort('blockedbyclient');
        return route.continue();
      });
    }
    this.log?.info('Browser started (used only for pages that need JavaScript)');
  }

  async _acquire() {
    if (this.active >= this.maxPages) await new Promise((resolve) => this.waiters.push(resolve));
    else this.active++;
  }

  _release() {
    const next = this.waiters.shift();
    if (next) next(); // hand the slot straight to the next waiter
    else this.active--;
  }

  /** Load a page in a real browser and return its rendered HTML. */
  async fetch(url, { signal, waitFor, waitForTimeoutMs = 8000 } = {}) {
    if (!this.starting) this.starting = this._start();
    await this.starting;
    await this._acquire();
    let page;
    const onAbort = () => page?.close().catch(() => {});
    try {
      if (signal?.aborted) throw Object.assign(new Error('Aborted'), { fatal: true });
      const started = performance.now();
      page = await this.context.newPage();
      signal?.addEventListener('abort', onAbort, { once: true });
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.timeoutMs });
      if (waitFor) {
        await page.waitForSelector(waitFor, { timeout: waitForTimeoutMs, state: 'attached' }).catch(() => {});
      } else {
        // Give scripts a short window to finish loading data, then take what is there.
        await page.waitForLoadState('networkidle', { timeout: 4000 }).catch(() => {});
      }
      if (this.blockPrivate) {
        // A redirect can land somewhere the first check never saw: verify where the page really ended up.
        await assertPublicUrl(page.url());
        const peer = this.proxyUrl ? null : await response?.serverAddr().catch(() => null);
        if (peer?.ipAddress) await assertPublicUrl(`http://${peer.ipAddress.includes(':') ? `[${peer.ipAddress}]` : peer.ipAddress}/`);
      }
      const html = await page.content();
      return {
        url: page.url(),
        status: response ? response.status() : 200,
        headers: response ? response.headers() : {},
        html,
        ms: performance.now() - started,
      };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await page?.close().catch(() => {});
      this._release();
    }
  }

  async close() {
    if (!this.starting) return;
    await this.starting.catch(() => {});
    await this.context?.close().catch(() => {});
    await this.browser?.close().catch(() => {});
    this.starting = null;
  }
}
