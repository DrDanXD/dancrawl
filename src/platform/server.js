// The API and dashboard server. Plain node:http, no framework.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { ROOT, Dataset, KeyValueStore, exportDataset, readJsonSync } from './storage.js';
import { isFinal } from './runs.js';
import { createPlatform, summarizeRun as summarize } from './platform.js';
import { listActors, getActor } from './actors.js';
import { listTasks, getTask, createTask, updateTask, patchTask, deleteTask, describeTask } from './tasks.js';
import { parseCron, cronMatches } from './cron.js';
import { scrapeOne } from '../engine/crawler.js';
import { handleMcpRequest, warmUp } from '../mcp.js';
import { keepAwake } from '../keepawake.js';
import { authenticate, billingEnabled } from '../billing/core.js';
import { handleBillingRoute } from '../billing/http.js';
import { customerV1 } from '../billing/meter.js';
import { scrape, scrapeMany } from '../scrape.js';
import { map as mapSite } from '../map.js';
import { search as searchWeb } from '../search.js';

const VERSION = readJsonSync(path.join(ROOT, 'package.json'), {}).version || '0.0.0';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(body);
}

async function readBody(req, limit = 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw fail(413, 'Request body is too large (limit 2 MB)');
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw fail(400, 'The request body is not valid JSON');
  }
}

function tokenMatches(given, expected) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const intParam = (value, fallback, min, max) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const listParam = (value) => (value ? String(value).split(',').map((s) => s.trim()).filter(Boolean) : undefined);

