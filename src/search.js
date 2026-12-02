import { parseHTML } from 'linkedom';
import { scrape } from './scrape.js';
import { USER_AGENT, InputError } from './util.js';

export const ENGINES = ['auto', 'duckduckgo', 'bing', 'google', 'searxng'];

/** Pull results out of DuckDuckGo's no-JavaScript results page. */
export function parseDuckDuckGo(html) {
  const { document } = parseHTML(/<html[\s>]/i.test(html) ? html : `<html><body>${html}</body></html>`);
  const results = [];
  for (const node of document.querySelectorAll('.result:not(.result--ad)')) {
    const anchor = node.querySelector('a.result__a');
    if (!anchor) continue;
    // Result links are wrapped: //duckduckgo.com/l/?uddg=<real url>
    const wrapped = new URL(anchor.getAttribute('href'), 'https://duckduckgo.com');
    const url = wrapped.searchParams.get('uddg') || wrapped.href;
    if (/^https?:\/\/(www\.)?duckduckgo\.com\//.test(url)) continue;
    results.push({
      title: anchor.textContent.trim(),
      url,
      description: node.querySelector('.result__snippet')?.textContent.trim() || '',
    });
  }
  return results;
}

/** Pull results out of Bing's results page. */
export function parseBing(html) {
  const { document } = parseHTML(/<html[\s>]/i.test(html) ? html : `<html><body>${html}</body></html>`);
  const results = [];
  for (const node of document.querySelectorAll('li.b_algo')) {
    const anchor = node.querySelector('h2 a');
    const href = anchor?.getAttribute('href');
    if (!href) continue;
    // Result links are wrapped: /ck/a?...&u=a1<the real address, base64url-encoded>
    let url = href;
    try {
      const wrapped = new URL(href, 'https://www.bing.com').searchParams.get('u');
      if (wrapped?.startsWith('a1')) url = Buffer.from(wrapped.slice(2), 'base64url').toString('utf8');
    } catch {
      // keep the address as given
    }
    if (!/^https?:\/\//.test(url)) continue;
    const snippet = node.querySelector('.b_caption p, p[class^="b_lineclamp"], .b_algoSlug');
    results.push({
      title: anchor.textContent.replace(/\s+/g, ' ').trim(),
      url,
      description: (snippet?.textContent || '').replace(/\s+/g, ' ').replace(/\s*…?\s*Read more$/, '…').trim(),
    });
  }
  return results;
}

async function bing(query, limit) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=en${limit > 10 ? `&count=${Math.min(limit, 50)}` : ''}`;
  const response = await fetch(process.env.BING_URL ? `${process.env.BING_URL}?q=${encodeURIComponent(query)}` : url, {
    headers: { 'user-agent': USER_AGENT, 'accept-language': 'en-US,en;q=0.9', accept: 'text/html' },
    signal: AbortSignal.timeout(15000),
  });
  const results = parseBing(await response.text());
  if (!results.length) throw new Error(`Bing returned no results (HTTP ${response.status})`);
  return results;
}

const FALLBACK_NOTE =
  'DuckDuckGo did not answer from this server (it turns cloud servers away), so these are Bing results, ' +
  'which are often weak for automated requests. For dependable search set SERPER_API_KEY (Google results, free starter credits) or SEARXNG_URL.';

/** Attach which engine answered, without changing the list itself. */
function label(results, engine, note) {
  Object.defineProperty(results, 'engine', { value: engine, enumerable: false });
  if (note) Object.defineProperty(results, 'note', { value: note, enumerable: false });
  return results;
}

/**
 * No key and no setup: ask DuckDuckGo and Bing at the same moment. DuckDuckGo's results are used
 * when it answers quickly; it turns cloud servers away, and then Bing's results are already here.
 */
async function automatic(query, limit) {
  const fromDuck = duckDuckGo(query).then((results) => (results.length ? results : Promise.reject(new Error('DuckDuckGo returned no results'))));
  const fromBing = bing(query, limit);
  fromDuck.catch(() => {});
  fromBing.catch(() => {});
  const quick = await Promise.race([fromDuck.catch(() => null), new Promise((resolve) => setTimeout(resolve, 2500, null))]);
  if (quick) return quick;
  try {
    return label(await fromBing, 'bing', FALLBACK_NOTE);
  } catch (bingError) {
    try {
      return await fromDuck;
    } catch (duckError) {
      throw new Error(
        `Search failed. Bing: ${bingError.message}. DuckDuckGo: ${duckError.cause?.code || duckError.message}. ` +
          'For dependable search set SERPER_API_KEY (Google results) or SEARXNG_URL.',
      );
    }
  }
}

async function duckDuckGo(query) {
  const response = await fetch(process.env.DUCKDUCKGO_URL || `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    headers: { 'user-agent': USER_AGENT, 'accept-language': 'en-US,en;q=0.9' },
    signal: AbortSignal.timeout(15000),
  });
  const html = await response.text();
  const results = parseDuckDuckGo(html);
  if (!results.length && (response.status !== 200 || /anomaly/i.test(html))) {
    throw new Error(
      'DuckDuckGo refused this request (it challenges cloud and high-volume IPs). ' +
        'Set SERPER_API_KEY for Google results, or SEARXNG_URL for your own SearXNG.',
    );
  }
  return results;
}

