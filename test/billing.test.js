// Billing tests: Stripe Checkout, the plan and page packs, metering, webhooks, refunds, disputes,
// restarts, and paying creators through Connect. Stripe itself is replaced by a local stand-in
// (test/fake-stripe.js), so no key or network is needed.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startFakeStripe } from './fake-stripe.js';

const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'dancrawl-billing-'));
process.env.DANCRAWL_STORAGE_DIR = storage;
for (const key of ['DANCRAWL_TOKEN', 'DANCRAWL_MCP_TOKEN', 'DANCRAWL_PUBLIC_URL', 'RENDER_EXTERNAL_URL', 'STRIPE_AUTOMATIC_TAX', 'DANCRAWL_KEEP_AWAKE']) delete process.env[key];

const OWNER = 'owner-secret-0123456789abcdef';
const WHSEC = 'whsec_test_billing_events';
const CONNECT_WHSEC = 'whsec_test_connect_events';

const core = await import('../src/billing/core.js');
const connect = await import('../src/billing/connect.js');
const { startMcpHttp } = await import('../src/mcp.js');
const { default: Stripe } = await import('stripe');
const signer = new Stripe('sk_test_signer');

let fake;
let epmc;
let mcp;
let base;
let eventCount = 0;

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const ownerAuth = { authorization: `Bearer ${OWNER}` };

async function call(route, { method = 'GET', headers = {}, json, form, raw } = {}) {
  const init = { method, headers: { ...headers }, redirect: 'manual' };
  if (json !== undefined) {
    init.body = JSON.stringify(json);
    init.headers['content-type'] = 'application/json';
  } else if (form) {
    init.body = new URLSearchParams(form).toString();
    init.headers['content-type'] = 'application/x-www-form-urlencoded';
  } else if (raw !== undefined) init.body = raw;
  const res = await fetch(`${base}${route}`, init);
  const text = await res.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    // an HTML page
  }
  return { status: res.status, data, text, headers: res.headers };
}

/** A Stripe event, signed the way Stripe signs it. */
function sendEvent(type, object, { id = `evt_test_${++eventCount}`, signature } = {}) {
  const payload = JSON.stringify({ id, object: 'event', type, api_version: core.API_VERSION, created: Math.floor(Date.now() / 1000), data: { object } });
  const header = signature ?? signer.webhooks.generateTestHeaderString({ payload, secret: WHSEC });
  return call('/billing/webhook', { method: 'POST', headers: { 'stripe-signature': header, 'content-type': 'application/json' }, raw: payload });
}

const me = (key) => call('/billing/me', { headers: { authorization: `Bearer ${key}` } });

async function mcpClient(secret) {
  const client = new Client({ name: 'billing-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${secret}`)));
  return client;
}
const text = (result) => result.content.map((part) => part.text).join('\n');

/** Buy through Checkout the way a customer does: create the session, pay, and let the webhook arrive. */
async function buy(item, { key, paid = true, quantity } = {}) {
  const started = await call('/billing/checkout', { method: 'POST', headers: { accept: 'application/json' }, json: { item, ...(key ? { key } : {}) } });
  assert.equal(started.status, 200, JSON.stringify(started.data));
  fake.completeCheckout(started.data.id, { paid, quantity });
  const delivered = await sendEvent('checkout.session.completed', { id: started.data.id, object: 'checkout.session' });
  assert.equal(delivered.status, 200, JSON.stringify(delivered.data));
  return started.data.id;
}

const keyFrom = (html) => /dck_cus_[A-Za-z0-9]+_[A-Za-z0-9_-]{40,}/.exec(html)?.[0];

before(async () => {
  fake = await startFakeStripe();
  // Europe PMC stand-in, so a paid tool call can succeed without the internet.
  epmc = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ hitCount: 1, resultList: { result: [{ id: '1', source: 'MED', pmid: '1', title: 'Organ clocks in plasma.', pubYear: '2025', authorString: 'Roe J.' }] } }));
  });
  await new Promise((resolve) => epmc.listen(0, '127.0.0.1', resolve));
  process.env.DANCRAWL_EPMC_URL = `http://127.0.0.1:${epmc.address().port}`;
  process.env.STRIPE_API_BASE = fake.base;
  process.env.STRIPE_WEBHOOK_SECRET = WHSEC;
  process.env.STRIPE_CONNECT_WEBHOOK_SECRET = CONNECT_WHSEC;
  mcp = await startMcpHttp({ port: 0, host: '127.0.0.1', token: OWNER });
  base = `http://127.0.0.1:${mcp.server.address().port}`;
});

