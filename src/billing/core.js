// Billing with Stripe. Customers buy a monthly plan (Stripe Billing) or page packs (Stripe Payments)
// and get an API key; every page they read is counted against what they bought. Actor creators are
// paid their share through Stripe Connect (see connect.js). Everything here is off unless
// STRIPE_API_KEY is set.
//
// Where the truth lives:
//   - Stripe: customers, subscriptions, payments, and a durable copy of each customer's key hash
//     and page credits (customer metadata), so a server without a disk can rebuild after a restart.
//   - billing/state.json in the storage folder: the fast local copy, fulfilled sessions, processed
//     events, creators and their earnings.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { storageDir, writeJsonSync } from '../platform/storage.js';
import { getActor } from '../platform/actors.js';

/** The Stripe API version this code is written against (Stripe's latest when it was written). */
export const API_VERSION = '2026-11-18.endive';
/** Subscription states that grant the plan's monthly pages. */
const PLAN_STATUSES = new Set(['active', 'trialing']);
/** Labels that tag each Checkout flow in the Stripe Dashboard, so the flows can be compared. */
const CHECKOUT_LABELS = { pro: 'dancrawl_pro_qkzmtbwe', pages: 'dancrawl_pages_hvnrxjcu' };

export const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
export const billingEnabled = () => Boolean(process.env.STRIPE_API_KEY);
const idOf = (value) => (typeof value === 'string' ? value : value?.id) || null;
const automaticTax = () => process.env.STRIPE_AUTOMATIC_TAX === '1';

/** The public address customers come back to after paying. */
export function publicUrl(req) {
  const base = process.env.DANCRAWL_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
  if (base) return base.replace(/\/+$/, '');
  return req?.headers?.host ? `http://${req.headers.host}` : 'http://127.0.0.1:3000';
}

// ---------- the Stripe client ----------

let client = null;
let clientKey = '';

/** One Stripe client for the process, created on first use with the current key. */
export async function stripe() {
  const key = process.env.STRIPE_API_KEY;
  if (!key) throw httpError(503, 'Billing is not set up on this server: STRIPE_API_KEY is missing.');
  if (client && clientKey === key) return client;
  const { default: Stripe } = await import('stripe');
  const options = {
    apiVersion: API_VERSION,
    maxNetworkRetries: 2,
    appInfo: { name: 'Dan Crawl', url: 'https://github.com/DrDanXD/dancrawl' },
  };
  // Tests point the client at a stand-in Stripe on this machine.
  if (process.env.STRIPE_API_BASE) {
    const base = new URL(process.env.STRIPE_API_BASE);
    Object.assign(options, { host: base.hostname, port: Number(base.port) || 80, protocol: base.protocol.replace(':', '') });
  }
  client = new Stripe(key, options);
  clientKey = key;
  return client;
}

// ---------- what is for sale ----------

const positive = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};

/**
 * The plan and the page pack. Prices are in US cents. Change them with the environment variables
 * below; `billing setup` then creates new Stripe prices and moves the lookup keys to them.
 */
export function catalog() {
  const proPages = positive('DANCRAWL_PRO_PAGES', 20_000);
  const packPages = positive('DANCRAWL_PACK_PAGES', 10_000);
  return {
    pro: {
      kind: 'plan',
      name: 'Dan Crawl Pro',
      description: `${proPages.toLocaleString('en-US')} pages every month for scraping, crawling and search.`,
      lookupKey: 'dancrawl_pro_monthly',
      amount: positive('DANCRAWL_PRO_PRICE_CENTS', 1900),
      pages: proPages,
      interval: 'month',
    },
    pages: {
      kind: 'pack',
      name: 'Dan Crawl page pack',
      description: `${packPages.toLocaleString('en-US')} pages that never expire. Used after a plan's monthly pages run out.`,
      lookupKey: 'dancrawl_page_pack',
      amount: positive('DANCRAWL_PACK_PRICE_CENTS', 1000),
      pages: packPages,
    },
  };
}

let catalogCache = null;

/**
 * Make sure Stripe has a Product and a Price for each item, found again by lookup key.
 * Safe to run any number of times: it creates only what is missing or changed.
 */
