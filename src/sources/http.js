import { readCache, writeCache } from '../cache.js';
import { sleep } from '../util.js';

// Official data services ask clients to say who they are and to go easy on them.
const CLIENT = 'dancrawl/0.3 (research tools)';
const nextAllowed = new Map();

/** Space out calls to one host by at least `gapMs`. */
async function pace(host, gapMs) {
  if (!gapMs) return;
  const now = Date.now();
  const at = Math.max(now, nextAllowed.get(host) || 0);
  nextAllowed.set(host, at + gapMs);
  if (at > now) await sleep(at - now);
}

/**
 * GET a data-service URL and return the response text.
 *
 * @param {string} url
 * @param {object} [options]
 * @param {number} [options.maxAge]  Reuse an answer fetched up to this many milliseconds ago.
 * @param {number} [options.gapMs]   Minimum pause between calls to the same host.
 * @param {number} [options.timeout] Milliseconds. Default 45000.
 */
export async function fetchApi(url, { maxAge = 0, gapMs = 0, timeout = 45000 } = {}) {
  const key = `api\n${url}`;
  const hit = await readCache(key, maxAge);
  if (hit) return hit.page.body;

  const { host } = new URL(url);
  await pace(host, gapMs);
  let response;
  try {
    response = await fetch(url, {
      headers: { 'user-agent': CLIENT, accept: 'application/json, application/xml;q=0.9, */*;q=0.8' },
      signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    throw new Error(`Could not reach ${host}: ${error.cause?.message || error.message}`);
  }
  const body = await response.text();
  if (!response.ok) {
    const error = new Error(`${host} answered HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  await writeCache(key, { body });
  return body;
}

export async function fetchJson(url, options) {
  const body = await fetchApi(url, options);
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`${new URL(url).host} sent something that is not JSON`);
  }
}

/** Drop empty fields so results stay compact. */
export function compact(record) {
  return Object.fromEntries(
    Object.entries(record).filter(([, value]) => value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0)),
  );
}
