// The billing pages and endpoints, served under /billing by both Dan Crawl servers.
//
//   GET  /billing                         plans, page packs, "Manage billing"
//   POST /billing/checkout                 item=pro|pages (form or JSON) -> Stripe Checkout
//   GET  /billing/success?session_id=...   fulfils the purchase and shows a new customer their API key once
//   POST /billing/portal                   key=... -> Stripe Customer Portal
//   GET  /billing/me                       Authorization: Bearer <key> -> pages left, as JSON
//   POST /billing/webhook                  Stripe events (signature checked)
//   POST /billing/webhook/connect          Connect account events (thin events, signature checked)
//   GET  /billing/creators/<token>/onboard|done|dashboard   a creator's own links
//   /billing/admin/...                     the owner's token only: status, creators, payouts, unsuspend

import {
  authenticate,
  billingEnabled,
  catalog,
  createCheckout,
  db,
  fulfillCheckout,
  httpError,
  issueKey,
  loadCustomer,
  pagesLeft,
  portalUrl,
  publicUrl,
  setSuspended,
  handleWebhook,
} from './core.js';
import { addCreator, creatorByToken, dashboardUrl, earningsCents, getCreator, handleConnectWebhook, onboardingUrl, payCreators, refreshCreator } from './connect.js';

const escape = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const dollars = (cents) => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;
const number = (n) => Number(n || 0).toLocaleString('en-US');

const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://checkout.stripe.com https://billing.stripe.com; frame-ancestors 'none'",
};