export async function ensureCatalog({ refresh = false } = {}) {
  if (catalogCache && !refresh) return catalogCache;
  const s = await stripe();
  const out = {};
  for (const [id, item] of Object.entries(catalog())) {
    const { data } = await s.prices.list({ lookup_keys: [item.lookupKey], active: true, limit: 1 });
    let price = data[0];
    const current =
      price &&
      price.unit_amount === item.amount &&
      price.currency === 'usd' &&
      (item.interval ? price.recurring?.interval === item.interval : !price.recurring) &&
      price.metadata?.dancrawl_pages === String(item.pages);
    if (!current) {
      let productId = idOf(price?.product);
      if (productId) {
        await s.products.update(productId, { description: item.description });
      } else {
        const product = await s.products.create({
          name: item.name,
          description: item.description,
          // Set DANCRAWL_TAX_CODE to the code you chose from Stripe's tax code list before turning on Stripe Tax.
          ...(process.env.DANCRAWL_TAX_CODE ? { tax_code: process.env.DANCRAWL_TAX_CODE } : {}),
          metadata: { dancrawl_item: id },
        });
        productId = product.id;
      }
      price = await s.prices.create({
        product: productId,
        currency: 'usd',
        unit_amount: item.amount,
        lookup_key: item.lookupKey,
        transfer_lookup_key: Boolean(price), // the old price keeps working for existing subscribers
        ...(item.interval ? { recurring: { interval: item.interval } } : {}),
        metadata: { dancrawl_item: id, dancrawl_pages: String(item.pages) },
      });
    }
    out[id] = { ...item, id, priceId: price.id };
  }
  catalogCache = out;
  return out;
}

// ---------- local state ----------

let state = null;
const stateFile = () => path.join(storageDir(), 'billing', 'state.json');
const SECTIONS = ['customers', 'sessions', 'events', 'runs', 'creators', 'earnings', 'payouts'];

function mtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

/** The local billing state. Re-read when another process (the command line) changed the file. */
export function db() {
  const file = stateFile();
  if (!state || state.file !== file || (mtime(file) !== state.mtime && !state.pending)) {
    let data = {};
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      // no state yet
    }
    for (const key of SECTIONS) data[key] ??= {};
    state = { file, data, mtime: mtime(file), pending: null };
  }
  return state.data;
}

export function save() {
  if (!state) return;
  clearTimeout(state.pending);
  state.pending = null;
  // Processed-event ids are only needed while Stripe may still retry them (up to three days).
  const cutoff = Date.now() - 7 * 86_400_000;
  for (const [id, at] of Object.entries(state.data.events)) if (at < cutoff) delete state.data.events[id];
  writeJsonSync(state.file, state.data);
  state.mtime = mtime(state.file);
}

/** Many small changes (pages used) are written together, at most a second later. */
export function saveSoon() {
  if (!state || state.pending) return;
  state.pending = setTimeout(save, 1000);
  state.pending.unref?.();
}

/** Forget everything held in memory (tests, and after changing STRIPE_API_KEY). */
export function resetBilling() {
  if (state?.pending) clearTimeout(state.pending);
  state = null;
  client = null;
  catalogCache = null;
  unknown.clear();
  reserved.clear();
  dirty.clear();
}

// ---------- customers ----------

const unknown = new Map(); // customer ids Stripe does not know, so a flood of made-up keys costs no API calls

function blankCustomer(id) {
  return {
    id,
    email: null,
    keyHash: null,
    plan: null,
    status: null,
    subscriptionId: null,
    periodStart: null,
    periodEnd: null,
    allowance: 0,
    used: 0,
    credits: 0,
    suspended: false,
    createdAt: new Date().toISOString(),
  };
}

/** A subscription's state, written onto the customer record. A new billing period resets the pages used. */
export function applySubscription(record, subscription) {
  // A late event about an old, ended subscription must not undo a newer active one.
  if (record.subscriptionId && record.subscriptionId !== subscription.id && PLAN_STATUSES.has(record.status) && !PLAN_STATUSES.has(subscription.status)) {
    return record;
  }
  const item = subscription.items?.data?.[0];
  const start = item?.current_period_start ?? subscription.current_period_start ?? null;
  const end = item?.current_period_end ?? subscription.current_period_end ?? null;
  const plans = catalog();
  const planId = item?.price?.metadata?.dancrawl_item || Object.keys(plans).find((key) => plans[key].lookupKey === item?.price?.lookup_key) || 'pro';
  if (record.periodStart !== start) record.used = 0;
  record.plan = planId;
  record.status = subscription.status;
  record.subscriptionId = subscription.id;
  record.periodStart = start;
  record.periodEnd = end;
  record.allowance = Number.parseInt(item?.price?.metadata?.dancrawl_pages, 10) || plans[planId]?.pages || 0;
  return record;
}

