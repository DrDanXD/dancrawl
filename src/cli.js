#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import os from 'node:os';

// Crawling into datasets, the dashboard server, actors, saved sites and exports live in the platform.
const PLATFORM = ['serve', 'crawl', 'run', 'run-all', 'sites', 'actors', 'export', 'setup-browser'];
const isPlatformCommand = PLATFORM.includes(process.argv[2]) || process.argv[2] === 'billing';
if (process.argv[2] === 'billing') {
  const { runBillingCommand } = await import('./billing/cli.js');
  try {
    await runBillingCommand(process.argv.slice(3));
  } catch (error) {
    console.error(`dancrawl billing: ${error.message}`);
    process.exitCode = 1;
  }
} else if (isPlatformCommand) {
  const { runPlatformCommand } = await import('./platform/cli.js');
  await runPlatformCommand(process.argv[2], process.argv.slice(3));
}

const HELP = `Dan Crawl: read the web, crawl whole sites, search research

Read
  dancrawl scrape <url>...   One or more pages (HTML or PDF) -> markdown
  dancrawl map <url>         List the URLs of a site
  dancrawl search "<query>"  Search the web

Research
  dancrawl papers "<query>"  Search papers and preprints (PubMed, bioRxiv, medRxiv ...)
  dancrawl paper <doi|pmid>  One paper: details, and the full text when it is open access
  dancrawl trials "<query>"  Search ClinicalTrials.gov
  dancrawl trial <NCT...>    One trial in full
  dancrawl arxiv "<query>"   Search arXiv

Claude
  dancrawl mcp               Start the tools for Claude on this computer (MCP over stdio)
  dancrawl mcp --http        The same tools over HTTP, for a Claude custom connector

Options
  --json             Print full JSON (markdown + metadata) instead of markdown
  -o, --out <path>   Write to this file (one page) or folder (several pages)
  --full             Keep navigation, footers and sidebars
  --links            Include the links found on each page
  --no-images        Leave images out of the markdown (fewer tokens)
  --fields <json>    scrape: structured data by CSS selector, e.g. '{"price":".price"}'
  --items <json>     scrape: one row per repeating element, e.g. '{"selector":".card","fields":{"name":"h3"}}'
  --max-age <sec>    Reuse a copy fetched up to this many seconds ago (cached on disk)
  --render <mode>    auto (default) | always | never: when to use the browser
  --wait <ms>        Extra time for slow JavaScript pages
  --screenshot <f>   scrape: save a full-page PNG to this file
  --concurrency <n>  scrape of several pages: pages in flight at once
  --limit <n>        map / search / research: max results
  --filter <text>    map: keep only URLs containing this text
  --scrape           search: also fetch every result as markdown
  --engine <name>    search: auto | duckduckgo | bing | google | searxng (default: picked from your settings)
  --from <year>, --to <year>   papers: publication years
  --open-access      papers: only papers anyone may read in full
  --preprints <x>    papers: only | exclude
  --sort <x>         papers: relevance | date | cited.  trials: relevance | updated | started.  arxiv: relevance | date
  --references       paper: include the reference list
  --condition <x>, --intervention <x>   trials: narrow by disease or by treatment
  --status <x>       trials: e.g. recruiting (repeatable)
  --phase <n>        trials: 1-4, or 0 for early phase 1 (repeatable)
  --category <x>     arxiv: e.g. cs.LG, q-bio.NC
  --port <n>, --host <addr>   mcp --http: where to listen (default 127.0.0.1:3003)

`;

