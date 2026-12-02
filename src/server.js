import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { scrape, scrapeMany } from './scrape.js';
import { warmBrowser } from './browser.js';
import { map } from './map.js';
import { crawl } from './crawl.js';
import { search } from './search.js';
import { InputError } from './util.js';

const MAX_BODY = 1024 * 1024;
const JOB_TTL_MS = 60 * 60 * 1000;

async function readJson(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new InputError('Request body is too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {
    // fall through
  }
  throw new InputError('Request body must be a JSON object');
}

function sameKey(given, expected) {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * HTTP API. Request and response shapes follow the common
 * "/v1/scrape, /v1/map, /v1/crawl, /v1/search" convention, so most clients
 * written for hosted scraping APIs only need their base URL changed.
 *
 * @param {object} [options]
 * @param {string}  [options.apiKey]       When set, requests need "Authorization: Bearer <key>".
 * @param {boolean} [options.allowPrivate] Let callers fetch localhost / private addresses. Default false.
 */
export function createServer({
  apiKey = process.env.DANCRAWL_API_KEY,
  allowPrivate = process.env.DANCRAWL_ALLOW_PRIVATE === '1',
} = {}) {
  const jobs = new Map();

  function startCrawl({ url, ...options }) {
    const id = randomUUID();
    const controller = new AbortController();
    const job = { status: 'scraping', data: [], errors: [], skipped: [], controller };
    jobs.set(id, job);
    crawl(url, {
      ...options,
      allowPrivate,
      signal: controller.signal,
      onPage: (page) => void job.data.push(page),
    })
      .then((result) => {
        job.status = controller.signal.aborted ? 'cancelled' : 'completed';
        job.errors = result.errors;
        job.skipped = result.skipped;
      })
      .catch((error) => {
        job.status = 'failed';
        job.error = error.message;
      })
      .finally(() => setTimeout(() => jobs.delete(id), JOB_TTL_MS).unref());
    return id;
  }

  async function handle(request, url) {
    const route = `${request.method} ${url.pathname.replace(/\/+$/, '') || '/'}`;
    if (route === 'GET /' || route === 'GET /health') return { status: 'ok', service: 'dancrawl' };

    if (apiKey) {
      const given = /^Bearer\s+(.+)$/i.exec(request.headers.authorization || '')?.[1] || '';
      if (!sameKey(given, apiKey)) throw Object.assign(new Error('Invalid or missing API key'), { status: 401 });
    }

    if (route === 'POST /v1/scrape') {
      const { url: target, ...options } = await readJson(request);
      return { success: true, data: await scrape(target, { ...options, allowPrivate }) };
    }
    if (route === 'POST /v1/batch/scrape') {
      const { urls, ...options } = await readJson(request);
      return { success: true, data: await scrapeMany(urls, { ...options, allowPrivate }) };
    }
    if (route === 'POST /v1/map') {
      const { url: target, ...options } = await readJson(request);
      return { success: true, links: await map(target, { ...options, allowPrivate }) };
    }
    if (route === 'POST /v1/search') {
      const { query, ...options } = await readJson(request);
      return { success: true, data: await search(query, { ...options, allowPrivate }) };
    }
    if (route === 'POST /v1/crawl') {
      const body = await readJson(request);
      if (!body.url) throw new InputError('A URL is required');
      const id = startCrawl(body);
      return { success: true, id, url: `/v1/crawl/${id}` };
    }

    const jobId = /^\/v1\/crawl\/([\w-]+)$/.exec(url.pathname)?.[1];
    if (jobId && (request.method === 'GET' || request.method === 'DELETE')) {
      const job = jobs.get(jobId);
      if (!job) throw Object.assign(new Error('Crawl job not found'), { status: 404 });
      if (request.method === 'DELETE') {
        job.controller.abort();
        return { success: true, status: 'cancelled' };
      }
      const { controller, ...view } = job;
      return { success: true, ...view, completed: job.data.length };
    }

    throw Object.assign(new Error(`No route for ${route}`), { status: 404 });
  }

  return http.createServer(async (request, response) => {
    let status = 200;
    let body;
    try {
      body = await handle(request, new URL(request.url, 'http://localhost'));
    } catch (error) {
      status = error.status || 500;
      body = { success: false, error: error.message };
    }
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(body));
  });
}

export function serve({ port = Number(process.env.PORT) || 3002, host = process.env.HOST || '127.0.0.1', ...options } = {}) {
  const server = createServer(options);
  warmBrowser(); // so the first JavaScript page does not pay for the browser start
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve(server));
  });
}
