// Paying actor creators with Stripe Connect.
//
// Dan Crawl is a marketplace: customers pay Dan Crawl, and one customer's pages can run actors from
// many creators. So the platform collects the money, and once a month sends each creator their share
// with a transfer ("separate charges and transfers"). Creators are recipient accounts (Accounts v2)
// that use Stripe's hosted onboarding and the Express dashboard; the platform sets their pricing and
// carries negative-balance risk, which is what transfer reversals need.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { newId } from '../platform/storage.js';
import { catalog, db, httpError, publicUrl, save, stripe } from './core.js';

const COUNTRY = /^[a-z]{2}$/;

/** Share of each page's value paid to the actor's creator, in percent. */
export const creatorShare = () => {
  const value = Number(process.env.DANCRAWL_CREATOR_SHARE_PERCENT);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : 50;
};

/** What a creator earns for pages, in cents. A page is worth what it costs in a page pack. */
export function earningsCents(pages) {
  const pack = catalog().pages;
  return Math.floor((pages * pack.amount * creatorShare()) / (pack.pages * 100));
}

const transfersStatus = (account) => account?.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers?.status || 'unknown';

/** Add a creator: a Stripe connected account, and the link where they finish signing up. */
export async function addCreator({ name, email, country = 'us' } = {}, req) {
  if (!name || typeof name !== 'string') throw httpError(400, 'A creator needs a name.');
  const countryCode = String(country).toLowerCase();
  if (!COUNTRY.test(countryCode)) throw httpError(400, 'country must be a two-letter code such as "us".');
  const s = await stripe();
  const account = await s.v2.core.accounts.create({
    display_name: name,
    ...(email ? { contact_email: email } : {}),
    identity: { country: countryCode },
    dashboard: 'express',
    defaults: { responsibilities: { fees_collector: 'application', losses_collector: 'application' } },
    configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
    include: ['configuration.recipient', 'requirements'],
  });
  const creator = {
    id: newId('crt'),
    name,
    accountId: account.id,
    token: randomBytes(24).toString('base64url'), // in this creator's links, so only they can open them
    transfers: transfersStatus(account),
    createdAt: new Date().toISOString(),
  };
  db().creators[creator.id] = creator;
  save();
  return { creator, onboardingUrl: await onboardingUrl(creator, req) };
}

export function getCreator(id) {
  const creator = db().creators[id];
  if (!creator) throw httpError(404, `No creator "${id}".`);
  return creator;
}

/** The creator whose private link this is. */
export function creatorByToken(token) {
  const given = Buffer.from(String(token || ''));
  return (
    Object.values(db().creators).find((creator) => {
      const known = Buffer.from(creator.token);
      return known.length === given.length && timingSafeEqual(known, given);
    }) || null
  );
}

const creatorBase = (creator, req) => `${publicUrl(req)}/billing/creators/${creator.token}`;

/** Stripe-hosted onboarding. The link works once; the refresh address makes a new one. */
export async function onboardingUrl(creator, req) {
  const s = await stripe();
  const link = await s.v2.core.accountLinks.create({
    account: creator.accountId,
    use_case: {
      type: 'account_onboarding',
      account_onboarding: { refresh_url: `${creatorBase(creator, req)}/onboard`, return_url: `${creatorBase(creator, req)}/done` },
    },
  });
  return link.url;
}

/** The creator's Express dashboard, where they see transfers and payouts. A new link for every visit. */
export async function dashboardUrl(creator, req) {
  const s = await stripe();
  const link = await s.v2.core.accountLinks.create({
    account: creator.accountId,
    use_case: { type: 'account_dashboard', account_dashboard: { refresh_url: `${creatorBase(creator, req)}/dashboard` } },
  });
  return link.url;
}

/** Ask Stripe whether the creator can receive transfers yet. */
export async function refreshCreator(creator) {
  const s = await stripe();
  const account = await s.v2.core.accounts.retrieve(creator.accountId, { include: ['configuration.recipient', 'requirements'] });
  creator.transfers = transfersStatus(account);
  creator.checkedAt = new Date().toISOString();
  save();
  return creator;
}

/** Connect account events (thin events from an event destination): re-check the creator they are about. */
export async function handleConnectWebhook(rawBody, signature) {
  const secret = process.env.STRIPE_CONNECT_WEBHOOK_SECRET;
  if (!secret) throw httpError(503, 'STRIPE_CONNECT_WEBHOOK_SECRET is not set on this server.');
  const s = await stripe();
  let notification;
  try {
    notification = s.parseEventNotification(rawBody, signature, secret);
  } catch {
    throw httpError(400, 'Webhook signature check failed');
  }
  const accountId = notification.related_object?.id;
  if (String(notification.type).startsWith('v2.core.account') && accountId) {
    const creator = Object.values(db().creators).find((item) => item.accountId === accountId);
    if (creator) await refreshCreator(creator);
  }
  return { received: true, type: notification.type };
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
export const previousMonth = (date = new Date()) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);

/**
 * Pay every creator their share for one finished month. Each transfer carries an idempotency key,
 * so running it twice never pays twice. Creators who cannot receive transfers yet are skipped and
 * paid on a later run.
 */
export async function payCreators({ month = previousMonth(), dryRun = false } = {}) {
  if (!MONTH.test(month)) throw httpError(400, 'month must look like 2026-11.');
  if (month >= new Date().toISOString().slice(0, 7)) throw httpError(400, `${month} is not over yet. Pay a month once it has ended.`);
  const minimum = Number(process.env.DANCRAWL_MIN_PAYOUT_CENTS) || 100;
  const d = db();
  const s = await stripe();
  const results = [];
  for (const [creatorId, pages] of Object.entries(d.earnings[month] || {})) {
    const creator = d.creators[creatorId];
    const amount = earningsCents(pages);
    const key = `${month}:${creatorId}`;
    const row = { creator: creatorId, name: creator?.name, pages, amount };
    if (d.payouts[key]) results.push({ ...row, status: 'already paid', transfer: d.payouts[key].transfer });
    else if (!creator) results.push({ ...row, status: 'skipped: creator removed' });
    else if (amount < minimum) results.push({ ...row, status: `skipped: under the ${minimum} cent minimum` });
    else if ((await refreshCreator(creator)).transfers !== 'active') {
      results.push({ ...row, status: `skipped: transfers are ${creator.transfers} (onboarding not finished)` });
    } else if (dryRun) results.push({ ...row, status: 'would pay' });
    else {
      try {
        const transfer = await s.transfers.create(
          {
            amount,
            currency: 'usd',
            destination: creator.accountId,
            transfer_group: `dancrawl_${month}`,
            description: `Dan Crawl creator earnings, ${month}`,
            metadata: { dancrawl_creator: creatorId, month, pages: String(pages) },
          },
          { idempotencyKey: `dancrawl-payout-${key}` },
        );
        d.payouts[key] = { transfer: transfer.id, amount, at: new Date().toISOString() };
        save();
        results.push({ ...row, status: 'paid', transfer: transfer.id });
      } catch (error) {
        results.push({ ...row, status: `failed: ${error.message}` });
      }
    }
  }
  return { month, share: creatorShare(), results };
}