// Platform commands read their own options, above.
const { values: flags, positionals } = isPlatformCommand ? { values: {}, positionals: [] } : parseArgs({
  allowPositionals: true,
  options: {
    json: { type: 'boolean' },
    out: { type: 'string', short: 'o' },
    full: { type: 'boolean' },
    links: { type: 'boolean' },
    'no-images': { type: 'boolean' },
    fields: { type: 'string' },
    items: { type: 'string' },
    'max-age': { type: 'string' },
    concurrency: { type: 'string' },
    render: { type: 'string' },
    wait: { type: 'string' },
    screenshot: { type: 'string' },
    limit: { type: 'string' },
    filter: { type: 'string' },
    scrape: { type: 'boolean' },
    http: { type: 'boolean' },
    from: { type: 'string' },
    to: { type: 'string' },
    'open-access': { type: 'boolean' },
    preprints: { type: 'string' },
    sort: { type: 'string' },
    references: { type: 'boolean' },
    condition: { type: 'string' },
    intervention: { type: 'string' },
    status: { type: 'string', multiple: true },
    phase: { type: 'string', multiple: true },
    category: { type: 'string' },
    engine: { type: 'string' },
    port: { type: 'string' },
    host: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

// Piping into `head` closes stdout early; that is not an error.
process.stdout.on('error', (error) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

const [command, target] = positionals;
const number = (value) => (value === undefined ? undefined : Number(value));
const print = (value) => process.stdout.write(typeof value === 'string' ? `${value}\n` : `${JSON.stringify(value, null, 2)}\n`);
const note = (message) => process.stderr.write(`${message}\n`);

function jsonFlag(name) {
  if (flags[name] === undefined) return undefined;
  try {
    return JSON.parse(flags[name]);
  } catch {
    throw new Error(`--${name} must be valid JSON`);
  }
}

// A cache only helps the command line if it outlives the process: keep it on disk.
if (flags['max-age'] && !process.env.DANCRAWL_CACHE_DIR) {
  process.env.DANCRAWL_CACHE_DIR = path.join(os.homedir(), '.cache', 'dancrawl');
}

const scrapeOptions = () => ({
  onlyMainContent: !flags.full,
  images: !flags['no-images'],
  render: flags.render,
  waitFor: number(flags.wait),
  maxAge: flags['max-age'] ? Number(flags['max-age']) * 1000 : undefined,
  formats: ['markdown', ...(flags.links ? ['links'] : []), ...(flags.screenshot ? ['screenshot'] : [])],
});

/** docs.example.com/guide/intro -> docs.example.com-guide-intro.md */
function fileName(url, taken) {
  const { hostname, pathname, search: query } = new URL(url);
  const base = `${hostname}${pathname}${query}`.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 120) || 'index';
  let name = `${base}.md`;
  for (let copy = 2; taken.has(name); copy++) name = `${base}-${copy}.md`;
  taken.add(name);
  return name;
}

async function main() {
  if (flags.help || !command || command === 'help') {
    const { PLATFORM_HELP } = await import('./platform/cli.js');
    const { BILLING_HELP } = await import('./billing/cli.js');
    return print(HELP + PLATFORM_HELP + BILLING_HELP);
  }

  if (command === 'mcp' && flags.http) {
    const { startMcpHttp } = await import('./mcp.js');
    const { keepAwakeUnmet } = await import('./keepawake.js');
    const { server, token, generated, awake } = await startMcpHttp({ port: number(flags.port), host: flags.host });
    const { address, port } = server.address();
    note(`dancrawl MCP server listening on http://${address}:${port}`);
    // A secret you configured yourself is not repeated into the logs.
    note(`Connector address:  https://<your public host>/mcp/${generated ? token : '<your DANCRAWL_MCP_TOKEN>'}`);
    if (generated) note('That secret is new on every start. To keep it, set DANCRAWL_MCP_TOKEN to it.');
    if (awake) note(`Staying awake: visiting ${awake.url} every 10 minutes.`);
    else if (keepAwakeUnmet()) {
      note('DANCRAWL_KEEP_AWAKE is on, but this host does not report its public address. Set it to the address itself, for example https://my-app.example.com');
    }
    // Hosts stop the server with SIGTERM (a deploy, or sleep on a free plan): save the page counts first.
    const { finalFlush } = await import('./billing/core.js');
    const stop = () => finalFlush().finally(() => process.exit(0));
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    return new Promise(() => {});
  }
  if (command === 'mcp') {
    const { startMcp } = await import('./mcp.js');
    await startMcp();
    return new Promise(() => {});
  }

  // Research sources: official data services, structured answers.
  const words = positionals.slice(1).join(' ');
  if (command === 'trials') {
    const { searchTrials } = await import('./sources/trials.js');
    const { formatTrials } = await import('./sources/format.js');
    const found = await searchTrials({
      query: words || undefined,
      condition: flags.condition,
      intervention: flags.intervention,
      status: flags.status,
      phase: flags.phase,
      sort: flags.sort,
      limit: number(flags.limit),
    });
    return print(flags.json ? found : formatTrials(found));
  }
  if (!target) throw new Error(`"${command}" needs ${['scrape', 'map'].includes(command) ? 'a URL' : 'a query'}. Run: dancrawl --help`);
  if (command === 'papers') {
    const { searchPapers } = await import('./sources/papers.js');
    const { formatPapers } = await import('./sources/format.js');
    const found = await searchPapers(words, {
      limit: number(flags.limit),
      from: number(flags.from),
      to: number(flags.to),
      openAccess: flags['open-access'],
      preprints: flags.preprints,
      sort: flags.sort,
    });
    return print(flags.json ? found : formatPapers(found));
  }
  if (command === 'paper') {
    const { getPaper } = await import('./sources/papers.js');
    const { formatPaper } = await import('./sources/format.js');
    const paper = await getPaper(target, { references: flags.references });
    const output = flags.json ? JSON.stringify(paper, null, 2) : formatPaper(paper, { maxChars: Infinity });
    if (!flags.out) return print(output);
    await fs.writeFile(flags.out, `${output}\n`);
    return note(`Saved to ${flags.out}`);
  }
  if (command === 'trial') {
    const { getTrial } = await import('./sources/trials.js');
    const { formatTrial } = await import('./sources/format.js');
    const trial = await getTrial(target);
    return print(flags.json ? trial : formatTrial(trial));
  }
  if (command === 'arxiv') {
    const { searchArxiv } = await import('./sources/arxiv.js');
    const { formatArxiv } = await import('./sources/format.js');
    const found = await searchArxiv(words, { limit: number(flags.limit), sort: flags.sort, category: flags.category });
    return print(flags.json ? found : formatArxiv(found));
  }

  // Each command loads only the code it needs, which keeps start-up short.
  const { scrape, scrapeMany } = await import('./scrape.js');

  if (command === 'scrape' && positionals.length > 2) {
    const urls = positionals.slice(1);
    const pages = await scrapeMany(urls, { ...scrapeOptions(), concurrency: number(flags.concurrency) });
    const failed = pages.filter((page) => page.error);
    for (const page of failed) note(`  failed: ${page.url} (${page.error})`);
    note(`${pages.length - failed.length} pages, ${failed.length} failed`);
    if (flags.json) return print(pages);
    const good = pages.filter((page) => !page.error);
    if (!flags.out) return print(good.map((page) => `<!-- ${page.metadata.url} -->\n\n${page.markdown}`).join('\n\n---\n\n'));
    await fs.mkdir(flags.out, { recursive: true });
    const taken = new Set();
    for (const page of good) {
      await fs.writeFile(path.join(flags.out, fileName(page.metadata.url, taken)), `${page.markdown}\n`);
    }
    return note(`Saved to ${flags.out}/`);
  }

  if (command === 'scrape') {
    const fields = jsonFlag('fields');
    const items = jsonFlag('items');
    const page = await scrape(target, { ...scrapeOptions(), fields, items });
    if (flags.screenshot) {
      await fs.writeFile(flags.screenshot, Buffer.from(page.screenshot, 'base64'));
      delete page.screenshot;
      note(`Screenshot saved to ${flags.screenshot}`);
    }
    // Asking for structured data means wanting the data: print it, not the page text.
    const structured = fields || items ? { ...(fields ? { fields: page.fields } : {}), ...(items ? { items: page.items } : {}) } : null;
    const output = flags.json ? JSON.stringify(page, null, 2) : structured ? JSON.stringify(structured, null, 2) : page.markdown;
    if (flags.out) {
      await fs.writeFile(flags.out, `${output}\n`);
      return note(`Saved to ${flags.out}`);
    }
    return print(output);
  }

  if (command === 'map') {
    const { map } = await import('./map.js');
    const links = await map(target, { limit: number(flags.limit), search: flags.filter });
    return print(flags.json ? links : links.join('\n'));
  }

  if (command === 'search') {
    const { search } = await import('./search.js');
    const results = await search(positionals.slice(1).join(' '), {
      ...scrapeOptions(),
      limit: number(flags.limit),
      scrape: flags.scrape,
      engine: flags.engine,
    });
    if (results.note) note(`Note: ${results.note}`);
    if (flags.json) return print(results);
    return print(
      results
        .map((result, index) => {
          const head = `${index + 1}. ${result.title}\n   ${result.url}\n   ${result.description}`;
          return result.markdown ? `${head}\n\n${result.markdown}` : head;
        })
        .join(flags.scrape ? '\n\n---\n\n' : '\n\n'),
    );
  }

  throw new Error(`Unknown command "${command}". Run: dancrawl --help`);
}

if (!isPlatformCommand) {
  main()
    .catch((error) => {
      note(`Error: ${error.message}`);
      process.exitCode = 1;
    })
    .finally(async () => (await import('./browser.js')).closeBrowser());
}
