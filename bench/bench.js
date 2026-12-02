#!/usr/bin/env node
// Benchmark dancrawl, and race it against Firecrawl when FIRECRAWL_API_KEY is set.
//
//   node bench/bench.js                     dancrawl only
//   node bench/bench.js --runs 5            more runs per page (default 3)
//   node bench/bench.js --save before       write bench/results-before.json
//   node bench/bench.js --compare before    show the change against a saved run
//   node bench/bench.js --firecrawl         also call Firecrawl (uses your credits: one per page per run)
//   node bench/bench.js --firecrawl --fc-per-minute 9   stay under your Firecrawl plan's requests-per-minute limit
//   node bench/bench.js https://a.com ...   your own URLs instead of the default set
import fs from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { scrape } from '../src/scrape.js';
import { closeBrowser } from '../src/browser.js';

const DEFAULT_URLS = [
  'https://example.com/',
  'https://quotes.toscrape.com/',
  'https://books.toscrape.com/',
  'https://news.ycombinator.com/',
  'https://docs.python.org/3/tutorial/introduction.html',
  'https://react.dev/learn',
  'https://en.wikipedia.org/wiki/Web_scraping',
  'https://en.wikipedia.org/wiki/List_of_tallest_buildings',
  'https://arxiv.org/abs/1706.03762',
  'https://quotes.toscrape.com/js/',
  'https://quotes.toscrape.com/js-delayed/?delay=2000',
];

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    runs: { type: 'string', default: '3' },
    save: { type: 'string' },
    compare: { type: 'string' },
    firecrawl: { type: 'boolean' },
    'fc-per-minute': { type: 'string', default: '9' },
  },
});

const urls = positionals.length ? positionals : DEFAULT_URLS;
const runs = Number(flags.runs) || 3;
const here = (name) => fileURLToPath(new URL(`./results-${name}.json`, import.meta.url));
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
// Rough token count: about four characters per token for English prose.
const tokens = (text) => Math.round(text.length / 4);

async function timeDan Crawl(url) {
  const times = [];
  let page;
  for (let run = 0; run < runs; run++) {
    const start = performance.now();
    page = await scrape(url, { maxAge: 0 });
    times.push(performance.now() - start);
  }
  return { ms: Math.round(median(times)), chars: page.markdown.length, rendered: page.metadata.rendered, markdown: page.markdown };
}

// Firecrawl plans cap requests per minute. Space the calls out; the waiting is never part of a timing.
const gapMs = 60000 / (Number(flags['fc-per-minute']) || 9);
let nextCallAt = 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function timeFirecrawl(url) {
  const times = [];
  let markdown = '';
  for (let run = 0; run < runs; run++) {
    await sleep(Math.max(0, nextCallAt - Date.now()));
    nextCallAt = Date.now() + gapMs;
    const start = performance.now();
    const response = await fetch('https://api.firecrawl.dev/v2/scrape', {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.FIRECRAWL_API_KEY || 'fc-key-supplied-by-proxy'}`, 'content-type': 'application/json' },
      // maxAge 0 = fetch the page live, the same work dancrawl does.
      body: JSON.stringify({ url, formats: ['markdown'], maxAge: 0 }),
      signal: AbortSignal.timeout(90000),
    });
    const body = await response.json();
    const elapsed = performance.now() - start;
    const retryAfter = /retry after (\d+)s/.exec(body.error || '')?.[1];
    if (response.status === 429 && retryAfter) {
      await sleep((Number(retryAfter) + 2) * 1000); // rate limited: wait it out and take this run again
      run--;
      continue;
    }
    times.push(elapsed);
    if (!response.ok || !body.success) throw new Error(body.error || `HTTP ${response.status}`);
    markdown = body.data.markdown || '';
  }
  return { ms: Math.round(median(times)), chars: markdown.length, markdown };
}

const short = (url) => url.replace(/^https?:\/\/(www\.)?/, '').slice(0, 46);
const pad = (value, width) => String(value).padStart(width);

const rows = [];
for (const url of urls) {
  const row = { url };
  try {
    row.self = await timeDan Crawl(url);
  } catch (error) {
    row.self = { error: error.message };
  }
  if (flags.firecrawl) {
    try {
      row.fire = await timeFirecrawl(url);
    } catch (error) {
      row.fire = { error: error.message };
    }
  }
  rows.push(row);
  process.stderr.write(`  done ${short(url)}\n`);
}
await closeBrowser();

let before = null;
if (flags.compare) before = JSON.parse(await fs.readFile(here(flags.compare), 'utf8'));
const earlier = (url) => before?.find((row) => row.url === url)?.self;

console.log(`\nMedian of ${runs} runs per page, live fetch, one warm process.\n`);
const head = ['page'.padEnd(46), pad('ms', 6), pad('tokens', 7), 'browser'];
if (before) head.push(pad('was ms', 7), pad('change', 7));
if (flags.firecrawl) head.push(pad('FC ms', 6), pad('FC tok', 7), 'faster');
console.log(head.join('  '));

for (const { url, self, fire } of rows) {
  const line = [short(url).padEnd(46)];
  if (self.error) line.push(`FAILED: ${self.error.slice(0, 60)}`);
  else line.push(pad(self.ms, 6), pad(tokens(self.markdown), 7), (self.rendered ? 'yes' : 'no').padEnd(7));
  if (before) {
    const old = earlier(url);
    line.push(pad(old?.ms ?? '-', 7), pad(old?.ms && self.ms ? `${Math.round((self.ms / old.ms - 1) * 100)}%` : '-', 7));
  }
  if (flags.firecrawl) {
    if (!fire || fire.error) line.push(`FC failed: ${(fire?.error || '').slice(0, 40)}`);
    else {
      line.push(pad(fire.ms, 6), pad(tokens(fire.markdown), 7));
      if (!self.error) line.push(self.ms <= fire.ms ? `dancrawl ${(fire.ms / self.ms).toFixed(1)}x` : `firecrawl ${(self.ms / fire.ms).toFixed(1)}x`);
    }
  }
  console.log(line.join('  '));
}

const ok = rows.filter((row) => !row.self.error);
console.log(`\ndancrawl total: ${ok.reduce((sum, row) => sum + row.self.ms, 0)} ms over ${ok.length} pages`);
if (flags.firecrawl) {
  const both = rows.filter((row) => !row.self.error && row.fire && !row.fire.error);
  const wins = both.filter((row) => row.self.ms <= row.fire.ms).length;
  console.log(`head to head: dancrawl faster on ${wins} of ${both.length} pages; totals ${both.reduce((s, r) => s + r.self.ms, 0)} ms vs ${both.reduce((s, r) => s + r.fire.ms, 0)} ms`);
}

if (flags.save) {
  await fs.writeFile(here(flags.save), JSON.stringify(rows, null, 2));
  console.log(`saved to bench/results-${flags.save}.json`);
}
