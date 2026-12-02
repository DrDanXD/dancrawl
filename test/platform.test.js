// Platform tests: the API server, runs in their own processes, datasets, schedules and access control.
// Everything runs against the local fixture site and a throwaway storage folder.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFixture } from './fixture-server.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dancrawl-test-'));
process.env.DANCRAWL_STORAGE_DIR = dir;
delete process.env.DANCRAWL_TOKEN;

const { startServer } = await import('../src/platform/server.js');
const { parseCron, cronMatches, nextCronTime } = await import('../src/platform/cron.js');

let fx;
let app;
let api;

before(async () => {
  fx = await startFixture({ pages: 25 });
  app = await startServer({ port: 0 });
  api = async (method, route, body, headers = {}) => {
    const res = await fetch(`${app.url}/api${route}`, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = text;
    try {
      data = JSON.parse(text);
    } catch {
      // not JSON (csv, log text)
    }
    return { status: res.status, data, headers: res.headers };
  };
});

after(async () => {
  await app.close();
  await fx.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function finished(runId, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { data } = await api('GET', `/runs/${runId}`);
    if (['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT'].includes(data.status)) return data;
    if (Date.now() > deadline) throw new Error(`run ${runId} still ${data.status}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test('cron: parsing, matching and next time', () => {
  const daily = parseCron('30 6 * * *');
  assert.ok(cronMatches(daily, new Date(2026, 0, 5, 6, 30)));
  assert.ok(!cronMatches(daily, new Date(2026, 0, 5, 6, 31)));
  const weekdays = parseCron('*/15 9-17 * * 1-5');
  assert.ok(cronMatches(weekdays, new Date(2026, 0, 5, 9, 45))); // a Monday
  assert.ok(!cronMatches(weekdays, new Date(2026, 0, 4, 9, 45))); // a Sunday
  assert.ok(cronMatches(parseCron('0 0 * * 7'), new Date(2026, 0, 4, 0, 0)), '7 also means Sunday');
  const next = nextCronTime(parseCron('@hourly'), new Date(2026, 0, 5, 10, 20));
  assert.equal(next.getHours(), 11);
  assert.equal(next.getMinutes(), 0);
  assert.throws(() => parseCron('every day'), /5 parts/);
  assert.throws(() => parseCron('61 * * * *'), /minute must be between/);
});

test('health, actors and the dashboard page', async () => {
  assert.equal((await api('GET', '/health')).data.ok, true);
  const actors = (await api('GET', '/actors')).data.map((a) => a.id);
  assert.deepEqual(actors, ['pubmed-search', 'site-crawler']);
  const page = await fetch(app.url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>Dan Crawl<\/title>/);
});

test('a saved site runs in its own process and the data comes back as JSON, JSONL and CSV', async () => {
  const created = await api('POST', '/tasks', {
    name: 'Fixture site',
    schedule: '0 6 * * *',
    input: { startUrls: [fx.url], maxPages: 100, mode: 'http', fields: { heading: 'h1' } },
  });
  assert.equal(created.status, 200);
  assert.ok(created.data.nextRunAt, 'the next scheduled time is shown');

  const started = await api('POST', `/tasks/${created.data.id}/run`, {});
  assert.equal(started.status, 200);
  const run = await finished(started.data.id);
  assert.equal(run.status, 'SUCCEEDED');
  assert.equal(run.taskName, 'Fixture site');
  assert.ok(run.itemCount >= 28, `expected at least 28 rows, got ${run.itemCount}`);
  assert.equal(run.stats.pagesDone, run.itemCount);

  const json = await api('GET', `/datasets/${run.datasetId}/items`);
  assert.equal(json.data.length, run.itemCount);
  assert.ok(json.data.some((r) => r.heading === 'Page 5'));

  const paged = await api('GET', `/datasets/${run.datasetId}/items?offset=2&limit=3&fields=url,heading`);
  assert.equal(paged.data.length, 3);
  assert.deepEqual(Object.keys(paged.data[0]), ['url', 'heading']);

  const csv = await api('GET', `/datasets/${run.datasetId}/items?format=csv&fields=url,heading,status&download=1`);
  const csvLines = csv.data.trim().split('\n');
  assert.equal(csvLines[0].replace('﻿', ''), 'url,heading,status');
  assert.equal(csvLines.length, run.itemCount + 1);
  assert.match(csv.headers.get('content-disposition'), /attachment/);

  const jsonl = await api('GET', `/datasets/${run.datasetId}/items?format=jsonl&limit=2`);
  assert.equal(jsonl.data.trim().split('\n').length, 2);

  const log = await api('GET', `/runs/${run.id}/log`);
  assert.match(log.data.text, /Done: \d+ pages/);

  const failedUrls = await api('GET', `/kv/${run.kvStoreId}/FAILED_URLS`);
  assert.equal(failedUrls.data[0].status, 404);

  const sites = await api('GET', '/tasks');
  assert.equal(sites.data[0].lastRun.status, 'SUCCEEDED');
});

test('incremental site: the second run returns only what changed', async () => {
  const site = (await api('POST', '/tasks', { name: 'Incremental', input: { startUrls: [fx.url], maxPages: 100, mode: 'http', incremental: true } })).data;
  const one = await finished((await api('POST', `/tasks/${site.id}/run`, {})).data.id);
  const two = await finished((await api('POST', `/tasks/${site.id}/run`, {})).data.id);
  assert.ok(one.itemCount >= 28);
  assert.equal(two.itemCount, 0);
  assert.equal(two.stats.unchanged, one.stats.pagesDone);
});

test('run an actor directly and wait for it; stop a long run', async () => {
  const quick = await api('POST', '/actors/site-crawler/runs?wait=30', { startUrls: [`${fx.url}/products`], crawl: false, mode: 'http' });
  assert.equal(quick.data.status, 'SUCCEEDED');
  assert.equal(quick.data.itemCount, 1);

  const slow = await api('POST', '/actors/site-crawler/runs', { startUrls: [fx.url], mode: 'http', concurrency: 1, delayMs: 400, maxPages: 500 });
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const stopping = await api('POST', `/runs/${slow.data.id}/abort`, {});
  assert.equal(stopping.status, 200);
  const stopped = await finished(slow.data.id);
  assert.equal(stopped.status, 'ABORTED');
  assert.ok(stopped.itemCount >= 1 && stopped.itemCount < 25, 'rows collected before the stop are kept');

  const removed = await api('DELETE', `/runs/${slow.data.id}`);
  assert.equal(removed.data.deleted, true);
  assert.equal((await api('GET', `/runs/${slow.data.id}`)).status, 404);
});

test('a failing actor is reported as FAILED with its error', async () => {
  const actorDir = path.join(dir, 'actors-extra', 'boom');
  fs.mkdirSync(actorDir, { recursive: true });
  fs.writeFileSync(path.join(actorDir, 'actor.json'), JSON.stringify({ title: 'Boom', description: 'Always fails', input: { properties: {} } }));
  fs.writeFileSync(path.join(actorDir, 'main.js'), 'export default async function main({ pushData }) { pushData({ kept: true }); throw new Error("the site changed its layout"); }');
  process.env.DANCRAWL_ACTORS_DIR = path.join(dir, 'actors-extra');
  try {
    const run = await finished((await api('POST', '/actors/boom/runs', {})).data.id);
    assert.equal(run.status, 'FAILED');
    assert.match(run.error, /the site changed its layout/);
    assert.equal(run.itemCount, 1, 'rows saved before the failure are kept');
  } finally {
    delete process.env.DANCRAWL_ACTORS_DIR;
  }
});

test('quick scrape returns the page in the response', async () => {
  const ok = await api('POST', '/scrape', { url: `${fx.url}/page/4`, mode: 'http' });
  assert.equal(ok.data.title, 'Page 4 | Fixture');
  assert.ok(ok.data.markdown.startsWith('# Page 4'));
  const missing = await api('POST', '/scrape', { url: `${fx.url}/missing`, mode: 'http' });
  assert.equal(missing.status, 502);
  assert.match(missing.data.error, /HTTP 404/);
  assert.equal((await api('POST', '/scrape', {})).status, 400);
});

test('bad requests get clear errors, not crashes', async () => {
  assert.match((await api('POST', '/tasks', { name: 'x', input: { startUrls: [] } })).data.error, /Start URLs/);
  assert.match((await api('POST', '/tasks', { name: 'x', input: { startUrls: ['a.com'], mode: 'warp' } })).data.error, /one of: auto, http, browser/);
  assert.match((await api('POST', '/tasks', { name: '', input: { startUrls: ['a.com'] } })).data.error, /name/);
  assert.match((await api('POST', '/tasks', { name: 'x', input: { startUrls: ['a.com'] }, schedule: 'soon' })).data.error, /Cron/);
  assert.equal((await api('GET', '/runs/..%2F..%2Fetc%2Fpasswd')).status, 400);
  assert.equal((await api('GET', '/datasets/nope_123/items')).status, 404);
  assert.equal((await api('POST', '/actors/not-an-actor/runs', {})).status, 404);
  assert.equal((await api('GET', '/no/such/route')).status, 404);
  const notJson = await fetch(`${app.url}/api/tasks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' });
  assert.equal(notJson.status, 400);
});

test('other websites cannot drive a local server', async () => {
  const crossSite = await api('POST', '/tasks', { name: 'x', input: { startUrls: ['a.com'] } }, { origin: 'https://evil.example' });
  assert.equal(crossSite.status, 403);
  const formPost = await fetch(`${app.url}/api/tasks`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
  assert.equal(formPost.status, 415);
});

test('with DANCRAWL_TOKEN set, every call needs the token', async () => {
  process.env.DANCRAWL_TOKEN = 'test-token-123';
  const locked = await startServer({ port: 0 });
  try {
    const call = (headers) => fetch(`${locked.url}/api/tasks`, { headers }).then((r) => r.status);
    assert.equal(await call({}), 401);
    assert.equal(await call({ authorization: 'Bearer wrong' }), 401);
    assert.equal(await call({ authorization: 'Bearer test-token-123' }), 200);
    assert.equal(await call({ 'x-api-key': 'test-token-123' }), 200);
    assert.equal((await fetch(`${locked.url}/api/tasks?token=test-token-123`)).status, 200);
    assert.equal((await fetch(`${locked.url}/api/health`)).status, 200, 'health stays open for uptime checks');
  } finally {
    await locked.close();
    delete process.env.DANCRAWL_TOKEN;
  }
  await assert.rejects(startServer({ port: 0, host: '0.0.0.0' }), /DANCRAWL_TOKEN/, 'a public address without a token is refused');
});
