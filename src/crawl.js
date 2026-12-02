import { scrape } from './scrape.js';
import { crawlDelayMs, isAllowed } from './robots.js';
import { InputError, assertPublicUrl, normalizeUrl, sleep, toUrl } from './util.js';

const NOT_A_PAGE =
  /\.(?:pdf|jpe?g|png|gif|webp|avif|svg|ico|css|m?js|json|xml|rss|atom|zip|gz|tgz|tar|rar|7z|mp[34]|m4[av]|avi|mov|webm|wav|ogg|woff2?|ttf|eot|dmg|exe|apk|docx?|xlsx?|pptx?|csv)$/i;

const bareHost = (hostname) => hostname.replace(/^www\./, '');

/** Two URLs that differ only by a trailing slash are the same page. */
const pageKey = (url) => {
  const parsed = new URL(url);
  return `${bareHost(parsed.hostname)}${parsed.pathname.replace(/\/+$/, '')}${parsed.search}`;
};

function toPatterns(list, name) {
  return [list].flat().filter(Boolean).map((source) => {
    try {
      return new RegExp(source);
    } catch {
      throw new InputError(`${name} has an invalid pattern: ${source}`);
    }
  });
}

/**
 * Crawl a website: start at one page and follow links on the same site.
 *
 * @param {string} input
 * @param {object} [options] Scrape options, plus:
 * @param {number}   [options.limit]         Max pages to return. Default 25.
 * @param {number}   [options.maxDepth]      Link hops from the start page. Default 3.
 * @param {number}   [options.concurrency]   Pages in flight at once. Default 3.
 * @param {number}   [options.delayMs]       Pause before each request. Default 200.
 * @param {string[]} [options.includePaths]  Regex list; only matching paths are crawled.
 * @param {string[]} [options.excludePaths]  Regex list; matching paths are skipped.
 * @param {boolean}  [options.respectRobots] Obey robots.txt. Default true.
 * @param {(page: object) => void} [options.onPage] Called as each page finishes.
 * @param {AbortSignal} [options.signal]     Stop early.
 * @returns {Promise<{pages: object[], errors: object[], skipped: object[]}>}
 */
export async function crawl(input, options = {}) {
  const {
    limit = 25,
    maxDepth = 3,
    concurrency = 3,
    delayMs = 200,
    includePaths = [],
    excludePaths = [],
    respectRobots = true,
    onPage,
    signal,
    formats = ['markdown'],
    ...scrapeOptions
  } = options;

  const start = toUrl(input);
  if (scrapeOptions.allowPrivate === false) await assertPublicUrl(start.href);
  const host = bareHost(start.hostname);
  const include = toPatterns(includePaths, 'includePaths');
  const exclude = toPatterns(excludePaths, 'excludePaths');
  const workers = Math.min(Math.max(Number(concurrency) || 1, 1), 10);
  const pause = Math.max(delayMs, respectRobots ? await crawlDelayMs(start.href) : 0);
  const wantLinks = formats.includes('links');

  const pages = [];
  const errors = [];
  const skipped = [];
  const seen = new Set([pageKey(start.href)]);
  const queue = [{ url: start.href, depth: 0 }];
  let claimed = 0; // pages being fetched or already returned
  let active = 0;

  function enqueue(link, depth) {
    const url = normalizeUrl(link);
    if (!url || seen.size > limit * 50) return;
    const parsed = new URL(url);
    if (bareHost(parsed.hostname) !== host || NOT_A_PAGE.test(parsed.pathname)) return;
    if (include.length && !include.some((pattern) => pattern.test(parsed.pathname))) return;
    if (exclude.some((pattern) => pattern.test(parsed.pathname))) return;
    const key = pageKey(url);
    if (seen.has(key)) return;
    seen.add(key);
    queue.push({ url, depth });
  }

  async function visit({ url, depth }) {
    try {
      if (respectRobots && !(await isAllowed(url))) {
        skipped.push({ url, reason: 'disallowed by robots.txt' });
        claimed--;
        return;
      }
      if (pause) await sleep(pause);
      const page = await scrape(url, { ...scrapeOptions, formats: [...new Set([...formats, 'links'])] });
      if (page.metadata.statusCode >= 400) throw new Error(`HTTP ${page.metadata.statusCode}`);

      const { links } = page;
      if (!wantLinks) delete page.links;
      seen.add(pageKey(page.metadata.url));
      pages.push(page);
      await onPage?.(page);
      if (depth < maxDepth) for (const link of links) enqueue(link, depth + 1);
    } catch (error) {
      errors.push({ url, error: error.message });
      claimed--;
    }
  }

  await new Promise((resolve) => {
    const pump = () => {
      if (signal?.aborted) queue.length = 0;
      while (active < workers && queue.length && claimed < limit) {
        claimed++;
        active++;
        visit(queue.shift()).finally(() => {
          active--;
          pump();
        });
      }
      if (active === 0 && (queue.length === 0 || claimed >= limit)) resolve();
    };
    pump();
  });

  return { pages, errors, skipped };
}
