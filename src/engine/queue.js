// Request queue: dedupes URLs, keeps one FIFO per site, and hands out work fairly across sites
// while respecting each site's own concurrency limit and delay.

import { hostKey } from './url.js';

/** Per-site state: its queue, its speed limit, and what we have learned about it. */
class DomainState {
  constructor(host, { concurrency, delayMs }) {
    this.host = host;
    this.items = [];
    this.head = 0;
    this.active = 0;
    this.nextAt = 0;
    this.concurrency = concurrency;
    this.maxConcurrency = concurrency;
    this.delayMs = delayMs;
    this.baseDelayMs = delayMs;
    this.successStreak = 0;
    this.done = 0; // pages that counted toward the budget
    this.retrying = 0; // requests waiting for another try
    // Rendering: 'undecided' until we know whether plain HTTP is enough for this site.
    this.render = 'undecided';
    this.httpHits = 0;
    this.jsHits = 0;
    this.browserNoGain = 0;
    this.robotsChecked = false;
  }

  get length() {
    return this.items.length - this.head;
  }

  push(req) {
    this.items.push(req);
  }

  shift() {
    const req = this.items[this.head];
    this.items[this.head++] = undefined;
    if (this.head > 1024 && this.head * 2 > this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return req;
  }

  /** The site pushed back (429/503): halve our speed and wait. Returns how long to wait. */
  throttle(retryAfterMs) {
    this.successStreak = 0;
    this.concurrency = Math.max(1, Math.floor(this.concurrency / 2));
    this.delayMs = Math.min(Math.max(this.delayMs * 2, 250), 10_000);
    const wait = Math.min(retryAfterMs > 0 ? retryAfterMs : 1000, 30_000);
    this.nextAt = Math.max(this.nextAt, Date.now() + wait);
    return wait;
  }

  /** A steady run of good responses earns the speed back, one step at a time. */
  onSuccess() {
    if (++this.successStreak < 25) return;
    this.successStreak = 0;
    if (this.concurrency < this.maxConcurrency) this.concurrency++;
    if (this.delayMs > this.baseDelayMs) {
      this.delayMs = Math.floor(this.delayMs / 2);
      if (this.delayMs < Math.max(50, this.baseDelayMs)) this.delayMs = this.baseDelayMs;
    }
  }
}

export class RequestQueue {
  constructor({ perDomainConcurrency = 8, delayMs = 0 } = {}) {
    this.defaults = { concurrency: perDomainConcurrency, delayMs };
    this.seen = new Set();
    this.domains = new Map();
    this.order = [];
    this.cursor = 0;
    this.size = 0;
  }

  domain(host) {
    let d = this.domains.get(host);
    if (!d) {
      d = new DomainState(host, this.defaults);
      this.domains.set(host, d);
      this.order.push(d);
    }
    return d;
  }

  /** Mark a URL as known. Returns true only the first time. */
  markSeen(url) {
    if (this.seen.has(url)) return false;
    this.seen.add(url);
    return true;
  }

  /** Add a request. Returns false if this URL was already queued or crawled (unless force). */
  add(req, { force = false } = {}) {
    if (!force && !this.markSeen(req.url)) return false;
    if (!req.host) req.host = hostKey(new URL(req.url).host); // host includes a non-default port: site.com:8080 is its own site
    this.domain(req.host).push(req);
    this.size++;
    return true;
  }

  /**
   * Next request that is allowed to start now, rotating across sites so none is starved.
   * `canServe(domain)` lets the caller hold a site back (used to share the page budget fairly).
   */
  next(now = Date.now(), canServe = null) {
    const n = this.order.length;
    for (let i = 0; i < n; i++) {
      const d = this.order[(this.cursor + i) % n];
      if (d.length > 0 && d.active < d.concurrency && now >= d.nextAt && (!canServe || canServe(d))) {
        this.cursor = (this.cursor + i + 1) % n;
        d.active++;
        d.nextAt = now + d.delayMs;
        this.size--;
        return d.shift();
      }
    }
    return null;
  }

  release(req) {
    const d = this.domains.get(req.host);
    if (d && d.active > 0) d.active--;
  }

  /** Earliest time a waiting site becomes eligible again (Infinity if only blocked by in-flight work). */
  nextReadyAt(canServe = null) {
    let at = Infinity;
    for (const d of this.order) {
      if (d.length > 0 && d.active < d.concurrency && d.nextAt < at && (!canServe || canServe(d))) at = d.nextAt;
    }
    return at;
  }
}
