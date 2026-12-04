// `dancrawl billing ...`: run the business from a shell. On a host without one, use /billing/admin.

import { parseArgs } from 'node:util';
import { WEBHOOK_EVENTS, billingEnabled, db, ensureCatalog, flushUsage, issueKey, loadCustomer, publicUrl, setSuspended } from './core.js';
import { addCreator, getCreator, payCreators, refreshCreator } from './connect.js';

export const BILLING_HELP = `
Billing (Stripe; needs STRIPE_API_KEY)
  dancrawl billing setup                 Create the plan and page pack in Stripe; print the webhook setup
  dancrawl billing status                Customers, creators and creator earnings
  dancrawl billing creator add --name "Ana" [--email a@b.co] [--country us]
                                         Add an actor creator and print their onboarding link
  dancrawl billing creator check <crt_...>   Can this creator receive transfers yet?
  dancrawl billing payout [--month 2026-11] [--dry-run]
                                         Pay creators their share for a finished month
  dancrawl billing unsuspend <cus_...>   Lift the pause a dispute or fraud warning put on a key
  dancrawl billing new-key <cus_...>     A new API key for a customer who lost theirs (the old one stops working)
`;

const print = (value) => console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2));

export async function runBillingCommand(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      name: { type: 'string' },
      email: { type: 'string' },
      country: { type: 'string' },
      month: { type: 'string' },
      'dry-run': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [action, sub, target] = positionals;
  if (values.help || !action) return print(BILLING_HELP);
  if (!billingEnabled()) throw new Error('Set STRIPE_API_KEY first (a restricted test key, rk_test_..., is best while you build).');

  if (action === 'setup') {
    const items = await ensureCatalog({ refresh: true });
    const base = publicUrl();
    print('Stripe is ready to sell:');
    for (const item of Object.values(items)) {
      print(`  ${item.name}: ${(item.amount / 100).toFixed(2)} USD${item.interval ? ` per ${item.interval}` : ''}, ${item.pages} pages (price ${item.priceId})`);
    }
    print(`
Next, in the Stripe Dashboard, add a webhook endpoint (an event destination for your account):
  URL:    ${base}/billing/webhook
  Events: ${WEBHOOK_EVENTS.join(', ')}
Put its signing secret in STRIPE_WEBHOOK_SECRET.

For creators (Connect), add an event destination for connected accounts with thin events (v2 account events):
  URL:    ${base}/billing/webhook/connect
Put its signing secret in STRIPE_CONNECT_WEBHOOK_SECRET.

Turn on the Customer Portal once in the Dashboard's billing settings, then share:
  ${base}/billing`);
    return undefined;
  }
  if (action === 'status') {
    const d = db();
    return print({
      customers: Object.values(d.customers).map(({ keyHash, ...c }) => c),
      creators: Object.values(d.creators).map(({ token, ...c }) => c),
      earnings: d.earnings,
      payouts: d.payouts,
    });
  }
  if (action === 'creator' && sub === 'add') {
    const { creator, onboardingUrl } = await addCreator({ name: values.name, email: values.email, country: values.country });
    print(`Added ${creator.name} as ${creator.id} (Stripe account ${creator.accountId}).
Send them this onboarding link (it works once; their own link ${publicUrl()}/billing/creators/<token>/onboard makes new ones):
  ${onboardingUrl}
Their actors earn once the actor's actor.json has "creator": "${creator.id}".`);
    return undefined;
  }
  if (action === 'creator' && sub === 'check' && target) {
    const { token, ...creator } = await refreshCreator(getCreator(target));
    return print(creator);
  }
  if (action === 'payout') {
    const result = await payCreators({ month: values.month, dryRun: values['dry-run'] });
    return print(result);
  }
  if (action === 'new-key' && sub) {
    const key = await issueKey(await loadCustomer(sub));
    return print(`New key for ${sub} (the old one no longer works). Send it to them privately:\n  ${key}`);
  }
  if (action === 'unsuspend' && sub) {
    const record = await setSuspended(sub, false);
    await flushUsage();
    return print(`${record.id} can use its key again.`);
  }
  throw new Error(`Unknown billing command. ${BILLING_HELP}`);
}
