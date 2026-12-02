// The crawler. Give it start URLs and it finds, fetches and extracts pages as fast as each site allows.
//
// How it stays fast and cheap:
//   1. HTTP first. A real browser is started only for pages that turn out to need JavaScript.
//   2. Many pages in flight at once, with separate limits per site so one slow site never blocks the rest.
//   3. Sitemaps seed the queue, so pages are found without crawling to them.
//   4. Each URL is fetched once (normalized + deduped); identical content is stored once.
//   5. It backs off when a site says "slow down" (429/503) and speeds back up when the site recovers.
//   6. Incremental mode re-fetches only what changed since the last run.

import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { Fetcher, DEFAULT_USER_AGENT, isRetryableError, retryAfterMs } from './fetcher.js';
import { RobotsCache } from './robots.js';
import { collectSitemapUrls } from './sitemap.js';
import { RequestQueue } from './queue.js';
import { BrowserPool } from './browser.js';
import { parseHtml, extractLinks, extractPage, looksJsRendered, visibleTextLength } from './extract.js';
import { normalizeUrl, hostKey, registrableDomain, compilePattern, hasSkippedExtension } from './url.js';

export const CRAWLER_DEFAULTS = {
  startUrls: [],
  mode: 'auto', // 'auto' (HTTP first, browser when needed) | 'http' | 'browser'
  crawl: true, // follow links; false = scrape only the given URLs
  maxPages: 100,
  maxDepth: 100_000, // how many links deep to go; maxPages is the real budget
  scope: 'hostname', // 'hostname' | 'domain' | 'path' | 'any'
  include: [],
  exclude: [],
  useSitemap: true,
  respectRobots: true,
  maxCrawlDelayMs: 5000,
  concurrency: 20,
  perDomainConcurrency: 8,
  delayMs: 0,
  maxRetries: 3,
  timeoutMs: 20_000,
  userAgent: DEFAULT_USER_AGENT,
  headers: {},
  proxyUrl: undefined,
  formats: ['markdown'], // markdown | text | html | rawHtml | links | jsonLd | meta
  fields: undefined, // { name: "css selector" | { selector, attr, all, type } }
  items: undefined, // { selector, fields } -> one row per matching element
  waitFor: undefined, // CSS selector that must exist before a page counts as loaded
  browserConcurrency: 4,
  browserTimeoutMs: 30_000,
  blockResources: ['image', 'media', 'font'],
  dedupeContent: true,
  blockPrivate: undefined, // true = refuse localhost and private-network addresses (default: on when DANCRAWL_BLOCK_PRIVATE=1)
  cache: undefined, // { get(url), set(url, entry) } enables incremental crawling
  onPage: undefined, // async (rows, { request, record }) => {}
  log: undefined,
};

const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
const NOOP_LOG = { debug() {}, info() {}, warn() {}, error() {} };
const first = (v) => (Array.isArray(v) ? v[0] : v);
const backoff = (attempt) => Math.min(30_000, 500 * 2 ** attempt) + Math.random() * 250;

function clampInt(value, min, max, fallback) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

