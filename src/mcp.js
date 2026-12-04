import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import fs from 'node:fs';
import { scrape } from './scrape.js';
import { keepAwake } from './keepawake.js';
import { authenticate, billingEnabled } from './billing/core.js';
import { handleBillingRoute } from './billing/http.js';
import { customerPlatform, meterTools } from './billing/meter.js';
import { map } from './map.js';
import { ENGINES, search } from './search.js';
import { createPlatform } from './platform/platform.js';
import { Fields, INSTRUCTIONS, Items, registerPlatformTools } from './platform/tools.js';
import { getPaper, searchPapers } from './sources/papers.js';
import { getTrial, searchTrials } from './sources/trials.js';
import { searchArxiv } from './sources/arxiv.js';
import { formatArxiv, formatPaper, formatPapers, formatTrial, formatTrials } from './sources/format.js';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
// Read each time it is needed, so the owner's setting counts however this module was first loaded.
const allowPrivate = () => process.env.DANCRAWL_ALLOW_PRIVATE === '1';
// Agents often re-read a page within one task; serve repeats from memory for ten minutes.
const maxAge = process.env.DANCRAWL_MAX_AGE_MS !== undefined ? Number(process.env.DANCRAWL_MAX_AGE_MS) : 10 * 60 * 1000;

const text = (value) => ({ content: [{ type: 'text', text: value }] });
const failure = (error) => ({ isError: true, content: [{ type: 'text', text: error.message }] });

/** Keep one page from flooding the model's context window. */
function clip(markdown, maxChars) {
  if (markdown.length <= maxChars) return markdown;
  return `${markdown.slice(0, maxChars)}\n\n[Truncated: ${markdown.length - maxChars} more characters. Raise maxChars to read on.]`;
}

let sharedPlatform = null;

/** Runs, stored results and saved sites: one instance for the whole process. */
export function getPlatform() {
  if (!sharedPlatform) {
    // Claude decides what to fetch, and pages can try to steer it: keep crawls off localhost and private networks too.
    if (!allowPrivate()) process.env.DANCRAWL_BLOCK_PRIVATE = '1';
    sharedPlatform = createPlatform();
  }
  return sharedPlatform;
}

/**
 * The one MCP server: reading tools (scrape, map, search), crawling with stored results,
 * saved sites, actors, and the research sources.
 */
