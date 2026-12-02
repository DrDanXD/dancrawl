// robots.txt: parsed once per site, then answered from memory.

const ALLOW_ALL = { isAllowed: () => true, crawlDelay: 0, sitemaps: [] };

function ruleRegex(pattern) {
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp(`^${body}${anchored ? '$' : ''}`);
}

/** Parse robots.txt text into rules for one crawler name. */
export function parseRobots(text, agentToken = 'dancrawlbot') {
  const groups = [];
  const sitemaps = [];
  let current = null;
  let lastWasAgent = false;

  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();

    if (key === 'sitemap') {
      if (value) sitemaps.push(value);
      continue;
    }
    if (key === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [], crawlDelay: 0 };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (key === 'allow' || key === 'disallow') {
      if (!value) continue; // an empty Disallow means "nothing is disallowed"
      current.rules.push({ allow: key === 'allow', length: value.length, regex: ruleRegex(value) });
    } else if (key === 'crawl-delay') {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) current.crawlDelay = n;
    }
  }

  // The most specific matching group wins; "*" is the fallback.
  const token = agentToken.toLowerCase();
  let chosen = groups.filter((g) => g.agents.some((a) => a !== '*' && (token.includes(a) || a.includes(token))));
  if (!chosen.length) chosen = groups.filter((g) => g.agents.includes('*'));
  const rules = chosen.flatMap((g) => g.rules);
  const crawlDelay = chosen.reduce((max, g) => Math.max(max, g.crawlDelay), 0);

  return {
    sitemaps,
    crawlDelay,
    isAllowed(urlStr) {
      if (!rules.length) return true;
      let target;
      try {
        const u = new URL(urlStr);
        target = u.pathname + u.search;
      } catch {
        return true;
      }
      // Longest matching rule decides; on a tie, allow wins.
      let best = null;
      for (const r of rules) {
        if (!r.regex.test(target)) continue;
        if (!best || r.length > best.length || (r.length === best.length && r.allow && !best.allow)) best = r;
      }
      return best ? best.allow : true;
    },
  };
}

/** Product name used to pick our group in robots.txt, taken from the User-Agent string. */
export function robotsToken(userAgent) {
  const ua = String(userAgent || '');
  const m = /([A-Za-z][\w-]*bot[\w-]*)/i.exec(ua) || /compatible;\s*([A-Za-z][\w-]*)/i.exec(ua) || /^([A-Za-z][\w-]*)/.exec(ua);
  return (m ? m[1] : 'dancrawlbot').toLowerCase();
}

export class RobotsCache {
  constructor({ fetcher, userAgent, log }) {
    this.fetcher = fetcher;
    this.token = robotsToken(userAgent);
    this.log = log;
    this.cache = new Map();
  }

  /** Rules for the site that owns this URL. One fetch per site, shared by every caller. */
  get(urlStr, signal) {
    let origin;
    try {
      origin = new URL(urlStr).origin;
    } catch {
      return Promise.resolve(ALLOW_ALL);
    }
    let pending = this.cache.get(origin);
    if (!pending) {
      pending = this._load(origin, signal);
      this.cache.set(origin, pending);
    }
    return pending;
  }

  async _load(origin, signal) {
    try {
      const res = await this.fetcher.fetch(`${origin}/robots.txt`, { signal, expect: 'any' });
      if (res.status !== 200 || /^\s*<(!doctype|html)/i.test(res.text)) return ALLOW_ALL;
      return parseRobots(res.text, this.token);
    } catch (err) {
      if (signal?.aborted) {
        this.cache.delete(origin);
        return ALLOW_ALL;
      }
      this.log?.warn(`robots.txt for ${origin} could not be read (${err.message}); treating the site as open`);
      return ALLOW_ALL;
    }
  }
}