export class Crawler extends EventEmitter {
  constructor(options = {}) {
    super();
    const o = { ...CRAWLER_DEFAULTS };
    for (const [k, v] of Object.entries(options)) if (v !== undefined && v !== null && k in CRAWLER_DEFAULTS) o[k] = v;
    if (!['auto', 'http', 'browser'].includes(o.mode)) throw new Error(`Unknown mode "${o.mode}". Use auto, http or browser.`);
    if (!['hostname', 'domain', 'path', 'any'].includes(o.scope)) throw new Error(`Unknown scope "${o.scope}". Use hostname, domain, path or any.`);
    o.maxPages = clampInt(o.maxPages, 1, 10_000_000, 100);
    o.maxDepth = clampInt(o.maxDepth, 0, 1_000_000, 100_000);
    o.concurrency = clampInt(o.concurrency, 1, 500, 20);
    o.perDomainConcurrency = clampInt(o.perDomainConcurrency, 1, o.concurrency, Math.min(8, o.concurrency));
    o.browserConcurrency = clampInt(o.browserConcurrency, 1, 32, 4);
    o.delayMs = clampInt(o.delayMs, 0, 600_000, 0);
    o.maxRetries = clampInt(o.maxRetries, 0, 10, 3);
    o.timeoutMs = clampInt(o.timeoutMs, 1000, 600_000, 20_000);
    o.formats = Array.isArray(o.formats) ? o.formats : String(o.formats).split(',').map((s) => s.trim()).filter(Boolean);
    this.o = o;

    this.log = o.log || NOOP_LOG;
    this.cache = o.cache || null;
    this.include = [].concat(o.include || []).filter(Boolean).map(compilePattern);
    this.exclude = [].concat(o.exclude || []).filter(Boolean).map(compilePattern);

    this.fetcher = new Fetcher({
      userAgent: o.userAgent,
      timeoutMs: o.timeoutMs,
      proxyUrl: o.proxyUrl,
      headers: o.headers,
      connectionsPerOrigin: Math.max(o.perDomainConcurrency, 4),
      blockPrivate: o.blockPrivate,
    });
    this.robots = new RobotsCache({ fetcher: this.fetcher, userAgent: o.userAgent, log: this.log });
    this.queue = new RequestQueue({ perDomainConcurrency: o.perDomainConcurrency, delayMs: o.delayMs });
    this.browser = null;
    this.noBrowser = false;

    this.scopeHosts = new Set();
    this.scopeDomains = new Set();
    this.scopePaths = [];
    this.hashes = new Set();

    this.controller = new AbortController();
    this.aborted = false;
    this.active = 0;
    this.pendingRetries = 0;
    this.pendingSeeds = 0;
    this.timers = new Set();
    this.wakeTimer = null;
    this.finished = false;

    this.stats = {
      startedAt: null,
      finishedAt: null,
      durationMs: 0,
      pagesDone: 0,
      items: 0,
      pagesFailed: 0,
      unchanged: 0,
      duplicates: 0,
      skipped: 0,
      robotsBlocked: 0,
      retries: 0,
      throttled: 0,
      httpPages: 0,
      browserPages: 0,
      bytes: 0,
      queued: 0,
      inFlight: 0,
      pagesPerSec: 0,
    };
  }

  /** Stop cleanly: in-flight requests are cancelled and run() resolves. */
  abort() {
    if (this.aborted) return;
    this.aborted = true;
    this.controller.abort();
    this._pump();
  }

  async run() {
    const starts = [];
    for (const entry of [].concat(this.o.startUrls || [])) {
      const raw = typeof entry === 'string' ? entry : entry?.url;
      if (!raw) continue;
      const text = raw.trim();
      // "example.com" is accepted and treated as https://example.com; mailto:, tel: and the like are not pages.
      const notWeb = /^(mailto|tel|javascript|data|file|ftp|sms):/i.test(text);
      const url = notWeb ? null : normalizeUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
      if (url) starts.push({ url, userData: typeof entry === 'object' ? entry.userData : undefined });
      else this.log.warn(`Ignoring start URL that is not a web address: ${raw}`);
    }
    if (!starts.length) throw new Error('No valid start URLs. Give at least one, for example https://example.com');

    const t0 = Date.now();
    this.t0 = t0;
    this.stats.startedAt = new Date(t0).toISOString();
    for (const s of starts) this._addScope(s.url);
    // With several sites in one run, each is guaranteed an equal share of the page budget.
    // A site that runs out of pages hands its unused share to the others.
    const startSites = new Set(starts.map((s) => hostKey(new URL(s.url).host))).size;
    this.share = Math.ceil(this.o.maxPages / startSites);
    this.canServe = startSites > 1 ? (d) => this._withinShare(d) : null;
    for (const s of starts) this.queue.add({ url: s.url, depth: 0, retries: 0, isStart: true, userData: s.userData });

    if (this.o.crawl && this.o.useSitemap && this.o.maxDepth > 0) {
      this.pendingSeeds++;
      this._seedFromSitemaps(starts)
        .catch((err) => this.log.warn(`Sitemap lookup failed: ${err.message}`))
        .finally(() => {
          this.pendingSeeds--;
          this._pump();
        });
    }

    const progress = setInterval(() => this._emitProgress(), 1000);
    try {
      await new Promise((resolve) => {
        this._resolve = resolve;
        this._pump();
      });
    } finally {
      clearInterval(progress);
      clearTimeout(this.wakeTimer);
      for (const t of this.timers) clearTimeout(t);
      await this.browser?.close();
      await this.fetcher.close();
    }
    this.stats.finishedAt = new Date().toISOString();
    this._emitProgress();
    return { ...this.stats, aborted: this.aborted };
  }

