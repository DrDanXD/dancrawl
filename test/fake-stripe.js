// A small stand-in for the Stripe API, so the billing code can be tested without a Stripe account
// or network. It answers only the calls Dan Crawl makes, in the shapes the Stripe docs describe,
// and keeps every request so tests can check what was sent.

import http from 'node:http';
import { randomBytes } from 'node:crypto';

const rid = (prefix) => `${prefix}_test_${randomBytes(8).toString('hex')}`;
const now = () => Math.floor(Date.now() / 1000);

/** Stripe's form encoding (a[b][0]=c) back into nested objects. */
function decodeForm(text) {
  const out = {};
  for (const [key, value] of new URLSearchParams(text)) {
    const parts = key.match(/[^[\]]+/g) || [key];
    let node = out;
    parts.forEach((part, i) => {
      const last = i === parts.length - 1;
      const nextIsIndex = !last && /^\d+$/.test(parts[i + 1]);
      if (last) node[part] = value;
      else node = node[part] ??= nextIsIndex ? [] : {};
    });
  }
  return out;
}

const list = (data) => ({ object: 'list', data, has_more: false, url: '/v1/list' });

export async function startFakeStripe() {
  const products = new Map();
  const prices = new Map();
  const sessions = new Map();
  const customers = new Map();
  const subscriptions = new Map();
  const charges = new Map();
  const transfers = new Map();
  const accounts = new Map();
  const idempotent = new Map();
  const requests = [];

  const notFound = (what) => [404, { error: { type: 'invalid_request_error', code: 'resource_missing', message: `No such ${what}` } }];

  function customerFor(id) {
    return customers.get(id);
  }

  function createCustomer(fields = {}) {
    const customer = { id: rid('cus').replace('_test', ''), object: 'customer', email: fields.email ?? null, metadata: { ...(fields.metadata || {}) }, created: now() };
    customers.set(customer.id, customer);
    return customer;
  }

  function createSubscription(customerId, priceId, { status = 'active', start = now() } = {}) {
    const price = prices.get(priceId);
    const sub = {
      id: rid('sub'),
      object: 'subscription',
      customer: customerId,
      status,
      created: start,
      items: { object: 'list', data: [{ id: rid('si'), price, quantity: 1, current_period_start: start, current_period_end: start + 30 * 86_400 }] },
    };
    subscriptions.set(sub.id, sub);
    return sub;
  }

  function sessionView(session, expand = []) {
    const view = { ...session };
    view.line_items = expand.includes('line_items') || expand.some((e) => e.startsWith('line_items'))
      ? list(session._lines.map((line) => ({ id: rid('li'), object: 'item', price: expand.includes('line_items.data.price') ? prices.get(line.price) : line.price, quantity: line.quantity })))
      : undefined;
    delete view._lines;
    delete view._params;
    return view;
  }

  function route(method, pathname, query, body, headers) {
    let m;
    // ----- v1 -----
    if (method === 'GET' && pathname === '/v1/prices') {
      const keys = Object.values(query.lookup_keys || {});
      const found = [...prices.values()].filter((p) => keys.includes(p.lookup_key) && (query.active !== 'true' || p.active));
      return [200, list(found)];
    }
    if (method === 'POST' && pathname === '/v1/products') {
      const product = { id: rid('prod'), object: 'product', name: body.name, description: body.description, tax_code: body.tax_code ?? null, metadata: body.metadata || {} };
      products.set(product.id, product);
      return [200, product];
    }
    if (method === 'POST' && (m = /^\/v1\/products\/([^/]+)$/.exec(pathname))) {
      const product = products.get(m[1]);
      if (!product) return notFound('product');
      Object.assign(product, body);
      return [200, product];
    }
    if (method === 'POST' && pathname === '/v1/prices') {
      if (body.lookup_key) {
        const holder = [...prices.values()].find((p) => p.lookup_key === body.lookup_key);
        if (holder && body.transfer_lookup_key !== 'true') return [400, { error: { type: 'invalid_request_error', message: 'lookup_key already used' } }];
        if (holder) holder.lookup_key = null;
      }
      const price = {
        id: rid('price'),
        object: 'price',
        active: true,
        product: body.product,
        currency: body.currency,
        unit_amount: Number(body.unit_amount),
        lookup_key: body.lookup_key ?? null,
        recurring: body.recurring ? { interval: body.recurring.interval } : null,
        metadata: body.metadata || {},
      };
      prices.set(price.id, price);
      return [200, price];
    }
    if (method === 'POST' && pathname === '/v1/checkout/sessions') {
      const session = {
        id: rid('cs'),
        object: 'checkout.session',
        mode: body.mode,
        status: 'open',
        payment_status: 'unpaid',
        customer: body.customer ?? null,
        customer_details: null,
        subscription: null,
        payment_intent: null,
        success_url: body.success_url,
        cancel_url: body.cancel_url,
        url: null,
        _lines: (body.line_items || []).map((line) => ({ price: line.price, quantity: Number(line.quantity) || 1 })),
        _params: body,
      };
      session.url = `https://checkout.stripe.com/c/pay/${session.id}`;
      sessions.set(session.id, session);
      return [200, sessionView(session)];
    }
    if (method === 'GET' && (m = /^\/v1\/checkout\/sessions\/([^/]+)$/.exec(pathname))) {
      const session = sessions.get(m[1]);
      if (!session) return notFound('checkout.session');
      return [200, sessionView(session, Object.values(query.expand || {}))];
    }
    if (method === 'GET' && (m = /^\/v1\/customers\/([^/]+)$/.exec(pathname))) {
      const customer = customers.get(m[1]);
      return customer ? [200, customer] : notFound('customer');
    }
    if (method === 'POST' && (m = /^\/v1\/customers\/([^/]+)$/.exec(pathname))) {
      const customer = customers.get(m[1]);
      if (!customer) return notFound('customer');
      for (const [key, value] of Object.entries(body.metadata || {})) {
        if (value === '') delete customer.metadata[key];
        else customer.metadata[key] = value;
      }
      return [200, customer];
    }
    if (method === 'GET' && pathname === '/v1/subscriptions') {
      const found = [...subscriptions.values()].filter((s) => s.customer === query.customer).sort((a, b) => b.created - a.created);
      return [200, list(found.slice(0, Number(query.limit) || 10))];
    }
    if (method === 'GET' && (m = /^\/v1\/subscriptions\/([^/]+)$/.exec(pathname))) {
      const sub = subscriptions.get(m[1]);
      return sub ? [200, sub] : notFound('subscription');
    }
    if (method === 'POST' && pathname === '/v1/billing_portal/sessions') {
      if (!customers.has(body.customer)) return notFound('customer');
      return [200, { id: rid('bps'), object: 'billing_portal.session', customer: body.customer, return_url: body.return_url, url: `https://billing.stripe.com/p/session/${rid('x')}` }];
    }
    if (method === 'GET' && (m = /^\/v1\/charges\/([^/]+)$/.exec(pathname))) {
      const charge = charges.get(m[1]);
      return charge ? [200, charge] : notFound('charge');
    }
    if (method === 'POST' && pathname === '/v1/transfers') {
      const key = headers['idempotency-key'];
      if (key && idempotent.has(key)) return [200, idempotent.get(key)];
      const account = accounts.get(body.destination);
      if (!account) return notFound('account');
      const transfer = { id: rid('tr'), object: 'transfer', amount: Number(body.amount), currency: body.currency, destination: body.destination, transfer_group: body.transfer_group, metadata: body.metadata || {} };
      transfers.set(transfer.id, transfer);
      if (key) idempotent.set(key, transfer);
      return [200, transfer];
    }
    // ----- v2 (JSON) -----
    if (method === 'POST' && pathname === '/v2/core/accounts') {
      const account = {
        id: rid('acct').replace('_test', ''),
        object: 'v2.core.account',
        display_name: body.display_name,
        contact_email: body.contact_email ?? null,
        dashboard: body.dashboard,
        identity: body.identity,
        defaults: body.defaults,
        configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true, status: 'restricted' } } } } },
        requirements: { entries: [{ description: 'individual details' }] },
        _created: body,
      };
      accounts.set(account.id, account);
      const { _created, ...shown } = account;
      return [200, shown];
    }
    if (method === 'GET' && (m = /^\/v2\/core\/accounts\/([^/]+)$/.exec(pathname))) {
      const account = accounts.get(m[1]);
      if (!account) return [404, { error: { type: 'not_found', code: 'not_found', message: 'No such account' } }];
      const { _created, ...shown } = account;
      return [200, shown];
    }
    if (method === 'POST' && pathname === '/v2/core/account_links') {
      if (!accounts.has(body.account)) return [404, { error: { type: 'not_found', message: 'No such account' } }];
      return [200, { object: 'v2.core.account_link', account: body.account, use_case: body.use_case, url: `https://connect.stripe.com/${body.use_case.type}/${rid('x')}` }];
    }
    return [404, { error: { type: 'invalid_request_error', message: `Fake Stripe has no ${method} ${pathname}` } }];
  }

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url, 'http://fake');
    const isV2 = url.pathname.startsWith('/v2/');
    let body = {};
    if (raw) body = isV2 ? JSON.parse(raw) : decodeForm(raw);
    const query = decodeForm(url.search.slice(1));
    requests.push({ method: req.method, path: url.pathname, query, body, headers: req.headers });
    let status;
    let payload;
    if (!String(req.headers.authorization || '').startsWith('Bearer sk_test_')) {
      [status, payload] = [401, { error: { type: 'invalid_request_error', message: 'Invalid API Key provided' } }];
    } else {
      [status, payload] = route(req.method, url.pathname, query, body, req.headers);
    }
    res.writeHead(status, { 'content-type': 'application/json', 'request-id': rid('req') });
    res.end(JSON.stringify(payload));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    base: `http://127.0.0.1:${server.address().port}`,
    requests,
    products,
    prices,
    sessions,
    customers,
    subscriptions,
    charges,
    transfers,
    accounts,
    createCustomer,
    createSubscription,
    customerFor,
    /** What the Checkout page does when the buyer pays (or starts a bank payment that has not cleared). */
    completeCheckout(sessionId, { paid = true, email = 'buyer@example.com', quantity } = {}) {
      const session = sessions.get(sessionId);
      if (quantity) session._lines[0].quantity = quantity;
      let customerId = session.customer;
      if (!customerId) customerId = createCustomer({ email }).id;
      session.customer = customerId;
      session.customer_details = { email };
      session.status = 'complete';
      session.payment_status = paid ? 'paid' : 'unpaid';
      if (session.mode === 'subscription') {
        session.subscription = createSubscription(customerId, session._lines[0].price).id;
      } else {
        const amount = session._lines.reduce((sum, line) => sum + prices.get(line.price).unit_amount * line.quantity, 0);
        session.payment_intent = rid('pi');
        const charge = { id: rid('ch'), object: 'charge', amount, amount_refunded: 0, customer: customerId, payment_intent: session.payment_intent };
        charges.set(charge.id, charge);
        session._charge = charge.id;
      }
      return session;
    },
    /** The bank payment cleared later. */
    clearPayment(sessionId) {
      sessions.get(sessionId).payment_status = 'paid';
    },
    /** The creator finished Stripe's onboarding. */
    finishOnboarding(accountId) {
      accounts.get(accountId).configuration.recipient.capabilities.stripe_balance.stripe_transfers.status = 'active';
      accounts.get(accountId).requirements = { entries: [] };
    },
    sessionParams: (id) => sessions.get(id)._params,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
