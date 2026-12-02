// Sitemaps: the site's own list of its pages. Reading it finds pages in one or two requests
// that link-following would need hundreds of requests to discover.

import zlib from 'node:zlib';

const decodeXml = (s) =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");

const LOC = /<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)\s*(?:\]\]>)?\s*<\/loc>/gi;

/**
 * Collect page URLs from one or more sitemaps, following sitemap indexes.
 * Stops as soon as `limit` URLs are collected, so huge sites cost only what you asked for.
 */
export async function collectSitemapUrls({ fetcher, sitemapUrls, limit = 1000, signal, accept = () => true, maxSitemaps = 50, log }) {
  const found = [];
  const seenPages = new Set();
  const pending = [...sitemapUrls];
  const visited = new Set();
  let fetched = 0;

  while (pending.length && found.length < limit && fetched < maxSitemaps) {
    if (signal?.aborted) break;
    const sitemapUrl = pending.shift();
    if (visited.has(sitemapUrl)) continue;
    visited.add(sitemapUrl);
    fetched++;

    let xml;
    try {
      const res = await fetcher.fetch(sitemapUrl, { signal, expect: 'any' });
      if (res.status !== 200 || !res.buffer) continue;
      let buf = res.buffer;
      if (buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
      xml = buf.toString('utf8');
    } catch (err) {
      log?.debug?.(`sitemap ${sitemapUrl} skipped: ${err.message}`);
      continue;
    }

    const isIndex = /<sitemapindex[\s>]/i.test(xml);
    LOC.lastIndex = 0;
    let m;
    while ((m = LOC.exec(xml))) {
      const loc = decodeXml(m[1]);
      if (isIndex) {
        pending.push(loc);
      } else if (!seenPages.has(loc) && accept(loc)) {
        seenPages.add(loc);
        found.push(loc);
        if (found.length >= limit) break;
      }
    }
  }
  return found;
}
