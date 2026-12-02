import zlib from 'node:zlib';
import { scrape } from './scrape.js';
import { getRobots } from './robots.js';
import { USER_AGENT, assertPublicUrl, normalizeUrl, toUrl } from './util.js';

const MAX_SITEMAPS = 40;

const bareHost = (hostname) => hostname.replace(/^www\./, '');

async function fetchSitemap(url) {
  const response = await fetch(url, {
    headers: { 'user-agent': USER_AGENT },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) return '';
  let buffer = Buffer.from(await response.arrayBuffer());
  if (buffer[0] === 0x1f && buffer[1] === 0x8b) buffer = zlib.gunzipSync(buffer);
  return buffer.toString('utf8');
}

const decodeEntities = (text) =>
  text.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");

/** Read sitemaps (following sitemap indexes) and return every page URL they list. */
async function readSitemaps(startUrls, max) {
  const pending = [...new Set(startUrls)];
  const seen = new Set(pending);
  const pages = new Set();
  let read = 0;
  while (pending.length && read < MAX_SITEMAPS && pages.size < max) {
    const sitemapUrl = pending.shift();
    read++;
    let xml = '';
    try {
      xml = await fetchSitemap(sitemapUrl);
    } catch {
      continue;
    }
    const isIndex = /<sitemapindex[\s>]/i.test(xml);
    for (const match of xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]]+?)\s*(?:\]\]>)?\s*<\/loc>/gi)) {
      const loc = normalizeUrl(decodeEntities(match[1]));
      if (!loc) continue;
      if (isIndex || /\.xml(\.gz)?$/i.test(new URL(loc).pathname)) {
        if (!seen.has(loc)) {
          seen.add(loc);
          pending.push(loc);
        }
      } else {
        pages.add(loc);
      }
    }
  }
  return pages;
}

/**
 * List the URLs of a website, fast, without scraping every page.
 * Uses robots.txt sitemaps, /sitemap.xml and the links on the start page.
 *
 * @param {string} input
 * @param {object} [options]
 * @param {number}  [options.limit]             Default 5000.
 * @param {string}  [options.search]            Keep only URLs containing this text.
 * @param {boolean} [options.includeSubdomains] Default false.
 * @param {boolean} [options.allowPrivate]      Default true.
 */
export async function map(input, { limit = 5000, search, includeSubdomains = false, allowPrivate = true } = {}) {
  const start = toUrl(input);
  if (!allowPrivate) await assertPublicUrl(start.href);
  const host = bareHost(start.hostname);
  const sameSite = (url) => {
    const candidate = bareHost(new URL(url).hostname);
    return candidate === host || (includeSubdomains && candidate.endsWith(`.${host}`));
  };

  const robots = await getRobots(start.href);
  const sitemapUrls = [...robots.getSitemaps(), `${start.origin}/sitemap.xml`]
    .map((url) => normalizeUrl(url))
    .filter((url) => url && sameSite(url));

  const [fromSitemaps, fromPage] = await Promise.all([
    readSitemaps(sitemapUrls, limit * 2),
    scrape(start.href, { formats: ['links'], allowPrivate })
      .then((page) => page.links)
      .catch(() => []),
  ]);

  const needle = search?.toLowerCase();
  const urls = new Set([start.href]);
  for (const url of [...fromPage, ...fromSitemaps]) {
    if (!sameSite(url)) continue;
    if (needle && !url.toLowerCase().includes(needle)) continue;
    urls.add(url);
  }
  if (needle && !start.href.toLowerCase().includes(needle)) urls.delete(start.href);
  return [...urls].slice(0, limit);
}