  // ---------- scheduling ----------

  _pump() {
    if (this.finished || !this._resolve) return;
    const o = this.o;
    const now = Date.now();
    if (!this.aborted) {
      // Requests waiting for a retry keep their place in the budget, so a fast site cannot take it from them.
      while (this.active < o.concurrency && this.stats.pagesDone + this.active + this.pendingRetries < o.maxPages) {
        const req = this.queue.next(now, this.canServe);
        if (!req) break;
        this.active++;
        this._process(req)
          .catch((err) => this.log.error(`Unexpected error on ${req.url}: ${err.stack || err}`))
          .finally(() => {
            this.active--;
            this.queue.release(req);
            this._pump();
          });
      }
    }

    const budgetLeft = this.stats.pagesDone < o.maxPages;
    const moreWork = !this.aborted && budgetLeft && (this.queue.size > 0 || this.pendingRetries > 0 || this.pendingSeeds > 0);
    if (this.active === 0 && !moreWork) {
      this.finished = true;
      this._resolve();
      return;
    }
    // If the only thing holding work back is a per-site delay, wake up when it expires.
    if (!this.aborted && this.queue.size > 0 && this.active < o.concurrency) {
      const at = this.queue.nextReadyAt(this.canServe);
      if (at !== Infinity && at > now) {
        clearTimeout(this.wakeTimer);
        this.wakeTimer = setTimeout(() => this._pump(), at - now + 1);
      }
    }
  }

  _withinShare(d) {
    if (d.done + d.active + d.retrying < this.share) return true;
    // Over its share: it may continue only when no other site still has work inside its own share.
    for (const x of this.queue.order) {
      if (x !== d && x.done + x.active + x.retrying < this.share && (x.length > 0 || x.active > 0 || x.retrying > 0)) return false;
    }
    return true;
  }

  _countDone(domain) {
    this.stats.pagesDone++;
    domain.done++;
    domain.onSuccess();
  }