/** The customer's record, rebuilt from Stripe when this server has not seen them (or lost its disk). */
export async function loadCustomer(id) {
  const d = db();
  if (d.customers[id]) return d.customers[id];
  if ((unknown.get(id) || 0) > Date.now()) throw httpError(401, 'Unknown customer');
  const s = await stripe();
  let customer;
  try {
    customer = await s.customers.retrieve(id);
  } catch (error) {
    if (error?.statusCode === 404 || error?.code === 'resource_missing') {
      unknown.set(id, Date.now() + 10 * 60_000);
      throw httpError(401, 'Unknown customer');
    }
    throw error;
  }
  if (customer.deleted) throw httpError(401, 'Unknown customer');
  const record = blankCustomer(id);
  record.email = customer.email ?? null;
  record.keyHash = customer.metadata?.dancrawl_key_sha256 || null;
  record.credits = Math.max(0, Number.parseInt(customer.metadata?.dancrawl_credits, 10) || 0);
  record.suspended = customer.metadata?.dancrawl_suspended === 'true';
  const { data: subscriptions } = await s.subscriptions.list({ customer: id, status: 'all', limit: 5 });
  const subscription = subscriptions.find((sub) => PLAN_STATUSES.has(sub.status)) || subscriptions[0];
  if (subscription) applySubscription(record, subscription);
  // Plan pages already used this period ("<period start>:<pages>"); an older period's count does not carry over.
  const [usedPeriod, usedPages] = String(customer.metadata?.dancrawl_used || '').split(':');
  if (record.periodStart && Number(usedPeriod) === record.periodStart) record.used = Math.max(0, Number.parseInt(usedPages, 10) || 0);
  d.customers[id] = record;
  save();
  return record;
}

/** Keep the durable copy in Stripe current. */
async function mirror(record, metadata) {
  const s = await stripe();
  await s.customers.update(record.id, { metadata });
}

const usage = (record) => ({ dancrawl_credits: String(record.credits), dancrawl_used: `${record.periodStart || 0}:${record.used}` });

// Customers whose pages changed since the last copy to Stripe. Copied every minute, and on shutdown.
const dirty = new Set();
export async function flushUsage() {
  const ids = [...dirty];
  dirty.clear();
  for (const id of ids) {
    const record = db().customers[id];
    if (!record) continue;
    try {
      await mirror(record, usage(record));
    } catch (error) {
      dirty.add(id);
      console.error(`[billing] could not save the page balance of ${id}: ${error.message}`);
    }
  }
  save();
}
setInterval(() => dirty.size && flushUsage(), 60_000).unref();