after(async () => {
  await mcp.platform.runs.shutdown().catch(() => {});
  await new Promise((resolve) => mcp.server.close(resolve));
  mcp.server.closeAllConnections?.();
  await fake.close();
  epmc.close();
});

describe('billing', () => {
  let keyA; // a Pro subscriber who later buys page packs
  let customerA;
  let keyB; // buys a page pack with a bank payment that clears late
  let packSession;

  test('is off until STRIPE_API_KEY is set', async () => {
    delete process.env.STRIPE_API_KEY;
    assert.equal((await call('/billing')).status, 404);
    const madeUp = `dck_cus_Nobody123_${'a'.repeat(43)}`;
    assert.equal((await call(`/mcp/${madeUp}`, { method: 'POST', json: {} })).status, 401);
    process.env.STRIPE_API_KEY = 'sk_test_fake';
    core.resetBilling();
  });

  test('setup creates the plan and the page pack once, and a price change moves the lookup key', async () => {
    const first = await core.ensureCatalog({ refresh: true });
    const again = await core.ensureCatalog({ refresh: true });
    assert.equal(fake.products.size, 2);
    assert.equal(fake.prices.size, 2, 'running setup twice creates nothing new');
    assert.equal(again.pro.priceId, first.pro.priceId);
    const plan = fake.prices.get(first.pro.priceId);
    assert.deepEqual([plan.unit_amount, plan.recurring.interval, plan.metadata.dancrawl_pages, plan.lookup_key], [1900, 'month', '20000', 'dancrawl_pro_monthly']);
    const pack = fake.prices.get(first.pages.priceId);
    assert.deepEqual([pack.unit_amount, pack.recurring, pack.metadata.dancrawl_pages], [1000, null, '10000']);

    process.env.DANCRAWL_PACK_PRICE_CENTS = '1200';
    const changed = await core.ensureCatalog({ refresh: true });
    delete process.env.DANCRAWL_PACK_PRICE_CENTS;
    assert.notEqual(changed.pages.priceId, first.pages.priceId);
    assert.equal(fake.products.size, 2, 'the same product gets the new price');
    assert.equal(fake.prices.get(first.pages.priceId).lookup_key, null, 'the lookup key moved to the new price');
    const back = await core.ensureCatalog({ refresh: true });
    assert.equal(fake.prices.get(back.pages.priceId).unit_amount, 1000);
  });

  test('the pricing page sells both, and Checkout is created the recommended way', async () => {
    const page = await call('/billing');
    assert.equal(page.status, 200);
    assert.match(page.text, /\$19/);
    assert.match(page.text, /\$10/);
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);

    const viaForm = await call('/billing/checkout', { method: 'POST', form: { item: 'pro' } });
    assert.equal(viaForm.status, 303);
    assert.match(viaForm.headers.get('location'), /^https:\/\/checkout\.stripe\.com\//);
    const params = fake.sessionParams(viaForm.headers.get('location').split('/').pop());
    assert.equal(params.mode, 'subscription');
    assert.equal(params.payment_method_types, undefined, 'payment methods come from the Dashboard, not code');
    assert.equal(params.integration_identifier, 'dancrawl_pro_qkzmtbwe');
    assert.match(params.success_url, /\/billing\/success\?session_id=\{CHECKOUT_SESSION_ID\}$/);

    const packStart = await call('/billing/checkout', { method: 'POST', headers: { accept: 'application/json' }, json: { item: 'pages' } });
    const packParams = fake.sessionParams(packStart.data.id);
    assert.equal(packParams.mode, 'payment');
    assert.equal(packParams.customer_creation, 'always', 'a pack buyer becomes a customer, so the key has someone to belong to');
    assert.equal(packParams.line_items[0].adjustable_quantity.enabled, 'true');

    assert.equal((await call('/billing/checkout', { method: 'POST', json: { item: 'gold' } })).status, 400);
    assert.equal((await call('/billing/checkout', { method: 'POST', json: { item: 'pro', key: 'not-a-key' } })).status, 401);
  });

  test('subscribing: the webhook grants the plan, and the key is shown exactly once', async () => {
    const sessionId = await buy('pro');
    const duplicate = await sendEvent('checkout.session.completed', { id: sessionId }, { id: `evt_test_${eventCount}` });
    assert.equal(duplicate.data.duplicate, true, 'a repeated event is acknowledged and skipped');

    const success = await call(`/billing/success?session_id=${sessionId}`);
    assert.equal(success.status, 200);
    keyA = keyFrom(success.text);
    assert.ok(keyA, 'the success page shows the new key');
    customerA = /dck_(cus_[A-Za-z0-9]+)_/.exec(keyA)[1];
    assert.match(success.text, new RegExp(`/mcp/${keyA}`), 'and the connector address that uses it');
    assert.equal(fake.customers.get(customerA).metadata.dancrawl_key_sha256, sha256(keyA), 'Stripe holds the fingerprint, never the key');
    assert.ok(!JSON.stringify(core.db()).includes(keyA), 'the key itself is stored nowhere');

    const reload = await call(`/billing/success?session_id=${sessionId}`);
    assert.equal(keyFrom(reload.text), undefined, 'reloading the page never shows the key again');

    const balance = await me(keyA);
    assert.equal(balance.status, 200);
    assert.deepEqual([balance.data.plan, balance.data.planStatus, balance.data.planPagesLeft, balance.data.pagesLeft], ['pro', 'active', 20000, 20000]);
    assert.equal((await me(`${keyA.slice(0, -4)}AAAA`)).status, 401, 'a wrong key is refused');
    assert.equal((await call('/billing/checkout', { method: 'POST', json: { item: 'pro', key: keyA } })).status, 409, 'no second plan');
  });

  test('webhooks with a bad or missing signature are refused', async () => {
    assert.equal((await sendEvent('checkout.session.completed', { id: 'cs_test_x' }, { signature: 't=1,v1=deadbeef' })).status, 400);
    const unsigned = await call('/billing/webhook', { method: 'POST', raw: '{"id":"evt_x","type":"charge.refunded"}' });
    assert.equal(unsigned.status, 400);
  });

  test('a customer key gets metered tools, without the owner’s saved sites', async () => {
    const client = await mcpClient(keyA);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    assert.equal(names.length, 14);
    for (const ownerOnly of ['list_runs', 'list_sites', 'save_site', 'run_site', 'delete_site']) assert.ok(!names.includes(ownerOnly), ownerOnly);

    const found = await client.callTool({ name: 'papers_search', arguments: { query: 'organ clocks' } });
    assert.ok(!found.isError, text(found));
    assert.equal((await me(keyA)).data.pagesLeft, 19999, 'one lookup is one page');

    const blocked = await client.callTool({ name: 'scrape', arguments: { url: 'http://127.0.0.1:9/' } });
    assert.ok(blocked.isError, 'private addresses stay closed to customers');
    assert.equal((await me(keyA)).data.pagesLeft, 19999, 'a failed call costs nothing');

    const actors = await client.callTool({ name: 'list_actors', arguments: {} });
    assert.ok(!actors.isError);
    assert.equal((await me(keyA)).data.pagesLeft, 19999, 'reading the catalogue is free');
    await client.close();

    const owner = await mcpClient(OWNER);
    assert.equal((await owner.listTools()).tools.length, 19, 'the owner still has everything, unmetered');
    await owner.close();

    const stranger = `dck_cus_Unknown999_${'b'.repeat(43)}`;
    assert.equal((await call(`/mcp/${stranger}`, { method: 'POST', json: {} })).status, 401);
    const lookups = fake.requests.filter((r) => r.path === '/v1/customers/cus_Unknown999').length;
    await call(`/mcp/${stranger}`, { method: 'POST', json: {} });
    assert.equal(fake.requests.filter((r) => r.path === '/v1/customers/cus_Unknown999').length, lookups, 'made-up keys are remembered, not looked up again');
  });

  test('out of pages: refused with a link, then a page pack tops up the same key', async () => {
    const record = core.db().customers[customerA];
    record.used = record.allowance;
    const client = await mcpClient(keyA);
    const refused = await client.callTool({ name: 'papers_search', arguments: { query: 'organ clocks' } });
    assert.ok(refused.isError);
    assert.match(text(refused), /Out of pages: this needs 1 and 0 are left\. Get more at .*\/billing/);

    packSession = await buy('pages', { key: keyA, quantity: 2 });
    assert.equal(fake.sessionParams(packSession).customer, customerA, 'the pack goes to the same Stripe customer');
    const thanks = await call(`/billing/success?session_id=${packSession}`);
    assert.match(thanks.text, /existing API key/);
    assert.equal(keyFrom(thanks.text), undefined);
    assert.equal(fake.customers.get(customerA).metadata.dancrawl_credits, '20000', 'credits are copied to Stripe straight away');

    const used = await client.callTool({ name: 'papers_search', arguments: { query: 'organ clocks' } });
    assert.ok(!used.isError, text(used));
    const balance = (await me(keyA)).data;
    assert.deepEqual([balance.planPagesLeft, balance.packPages, balance.pagesLeft], [0, 19999, 19999]);
    await client.close();
  });

  test('a bank payment that has not cleared grants nothing until it does', async () => {
    const sessionId = await buy('pages', { paid: false });
    const waiting = await call(`/billing/success?session_id=${sessionId}`);
    assert.equal(waiting.status, 202);
    assert.equal(keyFrom(waiting.text), undefined);
    assert.equal(Object.keys(core.db().sessions).includes(sessionId), false);

    fake.clearPayment(sessionId);
    assert.equal((await sendEvent('checkout.session.async_payment_succeeded', { id: sessionId })).status, 200);
    keyB = keyFrom((await call(`/billing/success?session_id=${sessionId}`)).text);
    assert.ok(keyB);
    const balance = (await me(keyB)).data;
    assert.deepEqual([balance.plan, balance.packPages, balance.pagesLeft], [null, 10000, 10000]);
  });

  test('customer crawls: capped to the pages left, private networks blocked, only their own runs', async () => {
    const before = (await me(keyA)).data.pagesLeft;
    const client = await mcpClient(keyA);
    const report = await client.callTool({ name: 'crawl_site', arguments: { start_urls: ['http://127.0.0.1:9/'], max_pages: 100_000, wait_seconds: 60 } });
    const runId = /run_[A-Za-z0-9]+/.exec(text(report))?.[0];
    assert.ok(runId, text(report));
    const run = mcp.platform.runs.get(runId);
    assert.equal(run.input.maxPages, before, 'the crawl may not read more pages than are left');
    assert.equal(run.input.blockPrivate, true);
    assert.equal(run.trigger, 'customer');
    await mcp.platform.runs.waitFor(runId, 60_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(core.db().runs[runId].charged, 0, 'blocked pages are not pages read');
    assert.equal((await me(keyA)).data.pagesLeft, before, 'the hold is released when the run ends');

    const own = await client.callTool({ name: 'get_run', arguments: { run_id: runId } });
    assert.ok(!own.isError);
    await client.close();

    const other = await mcpClient(keyB);
    const peek = await other.callTool({ name: 'get_run', arguments: { run_id: runId } });
    assert.ok(peek.isError, 'another customer cannot see it');
    const results = await other.callTool({ name: 'get_results', arguments: { run_id: runId } });
    assert.ok(results.isError, 'or read its rows');
    await other.close();
  });

  test('the dashboard server takes customer keys on /v1 and /mcp, and nowhere else', async () => {
    process.env.DANCRAWL_TOKEN = OWNER;
    const { startServer } = await import('../src/platform/server.js');
    const app = await startServer({ port: 0 });
    try {
      const auth = { authorization: `Bearer ${keyB}`, 'content-type': 'application/json' };
      const before = (await me(keyB)).data.pagesLeft;
      const blocked = await fetch(`${app.url}/v1/scrape`, { method: 'POST', headers: auth, body: JSON.stringify({ url: 'http://127.0.0.1:9/' }) });
      assert.ok(blocked.status >= 400 && blocked.status < 500, `private address refused (${blocked.status})`);
      assert.equal((await me(keyB)).data.pagesLeft, before, 'and not charged');
      assert.equal((await fetch(`${app.url}/v1/crawl`, { method: 'POST', headers: auth, body: '{}' })).status, 403);
      assert.equal((await fetch(`${app.url}/api/runs`, { headers: auth })).status, 401, 'the owner’s API stays closed');
      const tools = await fetch(`${app.url}/mcp`, {
        method: 'POST',
        headers: { ...auth, accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      assert.equal(tools.status, 200);
      const body = await tools.text();
      const listed = JSON.parse(body.startsWith('{') ? body : /^data: (.*)$/m.exec(body)[1]).result.tools.map((tool) => tool.name);
      assert.equal(listed.length, 14);
      assert.ok(listed.includes('papers_search') && !listed.includes('save_site'));
    } finally {
      delete process.env.DANCRAWL_TOKEN;
      await app.close();
    }
  });

  test('a refund takes back its pages, once', async () => {
    const charge = [...fake.charges.values()].find((c) => c.customer === customerA);
    assert.equal(charge.amount, 2000);
    const before = (await me(keyA)).data.packPages;
    charge.amount_refunded = 1000;
    await sendEvent('charge.refunded', charge);
    assert.equal((await me(keyA)).data.packPages, before - 10000, 'half the money back is half the pages back');
    await sendEvent('charge.refunded', charge);
    assert.equal((await me(keyA)).data.packPages, before - 10000, 'the same refund is not taken twice');
    assert.equal(fake.customers.get(customerA).metadata.dancrawl_credits, String(before - 10000));
  });

  test('a dispute pauses the key until the owner lifts it', async () => {
    const charge = [...fake.charges.values()].find((c) => c.customer === customerA);
    await sendEvent('charge.dispute.created', { id: 'dp_test_1', object: 'dispute', charge: charge.id });
    const paused = await me(keyA);
    assert.equal(paused.status, 403);
    assert.match(paused.data.error, /paused/);
    assert.equal((await call(`/mcp/${keyA}`, { method: 'POST', json: {} })).status, 403);
    assert.equal(fake.customers.get(customerA).metadata.dancrawl_suspended, 'true', 'the pause survives a restart');

    assert.equal((await call(`/billing/admin/customers/${customerA}/unsuspend`, { method: 'POST' })).status, 401, 'only the owner can lift it');
    const lifted = await call(`/billing/admin/customers/${customerA}/unsuspend`, { method: 'POST', headers: ownerAuth });
    assert.deepEqual(lifted.data, { customer: customerA, suspended: false });
    assert.equal((await me(keyA)).status, 200);
  });

  test('after a restart with an empty disk, every balance is rebuilt from Stripe', async () => {
    const beforeA = (await me(keyA)).data;
    const beforeB = (await me(keyB)).data;
    await core.flushUsage();
    core.resetBilling();
    fs.rmSync(path.join(storage, 'billing'), { recursive: true, force: true });

    const afterA = (await me(keyA)).data;
    const afterB = (await me(keyB)).data;
    assert.deepEqual(afterA, beforeA, 'plan, pages used this month and pack pages all come back');
    assert.deepEqual(afterB, beforeB);
  });

  test('a cancelled plan stops the monthly pages; pack pages keep working', async () => {
    const subscription = [...fake.subscriptions.values()].find((s) => s.customer === customerA);
    subscription.status = 'canceled';
    await sendEvent('customer.subscription.deleted', subscription);
    const balance = (await me(keyA)).data;
    assert.deepEqual([balance.planStatus, balance.planPagesLeft], ['canceled', 0]);
    assert.equal(balance.pagesLeft, balance.packPages);

    const portal = await call('/billing/portal', { method: 'POST', form: { key: keyA } });
    assert.equal(portal.status, 303);
    assert.match(portal.headers.get('location'), /^https:\/\/billing\.stripe\.com\//);
  });

  test('creators: onboarding, earnings, and a monthly payout that never pays twice', async () => {
    assert.equal((await call('/billing/admin/creators', { method: 'POST', json: { name: 'Ana' } })).status, 401);
    const added = await call('/billing/admin/creators', { method: 'POST', headers: ownerAuth, json: { name: 'Ana', email: 'ana@example.com', country: 'US' } });
    assert.equal(added.status, 200, JSON.stringify(added.data));
    const { creator } = added.data;
    assert.match(added.data.onboardingUrl, /^https:\/\/connect\.stripe\.com\/account_onboarding\//);
    assert.equal(creator.token, undefined, 'the private link token is not echoed');

    const created = fake.requests.find((r) => r.method === 'POST' && r.path === '/v2/core/accounts').body;
    assert.equal(created.dashboard, 'express');
    assert.deepEqual(created.defaults.responsibilities, { fees_collector: 'application', losses_collector: 'application' });
    assert.equal(created.configuration.recipient.capabilities.stripe_balance.stripe_transfers.requested, true);
    assert.equal(created.identity.country, 'us');

    const { token } = core.db().creators[creator.id];
    const relink = await call(`/billing/creators/${token}/onboard`);
    assert.equal(relink.status, 303, 'an expired onboarding link makes a new one');
    assert.equal((await call(`/billing/creators/${'x'.repeat(32)}/onboard`)).status, 404);
    assert.match((await call(`/billing/creators/${token}/done`)).text, /Almost there/);

    // An actor that names Ana as its creator earns her a share of the pages customers spend on it.
    const actors = fs.mkdtempSync(path.join(os.tmpdir(), 'dancrawl-actors-'));
    fs.mkdirSync(path.join(actors, 'ana-reader'));
    fs.writeFileSync(path.join(actors, 'ana-reader', 'actor.json'), JSON.stringify({ title: 'Ana reader', creator: creator.id }));
    process.env.DANCRAWL_ACTORS_DIR = actors;
    try {
      const record = core.db().customers[customerA];
      assert.equal(core.charge(record, 300, { actorId: 'ana-reader' }), 300);
    } finally {
      delete process.env.DANCRAWL_ACTORS_DIR;
    }
    const thisMonth = new Date().toISOString().slice(0, 7);
    assert.equal(core.db().earnings[thisMonth][creator.id], 300);

    const lastMonth = connect.previousMonth();
    core.db().earnings[lastMonth] = { [creator.id]: 10_000, crt_gone: 5000 };
    core.save();
    const payout = (body) => call('/billing/admin/payouts', { method: 'POST', headers: ownerAuth, json: body });

    const early = await payout({ month: lastMonth, dryRun: true });
    const rowFor = (result) => result.data.results.find((row) => row.creator === creator.id);
    assert.match(rowFor(early).status, /onboarding not finished/);
    assert.match(early.data.results.find((row) => row.creator === 'crt_gone').status, /creator removed/);

    // Stripe tells us (a thin event) that Ana finished onboarding.
    fake.finishOnboarding(creator.accountId);
    const thin = JSON.stringify({
      id: 'evt_test_thin_1',
      object: 'v2.core.event',
      type: 'v2.core.account[configuration.recipient].capability_status_updated',
      created: new Date().toISOString(),
      related_object: { id: creator.accountId, type: 'v2.core.account', url: `/v2/core/accounts/${creator.accountId}` },
    });
    const badThin = await call('/billing/webhook/connect', { method: 'POST', headers: { 'stripe-signature': 't=1,v1=00' }, raw: thin });
    assert.equal(badThin.status, 400);
    const goodThin = await call('/billing/webhook/connect', {
      method: 'POST',
      headers: { 'stripe-signature': signer.webhooks.generateTestHeaderString({ payload: thin, secret: CONNECT_WHSEC }) },
      raw: thin,
    });
    assert.equal(goodThin.status, 200, JSON.stringify(goodThin.data));
    assert.equal(core.db().creators[creator.id].transfers, 'active');
    assert.match((await call(`/billing/creators/${token}/done`)).text, /all set/);

    const dry = await payout({ month: lastMonth, dryRun: true });
    assert.deepEqual([rowFor(dry).status, rowFor(dry).amount], ['would pay', 500], '10,000 pages at $10 per 10,000, half to the creator');
    assert.equal(fake.transfers.size, 0, 'a dry run moves no money');

    const paid = await payout({ month: lastMonth });
    assert.equal(rowFor(paid).status, 'paid');
    const transfer = fake.transfers.get(rowFor(paid).transfer);
    assert.deepEqual([transfer.amount, transfer.currency, transfer.destination, transfer.transfer_group], [500, 'usd', creator.accountId, `dancrawl_${lastMonth}`]);
    const sent = fake.requests.find((r) => r.path === '/v1/transfers');
    assert.equal(sent.headers['idempotency-key'], `dancrawl-payout-${lastMonth}:${creator.id}`);
    assert.equal(sent.body.application_fee_amount, undefined);

    const twice = await payout({ month: lastMonth });
    assert.equal(rowFor(twice).status, 'already paid');
    assert.equal(fake.transfers.size, 1, 'running the payout again pays nobody twice');
    // Even if the local record were lost, Stripe's idempotency key returns the first transfer.
    delete core.db().payouts[`${lastMonth}:${creator.id}`];
    const replay = await payout({ month: lastMonth });
    assert.equal(rowFor(replay).transfer, transfer.id);
    assert.equal(fake.transfers.size, 1);

    assert.equal((await payout({ month: thisMonth })).status, 400, 'a month is paid only once it is over');

    const status = await call('/billing/admin/status', { headers: ownerAuth });
    assert.equal(status.data.earnings[lastMonth][creator.id].cents, 500);
    assert.ok(!JSON.stringify(status.data).includes(token), 'admin status never shows creator link tokens');
  });

  test('a lost key is replaced by the owner, and the old one stops working', async () => {
    const customerB = /dck_(cus_[A-Za-z0-9]+)_/.exec(keyB)[1];
    assert.equal((await call(`/billing/admin/customers/${customerB}/key`, { method: 'POST' })).status, 401);
    const fresh = await call(`/billing/admin/customers/${customerB}/key`, { method: 'POST', headers: ownerAuth });
    assert.equal(fresh.status, 200);
    assert.notEqual(fresh.data.key, keyB);
    assert.equal((await me(keyB)).status, 401);
    assert.equal((await me(fresh.data.key)).data.packPages, 10000);
    keyB = fresh.data.key;
  });

  test('the billing command line', async () => {
    const { runBillingCommand } = await import('../src/billing/cli.js');
    const printed = [];
    const log = console.log;
    console.log = (line) => printed.push(String(line));
    try {
      await runBillingCommand(['status']);
      await runBillingCommand(['setup']);
    } finally {
      console.log = log;
    }
    const status = JSON.parse(printed[0]);
    assert.ok(status.customers.length >= 2);
    assert.ok(status.customers.every((c) => c.keyHash === undefined), 'fingerprints are not printed');
    assert.ok(status.creators.every((c) => c.token === undefined));
    const setup = printed.slice(1).join('\n');
    assert.match(setup, /Dan Crawl Pro: 19\.00 USD per month, 20000 pages/);
    assert.match(setup, /\/billing\/webhook/);
    assert.match(setup, /checkout\.session\.async_payment_succeeded/);
    await assert.rejects(runBillingCommand(['payout', '--month', 'soon']), /month must look like/);
  });
});