function sendPage(res, status, title, body) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title><style>
body{font:16px/1.5 system-ui,sans-serif;max-width:46rem;margin:0 auto;padding:2rem 1rem;color:#1a1a1a;background:#fafaf8}
h1{font-size:1.6rem;margin:0 0 1rem}.cards{display:grid;gap:1rem;grid-template-columns:repeat(auto-fit,minmax(15rem,1fr))}
.card{background:#fff;border:1px solid #ddd;border-radius:10px;padding:1.2rem}.price{font-size:1.6rem;font-weight:600}
button{font:inherit;padding:.55rem 1rem;border-radius:8px;border:0;background:#1a1a1a;color:#fff;cursor:pointer}
input{font:inherit;padding:.5rem;border:1px solid #bbb;border-radius:8px;width:100%;box-sizing:border-box;margin:.4rem 0}
code,pre{background:#f0efe9;border-radius:6px;padding:.15rem .35rem;word-break:break-all;white-space:pre-wrap}pre{padding:.8rem}
.muted{color:#666;font-size:.9rem}@media (prefers-color-scheme:dark){body{background:#151515;color:#eee}.card{background:#1f1f1f;border-color:#333}
code,pre{background:#2a2a2a}button{background:#eee;color:#111}.muted{color:#aaa}input{background:#222;color:#eee;border-color:#444}}
</style></head><body>${body}</body></html>`);
}

const redirect = (res, url) => {
  res.writeHead(303, { location: url, ...SECURITY_HEADERS });
  res.end();
};

const sendJson = (res, status, data) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(data));
};

async function readRaw(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw httpError(413, 'Request body is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** A form post or a JSON body, as a plain object. */
async function readFields(req) {
  const raw = (await readRaw(req, 64 * 1024)).toString('utf8');
  if (!raw) return {};
  if (String(req.headers['content-type'] || '').includes('application/json')) {
    try {
      return JSON.parse(raw);
    } catch {
      throw httpError(400, 'The request body is not valid JSON');
    }
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

const bearer = (req) => {
  const header = String(req.headers.authorization || '');
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
};

function pricingPage(res, req) {
  const items = catalog();
  const { pro, pages } = items;
  sendPage(
    res,
    200,
    'Dan Crawl pricing',
    `<h1>Dan Crawl</h1>
<p>Web pages, sites and research papers as clean markdown, for your code or for Claude. One page read is one page.</p>
<div class="cards">
 <div class="card"><h2>${escape(pro.name)}</h2><p class="price">${dollars(pro.amount)}<span class="muted"> / month</span></p>
  <p>${escape(pro.description)} Cancel any time.</p>
  <form method="post" action="/billing/checkout"><input type="hidden" name="item" value="pro"><button>Subscribe</button></form></div>
 <div class="card"><h2>${escape(pages.name)}</h2><p class="price">${dollars(pages.amount)}</p>
  <p>${escape(pages.description)}</p>
  <form method="post" action="/billing/checkout"><input type="hidden" name="item" value="pages">
  <input name="key" placeholder="Your API key, if you have one (optional)" autocomplete="off"><button>Buy pages</button></form></div>
</div>
<h2>Manage billing</h2>
<form method="post" action="/billing/portal"><input name="key" placeholder="Your API key" autocomplete="off" required><button>Open billing portal</button></form>
<p class="muted">Payments are handled by Stripe. Dan Crawl never sees your card. Server: ${escape(publicUrl(req))}</p>`,
  );
}

async function successPage(res, req, url) {
  const sessionId = url.searchParams.get('session_id') || '';
  if (!/^cs_[A-Za-z0-9_]+$/.test(sessionId)) throw httpError(400, 'This link is missing its checkout session.');
  const { done, record } = await fulfillCheckout(sessionId);
  if (!done) {
    return sendPage(res, 202, 'Payment processing', '<h1>Payment received, still clearing</h1><p>Your bank has not confirmed the payment yet. Reload this page in a minute; it shows your key as soon as the payment clears.</p>');
  }
  const base = publicUrl(req);
  const balance = `<p>Pages available now: <b>${number(pagesLeft(record))}</b>.</p>`;
  if (record.keyHash) {
    return sendPage(res, 200, 'Thank you', `<h1>Thank you!</h1>${balance}<p>Your purchase is on your existing API key.</p><p><a href="/billing">Back to billing</a></p>`);
  }
  const key = await issueKey(record);
  sendPage(
    res,
    200,
    'Your API key',
    `<h1>You're in. Here is your API key</h1>
<p><b>Copy it now.</b> It is shown only once; Dan Crawl keeps only a fingerprint of it.</p>
<pre>${escape(key)}</pre>${balance}
<h2>Use it in Claude</h2><p>Settings → Connectors → Add custom connector, with this address:</p>
<pre>${escape(`${base}/mcp/${key}`)}</pre>
<h2>Use it from code</h2>
<pre>${escape(`curl -X POST ${base}/v1/scrape -H "Authorization: Bearer ${key}" -H "Content-Type: application/json" -d '{"url":"https://example.com"}'`)}</pre>
<p class="muted">Treat the key like a password. Lost it? Ask the owner of this server for a new one.</p>`,
  );
}

function errorPage(res, error) {
  const status = error.statusCode || 500;
  if (status >= 500) console.error(`[billing] ${error.stack || error}`);
  sendPage(res, status, 'Something went wrong', `<h1>That did not work</h1><p>${escape(status >= 500 ? 'Stripe or this server had a problem. Try again in a minute.' : error.message)}</p><p><a href="/billing">Back to billing</a></p>`);
}

/** The owner's JSON API for running the business without a shell (Render's free plan has none). */
async function adminRoute(req, res, path) {
  const d = db();
  if (req.method === 'GET' && path === '/billing/admin/status') {
    const customers = Object.values(d.customers);
    return sendJson(res, 200, {
      customers: customers.length,
      onPlan: customers.filter((c) => ['active', 'trialing'].includes(c.status)).length,
      paused: customers.filter((c) => c.suspended).map((c) => c.id),
      creators: Object.values(d.creators).map(({ token, ...creator }) => creator),
      earnings: Object.fromEntries(
        Object.entries(d.earnings).map(([month, book]) => [month, Object.fromEntries(Object.entries(book).map(([id, pages]) => [id, { pages, cents: earningsCents(pages) }]))]),
      ),
    });
  }
  if (req.method === 'POST' && path === '/billing/admin/creators') {
    const { creator, onboardingUrl: link } = await addCreator(await readFields(req), req);
    const { token, ...shown } = creator;
    return sendJson(res, 200, { creator: shown, onboardingUrl: link, note: `Send the creator this link. Their actors earn once actor.json has "creator": "${creator.id}".` });
  }
  if (req.method === 'POST' && path === '/billing/admin/payouts') {
    const fields = await readFields(req);
    return sendJson(res, 200, await payCreators({ month: fields.month || undefined, dryRun: fields.dryRun === true || fields.dryRun === 'true' }));
  }
  const rekey = /^\/billing\/admin\/customers\/(cus_[A-Za-z0-9]+)\/key$/.exec(path);
  if (req.method === 'POST' && rekey) {
    // A customer lost their key: a new one replaces it, and the old one stops working.
    const key = await issueKey(await loadCustomer(rekey[1]));
    return sendJson(res, 200, { customer: rekey[1], key, note: 'Send this to the customer privately. The old key no longer works.' });
  }
  const pause = /^\/billing\/admin\/customers\/(cus_[A-Za-z0-9]+)\/(suspend|unsuspend)$/.exec(path);
  if (req.method === 'POST' && pause) {
    const record = await setSuspended(pause[1], pause[2] === 'suspend');
    return sendJson(res, 200, { customer: record.id, suspended: record.suspended });
  }
  const one = /^\/billing\/admin\/creators\/(crt_[A-Za-z0-9]+)$/.exec(path);
  if (req.method === 'GET' && one) {
    const { token, ...creator } = await refreshCreator(getCreator(one[1]));
    return sendJson(res, 200, creator);
  }
  throw httpError(404, `No such billing endpoint: ${req.method} ${path}`);
}

/**
 * Serve a /billing request. Returns false when the path is not a billing path, so the caller
 * goes on with its own routes. `isOwner(req)` says whether the request carries the owner's token.
 */
export async function handleBillingRoute(req, res, url, { isOwner = () => false } = {}) {
  const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
  if (path !== '/billing' && !path.startsWith('/billing/')) return false;
  const json = path.startsWith('/billing/webhook') || path.startsWith('/billing/admin') || path === '/billing/me';
  try {
    if (!billingEnabled()) throw httpError(404, 'Billing is not set up on this server.');

    if (req.method === 'POST' && path === '/billing/webhook') {
      return sendJson(res, 200, await handleWebhook(await readRaw(req), req.headers['stripe-signature']));
    }
    if (req.method === 'POST' && path === '/billing/webhook/connect') {
      return sendJson(res, 200, await handleConnectWebhook(await readRaw(req), req.headers['stripe-signature']));
    }
    if (path.startsWith('/billing/admin/')) {
      if (!isOwner(req)) throw httpError(401, "The owner's token is required.");
      return await adminRoute(req, res, path);
    }
    if (req.method === 'GET' && path === '/billing/me') {
      const record = await authenticate(bearer(req));
      if (!record) throw httpError(401, 'Send your API key as Authorization: Bearer <key>.');
      return sendJson(res, 200, {
        customer: record.id,
        plan: record.plan,
        planStatus: record.status,
        periodEnd: record.periodEnd ? new Date(record.periodEnd * 1000).toISOString() : null,
        planPagesLeft: ['active', 'trialing'].includes(record.status) ? Math.max(0, record.allowance - record.used) : 0,
        packPages: record.credits,
        pagesLeft: pagesLeft(record),
      });
    }
    if (req.method === 'GET' && path === '/billing') return pricingPage(res, req);
    if (req.method === 'GET' && path === '/billing/success') return await successPage(res, req, url);
    if (req.method === 'POST' && path === '/billing/checkout') {
      const fields = await readFields(req);
      const customer = fields.key ? await authenticate(fields.key) : null;
      if (fields.key && !customer) throw httpError(401, 'That API key was not recognised. Leave it empty to buy as a new customer.');
      const session = await createCheckout(String(fields.item || ''), { customer, req });
      return String(req.headers.accept || '').includes('application/json') ? sendJson(res, 200, { url: session.url, id: session.id }) : redirect(res, session.url);
    }
    if (req.method === 'POST' && path === '/billing/portal') {
      const record = await authenticate((await readFields(req)).key || bearer(req));
      if (!record) throw httpError(401, 'That API key was not recognised.');
      return redirect(res, await portalUrl(record, req));
    }
    const creatorLink = /^\/billing\/creators\/([A-Za-z0-9_-]{20,})\/(onboard|done|dashboard)$/.exec(path);
    if (req.method === 'GET' && creatorLink) {
      const creator = creatorByToken(creatorLink[1]);
      if (!creator) throw httpError(404, 'This creator link is not valid.');
      if (creatorLink[2] === 'onboard') return redirect(res, await onboardingUrl(creator, req));
      if (creatorLink[2] === 'dashboard') return redirect(res, await dashboardUrl(creator, req));
      await refreshCreator(creator);
      const ready = creator.transfers === 'active';
      return sendPage(
        res,
        200,
        'Creator account',
        `<h1>${ready ? 'You are all set' : 'Almost there'}</h1><p>${
          ready
            ? 'Your account can receive your monthly earnings from Dan Crawl.'
            : 'Stripe needs a little more information before it can send you money.'
        }</p><p><a href="${escape(ready ? 'dashboard' : 'onboard')}">${ready ? 'Open your Stripe dashboard' : 'Continue setup'}</a></p>`,
      );
    }
    throw httpError(404, 'Not found');
  } catch (error) {
    if (json || res.headersSent) {
      const status = error.statusCode || 500;
      if (status >= 500) console.error(`[billing] ${req.method} ${path}: ${error.stack || error}`);
      if (!res.headersSent) sendJson(res, status, { error: status >= 500 && !error.statusCode ? 'Internal error' : error.message });
      else res.end();
    } else errorPage(res, error);
  }
  return true;
}