/** The last copy before the process exits; gives Stripe at most five seconds. */
export async function finalFlush() {
  if (!billingEnabled() || !dirty.size) return;
  await Promise.race([flushUsage().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
}

// ---------- API keys ----------

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
// The key names its customer, so checking one costs a single lookup, never a search.
const KEY = /^dck_(cus_[A-Za-z0-9]+)_([A-Za-z0-9_-]{40,})$/;
export const looksLikeKey = (value) => KEY.test(String(value || ''));

const issuing = new Map();

/** A new API key for the customer. Only its hash is kept, here and in Stripe. */
export function issueKey(record) {
  if (!issuing.has(record.id)) {
    const work = (async () => {
      const key = `dck_${record.id}_${randomBytes(32).toString('base64url')}`;
      const hash = sha256(key);
      await mirror(record, { dancrawl_key_sha256: hash }); // durable first, so a key is never shown and then lost
      record.keyHash = hash;
      save();
      return key;
    })().finally(() => issuing.delete(record.id));
    issuing.set(record.id, work);
  }
  return issuing.get(record.id);
}

/** The customer an API key belongs to, or null. A paused account is refused with a reason. */
export async function authenticate(key) {
  const match = KEY.exec(String(key || ''));
  if (!match) return null;
  let record;
  try {
    record = await loadCustomer(match[1]);
  } catch (error) {
    if (error.statusCode === 401) return null;
    throw error;
  }
  if (!record.keyHash) return null;
  const given = Buffer.from(sha256(match[0]), 'hex');
  const stored = Buffer.from(record.keyHash, 'hex');
  if (given.length !== stored.length || !timingSafeEqual(given, stored)) return null;
  if (record.suspended) {
    throw httpError(403, 'This API key is paused while a payment problem is looked at. Contact the owner of this Dan Crawl server.');
  }
  return record;
}

// ---------- counting pages ----------

const reserved = new Map(); // pages held for crawls that are still running, per customer

const planPagesLeft = (record) => (PLAN_STATUSES.has(record.status) ? Math.max(0, record.allowance - record.used) : 0);
export const pagesLeft = (record) => Math.max(0, planPagesLeft(record) + record.credits - (reserved.get(record.id) || 0));

export function requirePages(record, need = 1) {
  const left = pagesLeft(record);
  if (left < need) {
    throw httpError(402, `Out of pages: this needs ${need} and ${left} ${left === 1 ? 'is' : 'are'} left. Get more at ${publicUrl()}/billing`);
  }
}

/** Hold pages for a crawl, up to what is left. Returns how many were held. */
export function reserve(record, wanted) {
  const held = Math.max(0, Math.min(Math.floor(wanted), pagesLeft(record)));
  reserved.set(record.id, (reserved.get(record.id) || 0) + held);
  return held;
}

export function release(record, held) {
  const left = (reserved.get(record.id) || 0) - held;
  if (left > 0) reserved.set(record.id, left);
  else reserved.delete(record.id);
}

const month = (date = new Date()) => date.toISOString().slice(0, 7);

/**
 * Count pages against the plan first, then against page credits. Pages beyond both are not
 * billed (a request already under way finishes). Returns the pages actually paid for.
 */
export function charge(record, pages, { actorId } = {}) {
  record = db().customers[record.id] || record; // the current copy, in case the state file was re-read
  let left = Math.max(0, Math.floor(pages));
  const total = left;
  const fromPlan = Math.min(left, planPagesLeft(record));
  record.used += fromPlan;
  left -= fromPlan;
  const fromCredits = Math.min(left, record.credits);
  record.credits -= fromCredits;
  left -= fromCredits;
  if (fromPlan || fromCredits) dirty.add(record.id);
  const paid = total - left;
  if (paid && actorId) creditCreator(actorId, paid);
  saveSoon();
  return paid;
}

/** An actor whose actor.json names a creator earns that creator a share of the pages it used. */
function creditCreator(actorId, pages) {
  let creatorId;
  try {
    creatorId = getActor(actorId).creator;
  } catch {
    return;
  }
  const d = db();
  if (!creatorId || !d.creators[creatorId]) return;
  const book = (d.earnings[month()] ??= {});
  book[creatorId] = (book[creatorId] || 0) + pages;
}

// ---------- checkout ----------

/** A Stripe Checkout page for the plan or a page pack. */
export async function createCheckout(itemId, { customer = null, req } = {}) {
  const items = await ensureCatalog();
  const item = items[itemId];
  if (!item) throw httpError(400, `Unknown item "${itemId}". Choose one of: ${Object.keys(items).join(', ')}.`);
  if (item.kind === 'plan' && customer && PLAN_STATUSES.has(customer.status)) {
    throw httpError(409, 'You already have a plan. Change or cancel it from the Manage billing button.');
  }
  const base = publicUrl(req);
  const s = await stripe();
  return s.checkout.sessions.create({
    mode: item.kind === 'plan' ? 'subscription' : 'payment',
    line_items: [
      {
        price: item.priceId,
        quantity: 1,
        ...(item.kind === 'pack' ? { adjustable_quantity: { enabled: true, minimum: 1, maximum: 50 } } : {}),
      },
    ],
    success_url: `${base}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${base}/billing`,
    integration_identifier: CHECKOUT_LABELS[itemId] || 'dancrawl_checkout_xpwqrmzd',
    ...(customer ? { customer: customer.id } : item.kind === 'pack' ? { customer_creation: 'always' } : {}),
    ...(automaticTax() ? { automatic_tax: { enabled: true }, ...(customer ? { customer_update: { address: 'auto' } } : {}) } : {}),
  });
}

const fulfilling = new Map();

/**
 * Give the customer what they paid for. Called by the webhook and by the success page, so it is
 * safe to call any number of times: each Checkout Session is fulfilled once.
 */
export function fulfillCheckout(sessionId) {
  if (!fulfilling.has(sessionId)) {
    fulfilling.set(sessionId, fulfill(sessionId).finally(() => fulfilling.delete(sessionId)));
  }
  return fulfilling.get(sessionId);
}

async function fulfill(sessionId) {
  const s = await stripe();
  const session = await s.checkout.sessions.retrieve(sessionId, { expand: ['line_items.data.price'] });
  const customerId = idOf(session.customer);
  // Delayed payment methods complete the session before the money arrives: wait for it.
  if (session.status !== 'complete' || session.payment_status === 'unpaid' || !customerId) return { done: false, session };
  const d = db();
  const record = await loadCustomer(customerId);
  if (!record.email && session.customer_details?.email) record.email = session.customer_details.email;
  if (!d.sessions[session.id]) {
    const entry = { customer: customerId, mode: session.mode, at: Date.now() };
    if (session.mode === 'payment') {
      const pages = (session.line_items?.data || []).reduce(
        (sum, line) => sum + (Number.parseInt(line.price?.metadata?.dancrawl_pages, 10) || 0) * (line.quantity || 1),
        0,
      );
      if (pages) {
        record.credits += pages;
        await mirror(record, { dancrawl_credits: String(record.credits) });
      }
      Object.assign(entry, { pages, paymentIntent: idOf(session.payment_intent) });
    } else if (session.mode === 'subscription') {
      const subscriptionId = idOf(session.subscription);
      if (subscriptionId) applySubscription(record, await s.subscriptions.retrieve(subscriptionId));
      entry.subscription = subscriptionId;
    }
    d.sessions[session.id] = entry;
    save();
  }
  return { done: true, session, record };
}

/** A link to Stripe's Customer Portal, where customers change or cancel the plan and update their card. */
export async function portalUrl(record, req) {
  const s = await stripe();
  const session = await s.billingPortal.sessions.create({ customer: record.id, return_url: `${publicUrl(req)}/billing` });
  return session.url;
}

// ---------- webhooks ----------

/** A pause on the key while a dispute or fraud warning is open. The owner lifts it with `billing unsuspend`. */
async function suspendForCharge(chargeId, reason) {
  const s = await stripe();
  const charge = await s.charges.retrieve(idOf(chargeId));
  const customerId = idOf(charge.customer);
  if (!customerId) return;
  const record = await loadCustomer(customerId);
  record.suspended = true;
  await mirror(record, { dancrawl_suspended: 'true' });
  save();
  console.warn(`[billing] paused the key of ${customerId}: ${reason} on charge ${charge.id}`);
}

export async function setSuspended(customerId, suspended) {
  const record = await loadCustomer(customerId);
  record.suspended = suspended;
  await mirror(record, { dancrawl_suspended: suspended ? 'true' : '' });
  save();
  return record;
}

/** A refunded page pack takes its pages back (in proportion, for a partial refund). */
async function takeBackRefund(charge) {
  const paymentIntent = idOf(charge.payment_intent);
  const d = db();
  const entry = Object.values(d.sessions).find((item) => paymentIntent && item.paymentIntent === paymentIntent);
  if (!entry?.pages || !charge.amount) return;
  const owed = Math.round((entry.pages * charge.amount_refunded) / charge.amount);
  const delta = owed - (entry.refundedPages || 0);
  if (delta <= 0) return;
  const record = await loadCustomer(entry.customer);
  record.credits = Math.max(0, record.credits - delta);
  entry.refundedPages = owed;
  await mirror(record, { dancrawl_credits: String(record.credits) });
  save();
}

async function syncSubscription(subscriptionId) {
  if (!subscriptionId) return;
  const s = await stripe();
  const subscription = await s.subscriptions.retrieve(subscriptionId);
  const record = await loadCustomer(idOf(subscription.customer));
  applySubscription(record, subscription);
  save();
}

/** Events to choose when adding the webhook endpoint in the Stripe Dashboard. */
export const WEBHOOK_EVENTS = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'invoice.payment_failed',
  'charge.refunded',
  'charge.dispute.created',
  'radar.early_fraud_warning.created',
];

/** Verify and act on one Stripe event. An event is recorded only once it was handled, so Stripe retries failures. */
export async function handleWebhook(rawBody, signature) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) throw httpError(503, 'STRIPE_WEBHOOK_SECRET is not set on this server.');
  const s = await stripe();
  let event;
  try {
    event = s.webhooks.constructEvent(rawBody, signature, secret);
  } catch {
    throw httpError(400, 'Webhook signature check failed');
  }
  const d = db();
  if (d.events[event.id]) return { received: true, duplicate: true };
  const object = event.data.object;
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      await fulfillCheckout(object.id);
      break;
    case 'checkout.session.async_payment_failed':
      console.warn(`[billing] a delayed payment failed for Checkout Session ${object.id}; nothing was granted`);
      break;
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
      await syncSubscription(object.id); // the latest state, whatever order events arrive in
      break;
    case 'invoice.paid':
    case 'invoice.payment_failed':
      await syncSubscription(idOf(object.parent?.subscription_details?.subscription ?? object.subscription));
      break;
    case 'charge.refunded':
      await takeBackRefund(object);
      break;
    case 'charge.dispute.created':
      await suspendForCharge(object.charge, 'dispute');
      break;
    case 'radar.early_fraud_warning.created':
      await suspendForCharge(object.charge, 'early fraud warning');
      break;
    default:
      break;
  }
  d.events[event.id] = Date.now();
  save();
  return { received: true, type: event.type };
}