export function createMcpServer(platform = getPlatform(), { customer = null } = {}) {
  // Customers do not get the owner's saved sites, so their instructions leave that line out.
  const instructions = customer
    ? INSTRUCTIONS.replace("the user's own web reading", 'a web reading').replace(/^- Sites the user scrapes regularly.*\n/m, '') +
      '\n- Each page read, search or lookup counts as one paid page. Reading back results (get_run, get_results) is free.'
    : INSTRUCTIONS;
  const server = new McpServer({ name: 'dancrawl', version: VERSION }, { instructions });
  // A paying customer's tools: metered, limited to their own runs, never on private networks.
  const allowPrivate = () => !customer && process.env.DANCRAWL_ALLOW_PRIVATE === '1';
  if (customer) {
    meterTools(server, customer);
    platform = customerPlatform(platform, customer);
  }
  // These tools only read from the outside world; saying so lets clients ask for less confirmation.
  const register = (name, config, handler) =>
    server.registerTool(name, { ...config, annotations: { readOnlyHint: true, openWorldHint: true } }, handler);

  register(
    'scrape',
    {
      title: 'Scrape a web page',
      description:
        'Fetch one URL (web page or PDF) and return its main content as clean markdown. Renders JavaScript automatically when the page needs it. ' +
        'For structured data pass "fields" (one value each) or "items" (one row per repeating element) as CSS selectors.',
      inputSchema: {
        url: z.string().describe('Page to read. The https:// prefix is optional.'),
        fields: Fields.optional(),
        items: Items.optional(),
        onlyMainContent: z.boolean().optional().describe('Drop navigation, footers and sidebars (default true).'),
        includeLinks: z.boolean().optional().describe('Also list every link found on the page.'),
        includeImages: z.boolean().optional().describe('Keep images in the markdown (default false, to save tokens).'),
        render: z.enum(['auto', 'always', 'never']).optional().describe('When to use the browser. Default auto: only when the page needs JavaScript.'),
        waitFor: z.number().int().min(0).max(30000).optional().describe('Extra milliseconds to wait for slow pages.'),
        offset: z.number().int().min(0).optional().describe('Start the content at this character, to continue a long page.'),
        maxChars: z.number().int().min(1000).optional().describe('Cut the markdown after this many characters (default 50000).'),
      },
    },
    async ({ url, fields, items, onlyMainContent, includeLinks, includeImages = false, render, waitFor, offset = 0, maxChars = 50000 }) => {
      try {
        const page = await scrape(url, {
          onlyMainContent,
          waitFor,
          render,
          fields,
          items,
          images: includeImages,
          maxAge,
          formats: includeLinks ? ['markdown', 'links'] : ['markdown'],
          allowPrivate: allowPrivate(),
        });
        const out = [`# ${page.metadata.title || page.metadata.url}`, `Source: ${page.metadata.url}`, timeLine(page.metadata)];
        if (page.metadata.warning) out.push(`Warning: ${page.metadata.warning}`);
        if (page.fields) {
          out.push('', '## Fields', ...Object.entries(page.fields).map(([key, value]) => `- ${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`));
        }
        if (page.items) {
          out.push('', `## Items (${page.items.length})`);
          let used = 0;
          let shown = 0;
          for (const row of page.items) {
            const line = `${shown + 1}. ${JSON.stringify(row)}`;
            if (used + line.length > 12000) break;
            out.push(line);
            used += line.length;
            shown++;
          }
          if (shown < page.items.length) {
            out.push(`(${page.items.length - shown} more rows not shown. Use crawl_site with follow_links=false and the same items to store them all, then get_results.)`);
          }
        }
        const content = page.markdown;
        const end = Math.min(content.length, offset + maxChars);
        out.push('', content.slice(offset, end) || '(no text content)');
        if (end < content.length) out.push('', `[More content: ${content.length - end} characters left. Call again with offset=${end}.]`);
        if (includeLinks) out.push('', '## Links', ...page.links);
        return text(out.join('\n'));
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'map',
    {
      title: 'List the URLs of a website',
      description: 'Discover the pages of a site from its sitemaps and links, without scraping them. Use it to find the right page before scraping.',
      inputSchema: {
        url: z.string().describe('Any URL on the site.'),
        search: z.string().optional().describe('Keep only URLs containing this text, for example "pricing".'),
        limit: z.number().int().min(1).max(5000).optional().describe('Max URLs to return (default 200).'),
      },
    },
    async ({ url, search: needle, limit = 200 }) => {
      try {
        const links = await map(url, { search: needle, limit, allowPrivate: allowPrivate() });
        return text(links.length ? links.join('\n') : 'No URLs found.');
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'search',
    {
      title: 'Search the web',
      description: 'Search the web and return titles, URLs and snippets. Set scrape to also read each result as markdown.',
      inputSchema: {
        query: z.string().describe('What to search for.'),
        limit: z.number().int().min(1).max(20).optional().describe('Max results (default 5).'),
        scrape: z.boolean().optional().describe('Also fetch each result page as markdown.'),
        engine: z.enum(ENGINES).optional().describe('Search engine. Leave out to use the configured default.'),
        maxCharsPerPage: z.number().int().min(500).optional().describe('Cut each scraped page after this many characters (default 6000).'),
      },
    },
    async ({ query, limit = 5, scrape: withContent, engine, maxCharsPerPage = 6000 }) => {
      try {
        const results = await search(query, { limit, scrape: withContent, engine, images: false, maxAge, allowPrivate: allowPrivate() });
        if (!results.length) return text('No results.');
        const note = results.note ? `Note: ${results.note}\n\n` : '';
        return text(
          note +
          results
            .map((result, index) => {
              const head = `${index + 1}. ${result.title}\n${result.url}\n${result.description}`;
              return result.markdown ? `${head}\n\n${clip(result.markdown, maxCharsPerPage)}` : head;
            })
            .join(withContent ? '\n\n---\n\n' : '\n\n'),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );

  // ---- Research sources: structured results from official data services, no scraping involved ----

  register(
    'papers_search',
    {
      title: 'Search papers and preprints',
      description:
        'Search biomedical and life-science literature: PubMed, PubMed Central and preprint servers such as bioRxiv and medRxiv (through Europe PMC). Returns titles, authors, dates, DOIs, citation counts and abstracts. Use paper_read for the full text.',
      inputSchema: {
        query: z.string().describe('Plain words, or field syntax such as AUTH:"Wyss-Coray T", TITLE:rapamycin, ABSTRACT:"brain age".'),
        limit: z.number().int().min(1).max(50).optional().describe('Max results (default 10).'),
        fromYear: z.number().int().optional().describe('Earliest publication year.'),
        toYear: z.number().int().optional().describe('Latest publication year.'),
        openAccess: z.boolean().optional().describe('Only papers whose full text anyone may read.'),
        preprints: z.enum(['only', 'exclude']).optional().describe('Only preprints, or no preprints. Leave out for both.'),
        sort: z.enum(['relevance', 'date', 'cited']).optional().describe('Default relevance. "date" is newest first, "cited" is most cited first.'),
        abstractChars: z.number().int().min(0).max(5000).optional().describe('Cut each abstract after this many characters (default 700, 0 for none).'),
      },
    },
    async ({ query, limit, fromYear, toYear, openAccess, preprints, sort, abstractChars }) => {
      try {
        const found = await searchPapers(query, { limit, from: fromYear, to: toYear, openAccess, preprints, sort, maxAge });
        return text(formatPapers(found, { abstractChars }));
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'paper_read',
    {
      title: 'Read a paper',
      description:
        'Get one paper by DOI, PMID, PMCID or link: details, abstract, where to read it, and the complete text as structured markdown when the paper is open access.',
      inputSchema: {
        paper: z.string().describe('DOI, PMID, PMCID, Europe PMC preprint id (PPR...), or a link containing one.'),
        fullText: z.boolean().optional().describe('Fetch the full text when available (default true).'),
        references: z.boolean().optional().describe('Include the reference list (default false).'),
        maxChars: z.number().int().min(1000).optional().describe('Cut the full text after this many characters (default 50000).'),
      },
    },
    async ({ paper, fullText, references, maxChars }) => {
      try {
        return text(formatPaper(await getPaper(paper, { fullText, references, maxAge }), { maxChars }));
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'trials_search',
    {
      title: 'Search clinical trials',
      description:
        'Search ClinicalTrials.gov. Returns each trial with its NCT number, status, phase, conditions, interventions, sponsor, size and dates. Give at least one of query, condition, intervention.',
      inputSchema: {
        query: z.string().optional().describe('Free text: sponsor, outcome, anything.'),
        condition: z.string().optional().describe('Disease or condition, e.g. "Alzheimer Disease".'),
        intervention: z.string().optional().describe('Drug, device or procedure, e.g. "rapamycin".'),
        status: z.array(z.string()).optional().describe('Any of RECRUITING, NOT_YET_RECRUITING, ENROLLING_BY_INVITATION, ACTIVE_NOT_RECRUITING, COMPLETED, SUSPENDED, TERMINATED, WITHDRAWN, UNKNOWN.'),
        phase: z.array(z.number().int().min(0).max(4)).optional().describe('Phases to include: 1, 2, 3, 4, or 0 for early phase 1.'),
        sort: z.enum(['relevance', 'updated', 'started']).optional().describe('Default relevance.'),
        limit: z.number().int().min(1).max(50).optional().describe('Max results (default 10).'),
        pageToken: z.string().optional().describe('Token from a previous answer, for the next page.'),
      },
    },
    async (input) => {
      try {
        return text(formatTrials(await searchTrials({ ...input, maxAge })));
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'trial_read',
    {
      title: 'Read a clinical trial',
      description: 'Full record of one trial from ClinicalTrials.gov: design, arms, interventions, outcomes, who can join, and sites.',
      inputSchema: { trial: z.string().describe('NCT number such as NCT04629495, or a link containing one.') },
    },
    async ({ trial }) => {
      try {
        return text(formatTrial(await getTrial(trial, { maxAge })));
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'arxiv_search',
    {
      title: 'Search arXiv',
      description:
        'Search arXiv preprints (AI, computer science, physics, maths, quantitative biology). Returns titles, authors, dates, categories, abstracts and PDF links. To read a paper, call scrape on its PDF link.',
      inputSchema: {
        query: z.string().describe('Plain words (all must appear), quoted phrases, or arXiv syntax such as ti:"sleep staging" or au:hinton.'),
        category: z.string().optional().describe('arXiv category, e.g. cs.LG, cs.AI, q-bio.NC, eess.SP.'),
        sort: z.enum(['relevance', 'date']).optional().describe('Default relevance. "date" is newest first.'),
        limit: z.number().int().min(1).max(50).optional().describe('Max results (default 10).'),
        abstractChars: z.number().int().min(0).max(5000).optional().describe('Cut each abstract after this many characters (default 700, 0 for none).'),
      },
    },
    async ({ query, category, sort, limit, abstractChars }) => {
      try {
        return text(formatArxiv(await searchArxiv(query, { category, sort, limit, maxAge }), { abstractChars }));
      } catch (error) {
        return failure(error);
      }
    },
  );

  // Crawling with stored results, saved sites and actors.
  registerPlatformTools(server, platform);

  return server;
}

/** One short line on where the time went: the site, the browser, or this server's own work. */
export function timeLine({ timing = {}, cached } = {}) {
  const seconds = (ms) => `${(ms / 1000).toFixed(ms < 9950 ? 2 : 1)} s`;
  const total = seconds(timing.totalMs ?? 0);
  if (cached) return `Time: ${total} (saved copy)`;
  const parts = [];
  if (timing.fetchMs !== undefined) parts.push(`download ${seconds(timing.fetchMs)}`);
  if (timing.renderMs !== undefined) parts.push(`browser ${seconds(timing.renderMs)}`);
  if (timing.extractMs !== undefined) parts.push(`convert ${seconds(timing.extractMs)}`);
  return parts.length ? `Time: ${total} (${parts.join(', ')})` : `Time: ${total}`;
}

export async function startMcp() {
  const platform = getPlatform();
  const server = createMcpServer(platform);
  await server.connect(new StdioServerTransport());
  // When Claude closes the connection, stop any crawl that is still running and leave.
  const stop = async () => {
    await platform.runs.shutdown().catch(() => {});
    process.exit(0);
  };
  process.stdin.on('close', stop);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  return server;
}

/**
 * Load and exercise the page-reading code once, so the first real request does not pay for it.
 * On a small shared CPU that first load takes seconds.
 */
export async function warmUp() {
  try {
    const [{ extract }, { extractPage, parseHtml }] = await Promise.all([import('./extract.js'), import('./engine/extract.js')]);
    const html = '<html><head><title>warm</title></head><body><main><h1>Warm</h1><p>up</p><table><tr><td>a</td><td>b</td></tr><tr><td>1</td><td>2</td></tr></table></main></body></html>';
    extract(html, 'https://warm.invalid/');
    extractPage(parseHtml(html), { url: 'https://warm.invalid/', fields: { title: 'h1' } });
  } catch {
    // warming up is only a head start
  }
}

/**
 * Answer one MCP request over HTTP. Each request stands alone (no sessions), so any
 * number of server processes behind a load balancer would work.
 */
export async function handleMcpRequest(request, response, body, platform = getPlatform(), { customer = null } = {}) {
  const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
  const mcp = createMcpServer(platform, { customer });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  response.on('close', () => {
    transport.close().catch(() => {});
    mcp.close().catch(() => {});
  });
  await mcp.connect(transport);
  await transport.handleRequest(request, response, body);
}

/** The owner's token sent as `Authorization: Bearer`, for the billing admin endpoints. */
const ownerHeader = (request, secret) => {
  const given = /^Bearer\s+(.+)$/i.exec(request.headers.authorization || '')?.[1];
  return Boolean(given) && sameSecret(given, secret);
};

const sameSecret = (given, expected) => {
  const a = Buffer.from(String(given));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * The same MCP server over HTTP ("Streamable HTTP"), for Claude's custom connectors
 * and other remote clients. A scraper open to the internet would be an open relay,
 * so every request must carry the secret: either in the address,
 * `/mcp/<secret>`, or as `Authorization: Bearer <secret>` on `/mcp`.
 *
 * It serves plain HTTP on localhost. Put a tunnel or an HTTPS reverse proxy in front of it.
 *
 * @param {object} [options]
 * @param {number} [options.port]  Default MCP_PORT, then PORT, then 3003.
 * @param {string} [options.host]  Default 127.0.0.1.
 * @param {string} [options.token] The secret. Default: DANCRAWL_MCP_TOKEN, or a new random one.
 * @returns {Promise<{server: http.Server, token: string, generated: boolean}>}
 */
export async function startMcpHttp({
  port = Number(process.env.MCP_PORT) || Number(process.env.PORT) || 3003, // hosts such as Render and Cloud Run set PORT
  host = process.env.HOST || '127.0.0.1',
  token = process.env.DANCRAWL_MCP_TOKEN || process.env.DANCRAWL_TOKEN,
} = {}) {
  const platform = getPlatform();
  const generated = !token;
  const secret = token || randomBytes(24).toString('base64url');
  if (secret.length < 16) throw new Error('DANCRAWL_MCP_TOKEN must be at least 16 characters long');
  // The secret travels inside a web address, so it must survive there unchanged.
  if (!/^[A-Za-z0-9._~-]+$/.test(secret)) {
    throw new Error('DANCRAWL_MCP_TOKEN may only contain letters, digits and - . _ ~');
  }

  const reply = (response, status, body, headers = {}) => {
    response.writeHead(status, { 'content-type': 'application/json', ...headers });
    response.end(JSON.stringify(body));
  };

  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const { pathname } = url;
      if (await handleBillingRoute(request, response, url, { isOwner: (req) => ownerHeader(req, secret) })) return;
      if (pathname === '/health') {
        return reply(response, 200, { status: 'ok', service: 'dancrawl-mcp', uptimeSeconds: Math.round(process.uptime()) });
      }

      const inPath = /^\/mcp\/([^/]+)\/?$/.exec(pathname)?.[1];
      const inHeader = /^Bearer\s+(.+)$/i.exec(request.headers.authorization || '')?.[1];
      const allowed = inPath ? sameSecret(inPath, secret) : pathname === '/mcp' && inHeader && sameSecret(inHeader, secret);
      // Not the owner: perhaps a paying customer's API key (when billing is on).
      let customer = null;
      if (!allowed && (inPath || inHeader) && (pathname === '/mcp' || inPath) && billingEnabled()) {
        try {
          customer = await authenticate(inPath || inHeader);
        } catch (error) {
          return reply(response, error.statusCode || 500, { error: error.message });
        }
      }
      if (!allowed && !customer) return reply(response, 401, { error: 'Missing or wrong secret' });
      // Each request stands alone (no sessions), so there is no stream to open with GET.
      if (request.method !== 'POST') return reply(response, 405, { error: 'Use POST' }, { allow: 'POST' });

      let size = 0;
      const chunks = [];
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 1024 * 1024) return reply(response, 413, { error: 'Request body is too large' });
        chunks.push(chunk);
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return reply(response, 400, { error: 'Request body must be JSON' });
      }

      await handleMcpRequest(request, response, body, platform, { customer });
    } catch (error) {
      if (!response.headersSent) reply(response, 500, { error: error.message });
      else response.end();
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  warmUp();
  const awake = keepAwake();
  if (awake) server.once('close', awake.stop);
  return { server, token: secret, generated, platform, awake };
}
