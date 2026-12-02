import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { scrape } from './scrape.js';
import { map } from './map.js';
import { crawl } from './crawl.js';
import { ENGINES, search } from './search.js';
import { getPaper, searchPapers } from './sources/papers.js';
import { getTrial, searchTrials } from './sources/trials.js';
import { searchArxiv } from './sources/arxiv.js';
import { formatArxiv, formatPaper, formatPapers, formatTrial, formatTrials } from './sources/format.js';

const allowPrivate = process.env.DANCRAWL_ALLOW_PRIVATE === '1';
// Agents often re-read a page within one task; serve repeats from memory for ten minutes.
const maxAge = process.env.DANCRAWL_MAX_AGE_MS !== undefined ? Number(process.env.DANCRAWL_MAX_AGE_MS) : 10 * 60 * 1000;

const text = (value) => ({ content: [{ type: 'text', text: value }] });
const failure = (error) => ({ isError: true, content: [{ type: 'text', text: error.message }] });

/** Keep one page from flooding the model's context window. */
function clip(markdown, maxChars) {
  if (markdown.length <= maxChars) return markdown;
  return `${markdown.slice(0, maxChars)}\n\n[Truncated: ${markdown.length - maxChars} more characters. Raise maxChars to read on.]`;
}

const pageBlock = (page, maxChars) =>
  `# ${page.metadata.title || page.metadata.url}\nSource: ${page.metadata.url}\n\n${clip(page.markdown, maxChars)}`;

/** Model Context Protocol server: gives Claude and other AI agents scrape, map, crawl and search tools. */
export function createMcpServer() {
  const server = new McpServer({ name: 'dancrawl', version: '0.3.0' });
  // Every tool only reads from the outside world; saying so lets clients ask for less confirmation.
  const register = (name, config, handler) =>
    server.registerTool(name, { ...config, annotations: { readOnlyHint: true, openWorldHint: true } }, handler);

  register(
    'scrape',
    {
      title: 'Scrape a web page',
      description:
        'Fetch one URL (web page or PDF) and return its main content as clean markdown. Renders JavaScript automatically when the page needs it.',
      inputSchema: {
        url: z.string().describe('Page to read. The https:// prefix is optional.'),
        onlyMainContent: z.boolean().optional().describe('Drop navigation, footers and sidebars (default true).'),
        includeLinks: z.boolean().optional().describe('Also list every link found on the page.'),
        includeImages: z.boolean().optional().describe('Keep images in the markdown (default false, to save tokens).'),
        waitFor: z.number().int().min(0).max(30000).optional().describe('Extra milliseconds to wait for slow pages.'),
        maxChars: z.number().int().min(1000).optional().describe('Cut the markdown after this many characters (default 50000).'),
      },
    },
    async ({ url, onlyMainContent, includeLinks, includeImages = false, waitFor, maxChars = 50000 }) => {
      try {
        const page = await scrape(url, {
          onlyMainContent,
          waitFor,
          images: includeImages,
          maxAge,
          formats: includeLinks ? ['markdown', 'links'] : ['markdown'],
          allowPrivate,
        });
        const links = includeLinks ? `\n\n## Links\n${page.links.join('\n')}` : '';
        return text(pageBlock(page, maxChars) + links);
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
        const links = await map(url, { search: needle, limit, allowPrivate });
        return text(links.length ? links.join('\n') : 'No URLs found.');
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'crawl',
    {
      title: 'Crawl a website',
      description: 'Start at a URL, follow links on the same site and return each page as markdown. Obeys robots.txt.',
      inputSchema: {
        url: z.string().describe('Where to start.'),
        limit: z.number().int().min(1).max(100).optional().describe('Max pages (default 10).'),
        maxDepth: z.number().int().min(0).max(10).optional().describe('Link hops from the start page (default 2).'),
        includePaths: z.array(z.string()).optional().describe('Regex list; only crawl matching paths, e.g. ["^/docs/"].'),
        excludePaths: z.array(z.string()).optional().describe('Regex list; skip matching paths.'),
        maxCharsPerPage: z.number().int().min(500).optional().describe('Cut each page after this many characters (default 8000).'),
      },
    },
    async ({ url, limit = 10, maxDepth = 2, includePaths, excludePaths, maxCharsPerPage = 8000 }) => {
      try {
        const result = await crawl(url, { limit, maxDepth, includePaths, excludePaths, images: false, maxAge, allowPrivate });
        const pages = result.pages.map((page) => pageBlock(page, maxCharsPerPage)).join('\n\n---\n\n');
        const problems = result.errors.length
          ? `\n\n---\n\nFailed pages:\n${result.errors.map((item) => `${item.url}: ${item.error}`).join('\n')}`
          : '';
        return text(`${result.pages.length} pages crawled.\n\n${pages}${problems}`);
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
        const results = await search(query, { limit, scrape: withContent, engine, images: false, maxAge, allowPrivate });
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

  return server;
}

export async function startMcp() {
  const server = createMcpServer();
  await server.connect(new StdioServerTransport());
  return server;
}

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
  token = process.env.DANCRAWL_MCP_TOKEN,
} = {}) {
  const { StreamableHTTPServerTransport } = await import('@modelcontextprotocol/sdk/server/streamableHttp.js');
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
      const { pathname } = new URL(request.url, 'http://localhost');
      if (pathname === '/health') return reply(response, 200, { status: 'ok', service: 'dancrawl-mcp' });

      const inPath = /^\/mcp\/([^/]+)\/?$/.exec(pathname)?.[1];
      const inHeader = /^Bearer\s+(.+)$/i.exec(request.headers.authorization || '')?.[1];
      const allowed = inPath ? sameSecret(inPath, secret) : pathname === '/mcp' && inHeader && sameSecret(inHeader, secret);
      if (!allowed) return reply(response, 401, { error: 'Missing or wrong secret' });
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

      const mcp = createMcpServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      response.on('close', () => {
        transport.close().catch(() => {});
        mcp.close().catch(() => {});
      });
      await mcp.connect(transport);
      await transport.handleRequest(request, response, body);
    } catch (error) {
      if (!response.headersSent) reply(response, 500, { error: error.message });
      else response.end();
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return { server, token: secret, generated };
}
