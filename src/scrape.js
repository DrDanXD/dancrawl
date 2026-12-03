import { performance } from 'node:perf_hooks';
import { extract } from './extract.js';
import { render } from './browser.js';
import { readCache, writeCache } from './cache.js';

import { USER_AGENT, InputError, assertPublicUrl, toUrl } from './util.js';

const MAX_BYTES = 15 * 1024 * 1024;
const MAX_PDF_BYTES = 60 * 1024 * 1024;
const FORMATS = ['markdown', 'html', 'rawHtml', 'links', 'screenshot', 'jsonLd'];

const isHtml = (type) => /html|xhtml/i.test(type) || type === '';
const isText = (type) => /^text\/|json|xml|javascript|yaml|csv/i.test(type);
const isPdf = (type, url) => /application\/pdf/i.test(type) || (/octet-stream/i.test(type) && /\.pdf$/i.test(new URL(url).pathname));
// An empty app container: the content is drawn by JavaScript.
const EMPTY_APP_ROOT = /<div[^>]+id=["']?(?:root|app|__next|__nuxt|svelte)["']?[^>]*>\s*<\/div>/i;

function decode(buffer, contentType) {
  const fromHeader = /charset=["']?([\w-]+)/i.exec(contentType)?.[1];
  const head = Buffer.from(buffer.slice(0, 2048)).toString('latin1');
  const fromMeta = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
  try {
    return new TextDecoder(fromHeader || fromMeta || 'utf-8').decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}

/** Plain HTTP fetch: far faster than a browser when the page needs no JavaScript. */
async function fetchStatic(url, { timeout, guard }) {
  const signal = AbortSignal.timeout(timeout);
  let current = url;
  for (let hop = 0; hop < 10; hop++) {
    const response = await fetch(current, {
      redirect: 'manual',
      signal,
      headers: {
        'user-agent': USER_AGENT,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/pdf;q=0.8,*/*;q=0.7',
        'accept-language': 'en-US,en;q=0.9',
      },
    });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      current = new URL(location, current).href;
      if (guard) await guard(current);
      continue;
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    const pdf = isPdf(contentType, current);
    if (!pdf && !isHtml(contentType) && !isText(contentType)) {
      await response.body?.cancel();
      throw new InputError(`Unsupported content type "${contentType.split(';')[0]}" at ${current}`);
    }
    const limit = pdf ? MAX_PDF_BYTES : MAX_BYTES;
    if (Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel();
      throw new InputError(`Page is larger than ${limit / 1024 / 1024} MB: ${current}`);
    }
    const buffer = await response.arrayBuffer();
    const page = { status: response.status, finalUrl: current, contentType, rendered: false };
    // A page that sets cookies must be loaded by the browser itself, or its own API calls may fail.
    if (response.headers.has('set-cookie')) page.setsCookies = true;
    if (pdf && response.ok) page.pdf = await (await import('./pdf.js')).readPdf(buffer, current); // loaded only when a PDF shows up
    else page.body = pdf ? '' : decode(buffer, contentType);
    return page;
  }
  throw new Error(`Too many redirects: ${url}`);
}

/** A static fetch that came back blocked or nearly empty probably needs JavaScript. */
function needsBrowser(page, extracted) {
  // 429 means "slow down". A browser would only be a second request the site just asked us not to send.
  if ([401, 403, 503].includes(page.status)) return true;
  if (page.status >= 400) return false;
  if (EMPTY_APP_ROOT.test(page.body)) return true;
  if (!/<script/i.test(page.body)) return false;
  const visibleText = extracted.markdown.replace(/[#*_>`\-[\]()!|]/g, '').trim().length;
  // Hardly any text, or a big page that is nearly all code: an app shell waiting for its JavaScript.
  return visibleText < 500 || (visibleText < 1500 && page.body.length > 60000 && visibleText < 0.01 * page.body.length);
}

const BLOCK_PAGE = /attention required|access denied|request blocked|are you a robot|unusual traffic|just a moment|verify you are human|pardon our interruption|captcha/i;

/** A short answer with a refusal status or a "prove you are human" title is a bot wall, not the page. */
function refusal(page, extracted) {
  if (page.pdf || extracted.markdown.length > 6000) return null;
  if (page.status === 429) {
    return 'The site is rate-limiting this address (HTTP 429). Wait before asking again and space out requests to it; a cached copy (maxAge) avoids repeat fetches.';
  }
  const refused = [401, 403, 503].includes(page.status);
  if (!refused && !BLOCK_PAGE.test(extracted.metadata.title || '')) return null;
  return `The site refused this request${refused ? ` (HTTP ${page.status})` : ''}. It probably blocks automated visitors; a residential proxy in DANCRAWL_PROXY usually gets through.`;
}

function plainTextResult(page) {
  const type = page.contentType.split(';')[0];
  const fence = /json|xml|javascript|yaml|csv/.test(type) ? type.split('/').pop().replace('+xml', '') : null;
  return {
    markdown: fence ? `\`\`\`${fence}\n${page.body.trim()}\n\`\`\`` : page.body.trim(),
    html: '',
    links: [],
    metadata: {},
  };
}

/** Page -> markdown, links, metadata. The conversion is remembered next to the page, so a cached page costs nothing to re-read. */
function read(page, extractOptions) {
  if (page.pdf) return page.pdf;
  if (!isHtml(page.contentType)) return plainTextResult(page);
  const view = `${extractOptions.onlyMainContent}|${extractOptions.images}`;
  page.views ??= {};
  return (page.views[view] ??= extract(page.body, page.finalUrl, extractOptions));
}

const defaultMaxAge = () => Number(process.env.DANCRAWL_MAX_AGE_MS) || 0;

/**
 * Scrape one page into clean markdown. HTML pages and PDFs are supported.
 *
 * @param {string} input URL (scheme optional).
 * @param {object} [options]
 * @param {string[]} [options.formats]        Any of markdown, html, rawHtml, links, screenshot, jsonLd. Default ["markdown"].
 * @param {object}   [options.fields]         Structured data: name -> CSS selector, e.g. { price: ".price", image: "img.main@src" }.
 * @param {object}   [options.items]          One row per repeating element: { selector: ".product", fields: { name: "h3" } }.
 * @param {boolean}  [options.onlyMainContent] Drop navigation, footers, sidebars. Default true.
 * @param {boolean}  [options.images]         Keep images in the markdown. Default true.
 * @param {'auto'|'always'|'never'} [options.render] When to use the browser. Default "auto".
 * @param {number}   [options.waitFor]        Extra milliseconds to wait in the browser.
 * @param {number}   [options.timeout]        Milliseconds. Default 30000.
 * @param {number}   [options.maxAge]         Accept a copy fetched up to this many milliseconds ago. Default 0 (always live).
 * @param {boolean}  [options.allowPrivate]   Allow localhost and private network addresses. Default true.
 */
export async function scrape(input, options = {}) {
  const started = performance.now();
  const {
    formats = ['markdown'],
    onlyMainContent = true,
    images = true,
    render: mode = 'auto',
    waitFor = 0,
    timeout = 30000,
    maxAge = defaultMaxAge(),
    allowPrivate = true,
    fields,
    items,
  } = options;

  if (!Array.isArray(formats)) throw new InputError('formats must be a list, for example ["markdown", "links"]');
  const unknown = formats.filter((format) => !FORMATS.includes(format));
  if (unknown.length) throw new InputError(`Unknown format "${unknown[0]}". Use: ${FORMATS.join(', ')}`);
  if (!['auto', 'always', 'never'].includes(mode)) throw new InputError('render must be auto, always or never');
  const isMap = (value) => value && typeof value === 'object' && !Array.isArray(value);
  if (fields !== undefined && !isMap(fields)) throw new InputError('fields must be an object such as {"price": ".price"}');
  if (items !== undefined && !(isMap(items) && typeof items.selector === 'string' && isMap(items.fields))) {
    throw new InputError('items must look like {"selector": ".product", "fields": {"name": "h3"}}');
  }

  const url = toUrl(input).href;
  const guard = allowPrivate ? undefined : assertPublicUrl;
  if (guard) await guard(url);

  const wantScreenshot = formats.includes('screenshot');
  const browserOnly = mode === 'always' || wantScreenshot || waitFor > 0;
  if (browserOnly && mode === 'never') throw new InputError('screenshot and waitFor need the browser (render is "never")');
  const extractOptions = { onlyMainContent, images };

  let page = null;
  let extracted = null;
  let screenshot;
  let cachedAt;
  const timing = {};
  // Converting can happen at two points (to decide whether the browser is needed, and for the answer).
  let converting = 0;
  const convert = (source) => {
    const begun = performance.now();
    try {
      return read(source, extractOptions);
    } finally {
      converting += performance.now() - begun;
    }
  };

  const cacheKey = [url, mode, waitFor].join('\n');
  const hit = wantScreenshot ? null : await readCache(cacheKey, maxAge);
  if (hit) {
    page = hit.page;
    cachedAt = hit.at;
  } else {
    if (!browserOnly) {
      const fetchStarted = performance.now();
      try {
        page = await fetchStatic(url, { timeout, guard });
        timing.fetchMs = Math.round(performance.now() - fetchStarted);
        extracted = convert(page);
      } catch (error) {
        if (mode === 'never' || error instanceof InputError) throw error;
      }
    }

    const tryBrowser =
      mode !== 'never' && (browserOnly || !page || (!page.pdf && isHtml(page.contentType) && needsBrowser(page, extracted)));
    if (tryBrowser) {
      const renderStarted = performance.now();
      try {
        // The HTML is already here: hand it to the browser instead of downloading it twice.
        const prefetched =
          page?.status === 200 && page.body && !page.setsCookies ? { url: page.finalUrl, body: page.body } : undefined;
        const live = await render(url, { timeout, waitFor, screenshot: wantScreenshot, guard, prefetched });
        page = { status: live.status, finalUrl: live.finalUrl, contentType: 'text/html', body: live.html, rendered: true };
        screenshot = live.screenshot;
        timing.renderMs = Math.round(performance.now() - renderStarted);
      } catch (error) {
        if (!page) throw error; // otherwise keep what the static fetch gave us
      }
    }
  }

  extracted = convert(page);
  timing.extractMs = Math.round(converting);
  if (!hit && page.status === 200) await writeCache(cacheKey, page);
  timing.totalMs = Math.round(performance.now() - started);

  // Structured data by CSS selector, read from the complete page (before menus and scripts are stripped).
  let picked = null;
  if ((fields || items || formats.includes('jsonLd')) && page.body && isHtml(page.contentType)) {
    const { extractPage, parseHtml } = await import('./engine/extract.js');
    const { record, rows } = extractPage(parseHtml(page.body), {
      url: page.finalUrl,
      formats: formats.includes('jsonLd') ? ['jsonLd'] : [],
      fields,
      items,
    });
    picked = { record, rows };
  }

  const result = {};
  if (fields) result.fields = Object.fromEntries(Object.keys(fields).map((name) => [name, picked?.record[name] ?? null]));
  if (items) result.items = picked?.rows ?? [];
  if (formats.includes('jsonLd')) result.jsonLd = picked?.record.jsonLd ?? [];
  if (formats.includes('markdown')) result.markdown = extracted.markdown;
  if (formats.includes('html')) result.html = extracted.html;
  if (formats.includes('rawHtml')) result.rawHtml = page.body ?? '';
  if (formats.includes('links')) result.links = [...extracted.links];
  if (screenshot) result.screenshot = screenshot;
  result.metadata = {
    ...extracted.metadata,
    sourceURL: url,
    url: page.finalUrl,
    statusCode: page.status,
    rendered: page.rendered,
    ...(extracted.metadata.warning ? { warning: extracted.metadata.warning } : {}),
    ...(refusal(page, extracted) ? { blocked: true, warning: refusal(page, extracted) } : {}),
    ...(cachedAt ? { cached: true, cachedAt: new Date(cachedAt).toISOString() } : {}),
    timing,
  };
  return result;
}

/**
 * Scrape many pages at once, sharing connections and the browser.
 * Never throws for a single bad page: failures come back as `{ url, error }`.
 *
 * @param {string[]} urls
 * @param {object} [options] Scrape options, plus `concurrency` (default 5).
 */
export async function scrapeMany(urls, { concurrency = 5, ...options } = {}) {
  if (!Array.isArray(urls) || !urls.length) throw new InputError('urls must be a non-empty list');
  const results = new Array(urls.length);
  let next = 0;
  const worker = async () => {
    while (next < urls.length) {
      const index = next++;
      try {
        results[index] = await scrape(urls[index], options);
      } catch (error) {
        results[index] = { url: String(urls[index]), error: error.message };
      }
    }
  };
  const workers = Math.min(Math.max(Number(concurrency) || 1, 1), 20, urls.length);
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}
