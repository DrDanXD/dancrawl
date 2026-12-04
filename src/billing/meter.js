// What paying customers may use, and what it costs. One page = one page read (or one search,
// one research lookup). The owner's own token is never metered.

import { getActor } from '../platform/actors.js';
import { charge, db, httpError, release, requirePages, reserve, save } from './core.js';

// Saved sites, schedules and the run history belong to the owner of the server.
const OWNER_ONLY = new Set(['list_runs', 'list_sites', 'save_site', 'run_site', 'delete_site']);
// Reading back a customer's own runs costs nothing; the pages were counted when they were crawled.
const FREE = new Set(['get_run', 'get_results', 'stop_run', 'list_actors']);
// These start a run; its pages are counted when it finishes.
const STARTS_RUN = new Set(['crawl_site', 'run_actor']);

const cost = (name, args = {}) => (name === 'search' && args.scrape ? 1 + (args.limit ?? 5) : 1);
const refusal = (error) => ({ isError: true, content: [{ type: 'text', text: error.message }] });

/**
 * Meter every tool registered on this MCP server after this call: check the customer has the
 * pages before the work, count them after it succeeds, and leave out the owner-only tools.
 */
export function meterTools(server, customer) {
  const register = server.registerTool.bind(server);
  server.registerTool = (name, config, handler) => {
    if (OWNER_ONLY.has(name)) return undefined;
    return register(name, config, async (args, extra) => {
      if (FREE.has(name)) return handler(args, extra);
      const need = STARTS_RUN.has(name) ? 1 : cost(name, args);
      try {
        requirePages(customer, need);
      } catch (error) {
        return refusal(error);
      }
      const result = await handler(args, extra);
      if (!STARTS_RUN.has(name) && !result?.isError) charge(customer, need);
      return result;
    });
  };
}

const watched = new WeakSet();

/** When a customer's run ends, count the pages it crawled and free what was held for it. */
export function watchRuns(runs) {
  if (watched.has(runs)) return;
  watched.add(runs);
  runs.on('finished', (run) => {
    const d = db();
    const entry = d.runs[run.id];
    if (!entry || entry.charged !== undefined) return;
    const record = d.customers[entry.customer];
    if (!record) return;
    release(record, entry.held);
    const pages = Number(run.stats?.pagesDone ?? run.itemCount ?? 0) || 0;
    entry.charged = charge(record, pages, { actorId: entry.actorId });
    save();
  });
}

/**
 * The run controls a customer's tools get: runs are capped to the pages left, private networks
 * stay blocked, and a customer can only see and stop their own runs.
 */
export function customerPlatform(platform, customer) {
  const { runs } = platform;
  watchRuns(runs);
  const own = (id) => {
    if (db().runs[id]?.customer !== customer.id) throw new Error(`Run "${id}" not found.`);
    return id;
  };
  return {
    runs: {
      start(options) {
        const actor = getActor(options.actorId);
        const capped = actor.input?.properties?.maxPages !== undefined;
        const wanted = capped ? Number(options.input?.maxPages) || Number(actor.input.properties.maxPages.default) || 200 : 1;
        const held = reserve(customer, wanted);
        if (held < 1) throw httpError(402, 'Out of pages. Get more on the billing page of this server.');
        const input = { ...options.input, blockPrivate: true, ...(capped ? { maxPages: held } : {}) };
        let run;
        try {
          run = runs.start({ ...options, input, trigger: 'customer' });
        } catch (error) {
          release(customer, held);
          throw error;
        }
        db().runs[run.id] = { customer: customer.id, held, actorId: options.actorId, at: Date.now() };
        save();
        return run;
      },
      get: (id) => runs.get(own(id)),
      waitFor: (id, ms) => runs.waitFor(own(id), ms),
      abort: (id) => runs.abort(own(id)),
      logFile: (id) => runs.logFile(own(id)),
      list: () => ({ total: 0, items: [] }),
    },
    startTaskRun() {
      throw new Error('Saved sites are only available to the owner of this server.');
    },
  };
}

/** The page-reading HTTP API (/v1) for a customer key. Private networks are always off limits here. */
export async function customerV1(pathname, body, customer) {
  const [{ scrape, scrapeMany }, { map }, { search }] = await Promise.all([import('../scrape.js'), import('../map.js'), import('../search.js')]);
  const routes = {
    '/v1/scrape': { pages: () => 1, run: ({ url, ...options }) => scrape(url, { ...options, allowPrivate: false }).then((data) => ({ success: true, data })) },
    '/v1/batch/scrape': {
      pages: (b) => (Array.isArray(b.urls) ? b.urls.length : 1),
      run: ({ urls, ...options }) => scrapeMany(urls, { ...options, allowPrivate: false }).then((data) => ({ success: true, data })),
    },
    '/v1/map': { pages: () => 1, run: ({ url, ...options }) => map(url, { ...options, allowPrivate: false }).then((links) => ({ success: true, links })) },
    '/v1/search': {
      pages: (b) => 1 + (b.scrape ? (b.limit ?? 5) : 0),
      run: ({ query, ...options }) => search(query, { ...options, allowPrivate: false }).then((data) => ({ success: true, data })),
    },
  };
  const route = routes[pathname];
  if (!route) throw httpError(403, 'This key can use /v1/scrape, /v1/batch/scrape, /v1/map and /v1/search.');
  const pages = Math.max(1, route.pages(body));
  requirePages(customer, pages);
  const result = await route.run(body);
  charge(customer, pages);
  return result;
}
