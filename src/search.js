import { parseHTML } from 'linkedom';
import { scrape } from './scrape.js';
import { USER_AGENT, InputError } from './util.js';

export const ENGINES = ['duckduckgo', 'google', 'searxng'];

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

async function duckDuckGo(query) {
  const response = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    headers: { 'user-agent': USER_AGENT, 'accept-language': 'en-US,en;q=0.9' },
    signal: AbortSignal.timeout(20000),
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
 * a Serper key means Google, a SearXNG URL means SearXNG, otherwise DuckDuckGo.
 */
function pickEngine(requested) {
  const engine = String(requested || process.env.SEARCH_ENGINE || '').toLowerCase();
  if (engine && !ENGINES.includes(engine)) {
    throw new InputError(`Unknown search engine "${engine}". Use: ${ENGINES.join(', ')}`);
  }
  if (engine) return engine;
  if (process.env.SERPER_API_KEY) return 'google';
  if (process.env.SEARXNG_URL) return 'searxng';
  return 'duckduckgo';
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
  return duckDuckGo(query);
}

/**
 * Search the web.
 *
 * @param {string} query
 * @param {object} [options] Scrape options, plus:
 * @param {number}  [options.limit]  Default 5.
 * @param {boolean} [options.scrape] Also fetch each result as markdown. Default false.
 * @param {'duckduckgo'|'google'|'searxng'} [options.engine] Default: chosen from your settings.
 */
export async function search(query, { limit = 5, scrape: withContent = false, engine, ...scrapeOptions } = {}) {
  const text = String(query ?? '').trim();
  if (!text) throw new InputError('A search query is required');
  const count = Math.min(Math.max(Number(limit) || 5, 1), 100);

  const results = (await runEngine(pickEngine(engine), text, count)).slice(0, count);
  if (!withContent) return results;

  return Promise.all(
    results.map(async (result) => {
      try {
        const page = await scrape(result.url, scrapeOptions);
        return { ...result, markdown: page.markdown, metadata: page.metadata };
      } catch (error) {
        return { ...result, error: error.message };
      }
    }),
  );
}