export async function startServer({ port = 3000, host = '127.0.0.1' } = {}) {
  const token = process.env.DANCRAWL_TOKEN || process.env.DANCRAWL_MCP_TOKEN || '';
  const local = LOOPBACK.has(host);
  if (!local && !token) {
    throw new Error(`Refusing to listen on ${host} without a password. Set DANCRAWL_TOKEN to a long random string first.`);
  }

  // On a public address, refuse to fetch localhost and private-network addresses unless the owner opts in.
  if (!local && process.env.DANCRAWL_ALLOW_PRIVATE !== '1') process.env.DANCRAWL_BLOCK_PRIVATE = '1';

  const platform = createPlatform({ recover: true });
  const { runs, startTaskRun } = platform;
  // On this machine you may read your own local sites; on a public address private networks stay off limits.
  const allowPrivate = () => process.env.DANCRAWL_BLOCK_PRIVATE !== '1';

  const routes = [];
  const route = (method, pattern, handler) => {
    const keys = [];
    const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)'))}$`);
    routes.push({ method, re, keys, handler });
  };

  function taskView(task) {
    let lastRun = null;
    if (task.lastRunId) {
      try {
        lastRun = summarize(runs.get(task.lastRunId));
      } catch {
        lastRun = null;
      }
    }
    return { ...describeTask(task), lastRun };
  }

  // ---------- routes ----------

  route('GET', '/api/health', () => ({ ok: true, version: VERSION }));

  route('GET', '/api/overview', () => {
    const all = runs.list({ limit: 100_000 }).items;
    return {
      version: VERSION,
      sites: listTasks().length,
      runs: all.length,
      running: all.filter((r) => !isFinal(r.status)).length,
      pages: all.reduce((sum, r) => sum + (r.stats?.pagesDone || 0), 0),
      items: all.reduce((sum, r) => sum + (r.itemCount || 0), 0),
      maxConcurrentRuns: runs.maxConcurrentRuns,
    };
  });

  route('GET', '/api/actors', () => listActors());
  route('GET', '/api/actors/:id', ({ params }) => getActor(params.id));

  route('POST', '/api/actors/:id/runs', async ({ params, body, query }) => {
    const run = runs.start({ actorId: params.id, input: body, trigger: 'api', webhookUrl: query.get('webhook') || '', timeoutSecs: query.get('timeout') });
    const wait = intParam(query.get('wait'), 0, 0, 300);
    return summarize(wait ? await runs.waitFor(run.id, wait * 1000) : run);
  });

  route('GET', '/api/runs', ({ query }) => {
    const { total, items } = runs.list({
      limit: intParam(query.get('limit'), 50, 1, 1000),
      offset: intParam(query.get('offset'), 0, 0, 1e9),
      taskId: query.get('taskId') || undefined,
      status: query.get('status') || undefined,
    });
    return { total, items: items.map(summarize) };
  });
  route('GET', '/api/runs/:id', ({ params }) => ({ ...summarize(runs.get(params.id)), input: runs.get(params.id).input }));
  route('POST', '/api/runs/:id/abort', ({ params }) => summarize(runs.abort(params.id)));
  route('DELETE', '/api/runs/:id', ({ params }) => (runs.delete(params.id), { deleted: true }));

  route('GET', '/api/runs/:id/log', ({ params, query, res }) => {
    runs.get(params.id);
    const file = runs.logFile(params.id);
    const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    const offset = Math.min(intParam(query.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER), size);
    const length = Math.min(size - offset, 256 * 1024);
    let text = '';
    if (length > 0) {
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, offset);
      fs.closeSync(fd);
      text = buf.toString('utf8');
    }
    if (query.get('format') === 'text') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff' });
      res.end(text);
      return undefined;
    }
    return { text, nextOffset: offset + length, size };
  });

  route('GET', '/api/datasets/:id', ({ params }) => new Dataset(params.id).info());

  route('GET', '/api/datasets/:id/items', async ({ params, query, res }) => {
    const dataset = new Dataset(params.id);
    dataset.info(); // 404 if it does not exist
    const format = (query.get('format') || 'json').toLowerCase();
    if (!['json', 'jsonl', 'csv'].includes(format)) throw fail(400, 'format must be json, jsonl or csv');
    const type = { json: 'application/json', jsonl: 'application/x-ndjson', csv: 'text/csv' }[format];
    const headers = { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
    if (query.get('download')) headers['content-disposition'] = `attachment; filename="${params.id}.${format}"`;
    res.writeHead(200, headers);
    await exportDataset(dataset, res, {
      format,
      offset: intParam(query.get('offset'), 0, 0, 1e12),
      limit: query.get('limit') ? intParam(query.get('limit'), 1000, 1, 1e12) : Infinity,
      fields: listParam(query.get('fields')),
      omit: listParam(query.get('omit')),
    });
    res.end();
    return undefined;
  });

  route('GET', '/api/kv/:id', ({ params }) => ({ keys: new KeyValueStore(params.id).keys() }));
  route('GET', '/api/kv/:id/:key', ({ params }) => {
    const value = new KeyValueStore(params.id).get(params.key);
    if (value === undefined) throw fail(404, `No value stored under "${params.key}"`);
    return value;
  });

  route('GET', '/api/tasks', () => listTasks().map(taskView));
  route('POST', '/api/tasks', ({ body }) => taskView(createTask(body)));
  route('POST', '/api/tasks/run-all', () => {
    const started = [];
    for (const task of listTasks()) {
      const busy = task.lastRunId && runs.runs.has(task.lastRunId) && !isFinal(runs.runs.get(task.lastRunId).status);
      if (!busy) started.push(summarize(startTaskRun(task, 'manual')));
    }
    return { started };
  });
  route('GET', '/api/tasks/:id', ({ params }) => taskView(getTask(params.id)));
  route('PUT', '/api/tasks/:id', ({ params, body }) => taskView(updateTask(params.id, body)));
  route('DELETE', '/api/tasks/:id', ({ params }) => (deleteTask(params.id), { deleted: true }));
  route('POST', '/api/tasks/:id/run', ({ params }) => summarize(startTaskRun(getTask(params.id), 'manual')));

  // One page, right now, in the response. No run, no dataset.
  route('POST', '/api/scrape', async ({ body }) => {
    if (!body.url || typeof body.url !== 'string') throw fail(400, 'Send {"url": "https://..."}');
    const { url, mode, formats, fields, items, waitFor, respectRobots, headers, userAgent, timeoutMs } = body;
    try {
      return await scrapeOne(url, { mode, formats, fields, items, waitFor, respectRobots, headers, userAgent, timeoutMs, maxRetries: 1 });
    } catch (err) {
      throw fail(502, `Could not scrape ${url}: ${err.message}`);
    }
  });

  // The page-reading API. Same shapes as hosted scraping APIs, so their clients only need a new base URL.
  route('POST', '/v1/scrape', async ({ body: { url, ...options } }) => ({ success: true, data: await scrape(url, { ...options, allowPrivate: allowPrivate() }) }));
  route('POST', '/v1/batch/scrape', async ({ body: { urls, ...options } }) => ({ success: true, data: await scrapeMany(urls, { ...options, allowPrivate: allowPrivate() }) }));
  route('POST', '/v1/map', async ({ body: { url, ...options } }) => ({ success: true, links: await mapSite(url, { ...options, allowPrivate: allowPrivate() }) }));
  route('POST', '/v1/search', async ({ body: { query, ...options } }) => ({ success: true, data: await searchWeb(query, { ...options, allowPrivate: allowPrivate() }) }));

  // ---------- request handling ----------

  const indexFile = path.join(ROOT, 'public', 'index.html');

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://local');
      const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;

      // On a local server, only answer requests addressed to this machine. This stops other websites
      // from reaching the API through a hostile DNS name that points at 127.0.0.1.
      const hostHeader = String(req.headers.host || '').replace(/:\d+$/, '');
      if (local && !LOOPBACK.has(hostHeader)) throw fail(403, 'This server only answers on localhost');

      // Billing pages and Stripe webhooks: public paths with their own checks.
      if (await handleBillingRoute(req, res, url, { isOwner: (r) => Boolean(token) && tokenMatches(String(r.headers.authorization || '').replace(/^Bearer\s+/i, ''), token) })) {
        return undefined;
      }
      if (req.method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, { status: 'ok', service: 'dancrawl', version: VERSION, uptimeSeconds: Math.round(process.uptime()) });
      }
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'x-frame-options': 'DENY',
          'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
        });
        return fs.createReadStream(indexFile).pipe(res);
      }
      // Claude connects here. /mcp with the token in a header, or /mcp/<token> for apps that only take a URL.
      if (pathname === '/mcp' || pathname.startsWith('/mcp/')) {
        const fromPath = pathname.length > 5 ? decodeURIComponent(pathname.slice(5)) : '';
        if (token) {
          const header = String(req.headers.authorization || '');
          const given = header.startsWith('Bearer ') ? header.slice(7) : req.headers['x-api-key'] || url.searchParams.get('token') || fromPath;
          const customer = !tokenMatches(given, token) && billingEnabled() ? await authenticate(given) : null;
          if (!tokenMatches(given, token) && !customer) {
            res.setHeader('www-authenticate', 'Bearer realm="dancrawl"');
            throw fail(401, 'Missing or wrong API token');
          }
          if (customer) {
            if (req.method !== 'POST') {
              res.setHeader('allow', 'POST');
              throw fail(405, 'Use POST');
            }
            return void (await handleMcpRequest(req, res, await readBody(req), platform, { customer }));
          }
        } else {
          if (fromPath) throw fail(404, 'Not found');
          // No token means local only: a web page in your browser must not be able to call the tools.
          const origin = req.headers.origin;
          if (origin && !LOOPBACK.has(new URL(origin).hostname)) throw fail(403, 'Cross-site requests are not allowed');
        }
        // Each request stands alone (no sessions), so there is no stream to open with GET.
        if (req.method !== 'POST') {
          res.setHeader('allow', 'POST');
          throw fail(405, 'Use POST');
        }
        return void (await handleMcpRequest(req, res, await readBody(req), platform));
      }
      if (!pathname.startsWith('/api/') && !pathname.startsWith('/v1/')) throw fail(404, 'Not found');

      // Changes must come from this dashboard or from a script, never from another website in your browser.
      if (req.method !== 'GET') {
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) throw fail(403, 'Cross-site requests are not allowed');
        const type = String(req.headers['content-type'] || '');
        if (Number(req.headers['content-length'] || 0) > 0 && !type.includes('application/json')) throw fail(415, 'Send JSON with Content-Type: application/json');
      }

      if (token && pathname !== '/api/health') {
        const header = String(req.headers.authorization || '');
        const given = header.startsWith('Bearer ') ? header.slice(7) : req.headers['x-api-key'] || url.searchParams.get('token');
        if (!tokenMatches(given, token)) {
          // A paying customer's key opens the page-reading API (/v1), metered, and nothing else.
          const customer = billingEnabled() && pathname.startsWith('/v1/') ? await authenticate(given) : null;
          if (!customer) throw fail(401, 'Missing or wrong API token');
          if (req.method !== 'POST') throw fail(405, 'Use POST');
          return void sendJson(res, 200, await customerV1(pathname, await readBody(req), customer));
        }
      }

      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.re.exec(pathname);
        if (!m) continue;
        const params = {};
        r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
        const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req);
        const result = await r.handler({ params, query: url.searchParams, body, req, res });
        if (result !== undefined && !res.headersSent) sendJson(res, 200, result);
        return undefined;
      }
      throw fail(404, `No such endpoint: ${req.method} ${pathname}`);
    } catch (err) {
      const status = err.statusCode || err.status || 500;
      if (status >= 500) console.error(`[api] ${req.method} ${req.url}: ${err.stack || err}`);
      if (!res.headersSent) sendJson(res, status, { error: err.message || 'Internal error' });
      else res.end();
      return undefined;
    }
  });

  // ---------- scheduler ----------

  const tick = () => {
    const now = new Date();
    const minute = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()} ${now.getHours()}:${now.getMinutes()}`;
    for (const task of listTasks()) {
      if (!task.schedule || task.lastScheduledAt === minute) continue;
      try {
        if (!cronMatches(parseCron(task.schedule), now)) continue;
        patchTask(task.id, { lastScheduledAt: minute });
        const last = task.lastRunId && runs.runs.get(task.lastRunId);
        if (last && !isFinal(last.status)) continue; // the previous run is still going; do not pile up
        startTaskRun(task, 'schedule');
        console.log(`[schedule] started "${task.name}"`);
      } catch (err) {
        console.error(`[schedule] "${task.name}": ${err.message}`);
      }
    }
  };
  const scheduler = setInterval(tick, 20_000);

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  warmUp();
  const awake = keepAwake();

  return {
    server,
    runs,
    awake,
    port: server.address().port,
    url: `http://${host.includes(':') ? `[${host}]` : host}:${server.address().port}`,
    tokenRequired: Boolean(token),
    async close() {
      clearInterval(scheduler);
      awake?.stop();
      await runs.shutdown();
      await new Promise((resolve) => server.close(resolve));
      server.closeAllConnections?.();
    },
  };
}