/**
 * Your own SearXNG instance. It queries the big engines for you, Google included.
 * @param {string} [engines] Comma-separated SearXNG engine names, e.g. "google".
 */
async function searxng(baseUrl, query, engines) {
  const url = new URL('search', baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'json');
  if (engines) url.searchParams.set('engines', engines);
  const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) {
    throw new Error(`SearXNG answered HTTP ${response.status}. Enable the "json" format in its settings.yml.`);
  }
  const data = await response.json();
  const results = (data.results || []).map((item) => ({
    title: item.title || '',
    url: item.url,
    description: item.content || '',
  }));
  const failed = (data.unresponsive_engines || []).map((entry) => [entry].flat().join(': '));
  if (!results.length && failed.length) {
    throw new Error(`SearXNG returned nothing. Engines that did not answer: ${failed.join(', ')}`);
  }
  return results;
}

/** Real Google results through the Serper API (free starter credits, pay-as-you-go after). */
async function serper(key, query, limit) {
  const response = await fetch(process.env.SERPER_URL || 'https://google.serper.dev/search', {
    method: 'POST',
    headers: { 'x-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify(limit > 10 ? { q: query, num: limit } : { q: query }),
    signal: AbortSignal.timeout(20000),
  });
  if (response.status === 401 || response.status === 403) {
    throw new Error('Serper rejected the API key. Check SERPER_API_KEY.');
  }
  if (!response.ok) throw new Error(`Serper answered HTTP ${response.status}`);
  const data = await response.json();
  return (data.organic || []).map((item) => ({
    title: item.title || '',
    url: item.link,
    description: item.snippet || '',
  }));
}

/**
 * Which engine answers. Asked for explicitly, or picked from what is configured:
 * a Serper key means Google, a SearXNG URL means SearXNG, otherwise DuckDuckGo and Bing together.
 */
function pickEngine(requested) {
  const engine = String(requested || process.env.SEARCH_ENGINE || '').toLowerCase();
  if (engine && !ENGINES.includes(engine)) {
    throw new InputError(`Unknown search engine "${engine}". Use: ${ENGINES.join(', ')}`);
  }
  if (engine) return engine;
  if (process.env.SERPER_API_KEY) return 'google';
  if (process.env.SEARXNG_URL) return 'searxng';
  return 'auto';
}

function runEngine(engine, query, limit) {
  const { SERPER_API_KEY: serperKey, SEARXNG_URL: searxUrl, SEARXNG_ENGINES: searxEngines } = process.env;
  if (engine === 'google') {
    if (serperKey) return serper(serperKey, query, limit);
    if (searxUrl) return searxng(searxUrl, query, 'google');
    throw new InputError(
      'Google does not answer robots on its normal page, so Google search needs one of: ' +
        'SERPER_API_KEY (free starter credits at serper.dev), or SEARXNG_URL pointing at your own SearXNG.',
    );
  }
  if (engine === 'searxng') {
    if (!searxUrl) throw new InputError('Set SEARXNG_URL to the address of your SearXNG, e.g. http://localhost:8080');
    return searxng(searxUrl, query, searxEngines);
  }
  if (engine === 'bing') return bing(query, limit);
  if (engine === 'duckduckgo') return duckDuckGo(query);
  return automatic(query, limit);
}

/**
 * Search the web.
 *
 * @param {string} query
 * @param {object} [options] Scrape options, plus:
 * @param {number}  [options.limit]  Default 5.
 * @param {boolean} [options.scrape] Also fetch each result as markdown. Default false.
 * @param {'auto'|'duckduckgo'|'bing'|'google'|'searxng'} [options.engine] Default: chosen from your settings.
 */
export async function search(query, { limit = 5, scrape: withContent = false, engine, ...scrapeOptions } = {}) {
  const text = String(query ?? '').trim();
  if (!text) throw new InputError('A search query is required');
  const count = Math.min(Math.max(Number(limit) || 5, 1), 100);

  const found = await runEngine(pickEngine(engine), text, count);
  const results = label(found.slice(0, count), found.engine, found.note);
  if (!withContent) return results;

  const pages = await Promise.all(
    results.map(async (result) => {
      try {
        const page = await scrape(result.url, scrapeOptions);
        return { ...result, markdown: page.markdown, metadata: page.metadata };
      } catch (error) {
        return { ...result, error: error.message };
      }
    }),
  );
  return label(pages, results.engine, results.note);
}