  _retry(req, delay) {
    this.stats.retries++;
    this.pendingRetries++;
    const domain = this.queue.domain(req.host);
    domain.retrying++;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.pendingRetries--;
      domain.retrying--;
      if (!this.aborted) this.queue.add({ ...req, retries: req.retries + 1 }, { force: true });
      this._pump();
    }, delay);
    this.timers.add(timer);
  }

  _fail(req, error, status) {
    this.stats.pagesFailed++;
    this.log.warn(`Failed ${req.url}: ${error}`);
    this.emit('failed', { url: req.url, error, status: status || null, depth: req.depth });
  }

  _skip(req, reason) {
    this.stats.skipped++;
    this.emit('skipped', { url: req.url, reason });
  }

  _badStatus(req, domain, status, headers) {
    let wait = 0;
    if (status === 429 || status === 503) {
      wait = domain.throttle(retryAfterMs(headers));
      this.stats.throttled++;
      this.log.info(`${domain.host} asked us to slow down (HTTP ${status}); now ${domain.concurrency} at a time, ${domain.delayMs} ms apart`);
    }
    if (RETRY_STATUS.has(status) && req.retries < this.o.maxRetries) return this._retry(req, Math.max(wait, backoff(req.retries)));
    return this._fail(req, `HTTP ${status}`, status);
  }

  _emitProgress() {
    const s = this.stats;
    s.durationMs = Date.now() - this.t0;
    s.queued = this.queue.size;
    s.inFlight = this.active;
    s.pagesPerSec = s.durationMs > 0 ? Math.round((s.pagesDone / (s.durationMs / 1000)) * 10) / 10 : 0;
    this.emit('progress', { ...s });
  }

  // ---------- scope ----------

  _addScope(urlStr) {
    const u = new URL(urlStr);
    const host = hostKey(u.host);
    this.scopeHosts.add(host);
    this.scopeDomains.add(registrableDomain(hostKey(u.hostname)));
    this.scopePaths.push({ host, prefix: u.pathname });
  }

  _inScope(urlStr) {
    const scope = this.o.scope;
    if (scope !== 'any') {
      let u;
      try {
        u = new URL(urlStr);
      } catch {
        return false;
      }
      const host = hostKey(u.host);
      if (scope === 'hostname' && !this.scopeHosts.has(host)) return false;
      if (scope === 'domain' && !this.scopeDomains.has(registrableDomain(hostKey(u.hostname)))) return false;
      if (scope === 'path' && !this.scopePaths.some((p) => p.host === host && u.pathname.startsWith(p.prefix))) return false;
    }
    if (this.include.length && !this.include.some((r) => r.test(urlStr))) return false;
    if (this.exclude.some((r) => r.test(urlStr))) return false;
    return true;
  }

  _filterLinks(links) {
    const out = [];
    for (const url of links) if (!hasSkippedExtension(url) && this._inScope(url)) out.push(url);
    return out;
  }

  _enqueue(urls, depth) {
    let added = 0;
    for (const url of urls) if (this.queue.add({ url, depth, retries: 0 })) added++;
    return added;
  }

  async _seedFromSitemaps(starts) {
    const signal = this.controller.signal;
    const origins = [...new Set(starts.map((s) => new URL(s.url).origin))];
    const limit = Math.ceil(this.o.maxPages * 1.5) + 50;
    await Promise.all(
      origins.map(async (origin) => {
        const rules = await this.robots.get(`${origin}/`, signal);
        const sitemapUrls = rules.sitemaps.length ? rules.sitemaps : [`${origin}/sitemap.xml`];
        const urls = await collectSitemapUrls({
          fetcher: this.fetcher,
          sitemapUrls,
          limit,
          signal,
          log: this.log,
          accept: (loc) => {
            const n = normalizeUrl(loc);
            return Boolean(n) && !hasSkippedExtension(n) && this._inScope(n);
          },
        });
        const added = this._enqueue(urls.map((u) => normalizeUrl(u)), 1);
        if (added) this.log.info(`Sitemap for ${origin}: ${added} pages queued without crawling to them`);
      }),
    );
  }

  // ---------- one page ----------

  async _browserPool() {
    if (!this.browser) {
      this.browser = new BrowserPool({
        maxPages: this.o.browserConcurrency,
        userAgent: this.o.userAgent,
        proxyUrl: this.o.proxyUrl,
        blockResources: this.o.blockResources,
        timeoutMs: this.o.browserTimeoutMs,
        headers: this.o.headers,
        log: this.log,
        blockPrivate: this.o.blockPrivate,
      });
    }
    return this.browser;
  }

  async _process(req) {
    const o = this.o;
    const signal = this.controller.signal;
    const domain = this.queue.domain(req.host);
    const t0 = performance.now();

    try {
      if (o.respectRobots) {
        const rules = await this.robots.get(req.url, signal);
        if (!domain.robotsChecked) {
          domain.robotsChecked = true;
          const wanted = Math.min(rules.crawlDelay * 1000, o.maxCrawlDelayMs);
          if (wanted > domain.delayMs) {
            domain.delayMs = domain.baseDelayMs = wanted;
            domain.concurrency = domain.maxConcurrency = 1;
            this.log.info(`${domain.host} asks for ${wanted} ms between requests (robots.txt crawl-delay); pacing to match`);
          }
        }
        if (!rules.isAllowed(req.url)) {
          this.stats.robotsBlocked++;
          this.emit('skipped', { url: req.url, reason: 'disallowed by robots.txt' });
          return;
        }
      }

      const cached = this.cache?.get(req.url);
      let useBrowser = !this.noBrowser && (o.mode === 'browser' || (o.mode === 'auto' && domain.render === 'browser'));
      if (o.mode === 'browser' && this.noBrowser) throw Object.assign(new Error('Browser mode is not available on this machine'), { fatal: true });
      let page = null;
      let $ = null;
      let httpTextLen = -1;

      if (!useBrowser) {
        const headers = {};
        if (cached?.etag) headers['if-none-match'] = cached.etag;
        if (cached?.lastModified) headers['if-modified-since'] = cached.lastModified;
        const res = await this.fetcher.fetch(req.url, { signal, headers });
        this.stats.bytes += res.bytes;

        if (res.status === 304 && cached) {
          // The server confirmed nothing changed: no download, no parsing. Keep crawling from the links we remember.
          if (o.crawl && req.depth < o.maxDepth) this._enqueue(cached.links || [], req.depth + 1);
          this.stats.unchanged++;
          this._countDone(domain);
          return;
        }
        if (res.status >= 400) return this._badStatus(req, domain, res.status, res.headers);
        if (!res.isHtml) return this._skip(req, `not an HTML page (${res.contentType || 'unknown type'})`);

        page = { url: res.url, status: res.status, html: res.text, headers: res.headers, via: 'http' };
        $ = parseHtml(page.html);

        if (o.mode === 'auto' && domain.render !== 'http') {
          const missing = o.waitFor ? $(o.waitFor).length === 0 : false;
          if (missing || looksJsRendered(page.html)) {
            if (this.noBrowser) {
              page.needsBrowser = true;
            } else {
              useBrowser = true;
              httpTextLen = visibleTextLength(page.html);
            }
          } else {
            domain.httpHits++; // real HTML: the fast path is enough for this page
          }
        }
      }

      if (useBrowser) {
        let res = null;
        try {
          // Wait for the element you asked for; failing that, for the repeating items; failing that, for the network to go quiet.
          res = await (await this._browserPool()).fetch(req.url, {
            signal,
            waitFor: o.waitFor || o.items?.selector,
            waitForTimeoutMs: o.waitFor ? 8000 : 3000,
          });
        } catch (err) {
          if (err.code !== 'NO_BROWSER' || !page) throw err;
          if (!this.noBrowser) this.log.warn(`${err.message}. Continuing with plain HTTP.`);
          this.noBrowser = true;
          page.needsBrowser = true;
        }
        if (res) {
          if (res.status >= 400) return this._badStatus(req, domain, res.status, res.headers);
          if (o.mode === 'auto' && httpTextLen >= 0) {
            const gained = visibleTextLength(res.html) - httpTextLen;
            if (gained > 200 || o.waitFor) {
              if (++domain.jsHits >= 2 && domain.httpHits === 0) {
                domain.render = 'browser';
                this.log.info(`${domain.host} needs JavaScript; using the browser for this site`);
              }
            } else if (++domain.browserNoGain >= 2 && domain.jsHits === 0) {
              domain.render = 'http'; // the browser added nothing; these pages are simply short
            }
          }
          page = { url: res.url, status: res.status, html: res.html, headers: res.headers, via: 'browser' };
          $ = parseHtml(page.html);
        }
      }

      // Redirects: the final address is the real page.
      const finalUrl = normalizeUrl(page.url) || req.url;
      if (finalUrl !== req.url) {
        if (req.isStart) this._addScope(finalUrl);
        else if (!this._inScope(finalUrl)) return this._skip(req, `redirected out of scope to ${finalUrl}`);
        if (!this.queue.markSeen(finalUrl)) {
          this.stats.duplicates++;
          return;
        }
      }

      const follow = o.crawl && req.depth < o.maxDepth;
      const wantLinks = o.formats.includes('links');
      let links = null;
      let inScope = null;
      if (follow || wantLinks || this.cache) links = extractLinks($, finalUrl);
      if (follow || this.cache) {
        inScope = this._filterLinks(links);
        if (follow) this._enqueue(inScope, req.depth + 1);
      }

      const { record, rows } = extractPage($, {
        url: finalUrl,
        html: page.html,
        formats: o.formats,
        fields: o.fields,
        items: o.items,
        links,
      });
      if (finalUrl !== req.url) record.requestedUrl = req.url;
      record.status = page.status;
      record.depth = req.depth;
      record.loadedVia = page.via;
      if (page.needsBrowser) record.warning = 'This page builds its content with JavaScript and no browser is installed, so the content is incomplete. Install it once with: dancrawl setup-browser';
      if (req.userData !== undefined) record.userData = req.userData;

      const basis = `${record.title || ''}\n${record.markdown ?? record.text ?? record.html ?? ''}\n${rows ? JSON.stringify(rows) : ''}\n${o.fields ? JSON.stringify(Object.keys(o.fields).map((k) => record[k])) : ''}`;
      const hash = createHash('sha1').update(basis).digest('base64url').slice(0, 16);

      if (this.cache) {
        this.cache.set(req.url, {
          etag: first(page.headers?.etag) || undefined,
          lastModified: first(page.headers?.['last-modified']) || undefined,
          hash,
          links: inScope || [],
        });
        if (cached && cached.hash === hash) {
          this.stats.unchanged++;
          this._countDone(domain);
          return;
        }
        record.change = cached ? 'changed' : 'new';
      }

      if (o.dedupeContent) {
        if (this.hashes.has(hash)) {
          this.stats.duplicates++;
          domain.onSuccess();
          return;
        }
        this.hashes.add(hash);
      }

      record.fetchedAt = new Date().toISOString();
      record.ms = Math.round(performance.now() - t0);
      const out = rows ? rows.map((row) => ({ ...row, pageUrl: finalUrl })) : [record];

      this._countDone(domain);
      this.stats.items += out.length;
      if (page.via === 'browser') this.stats.browserPages++;
      else this.stats.httpPages++;
      if (o.onPage) await o.onPage(out, { request: req, record });
      this.emit('page', record);
    } catch (err) {
      if (this.aborted) return;
      if (req.retries < o.maxRetries && isRetryableError(err)) {
        // Dropped connections and timeouts usually mean "too fast" for this site or network path: ease off, then retry.
        const wait = domain.throttle(0);
        return this._retry(req, Math.max(wait, backoff(req.retries)));
      }
      const reason = err.name === 'TimeoutError' ? `timed out after ${o.timeoutMs} ms` : err.message || String(err);
      return this._fail(req, reason);
    }
  }
}

/** Scrape exactly one page and return its record. */
export async function scrapeOne(url, options = {}) {
  let record = null;
  let failure = null;
  let skipReason = null;
  const crawler = new Crawler({
    ...options,
    startUrls: [url],
    crawl: false,
    maxPages: 1,
    useSitemap: false,
    dedupeContent: false,
    cache: undefined,
    onPage: (rows, ctx) => {
      record = options.items ? { ...ctx.record, items: rows } : ctx.record;
    },
  });
  crawler.on('failed', (f) => (failure = f));
  crawler.on('skipped', (s) => (skipReason = s.reason));
  await crawler.run();
  if (!record) throw new Error(failure ? failure.error : skipReason ? `Skipped: ${skipReason}` : 'The page returned no content');
  return record;
}
