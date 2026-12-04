// The platform commands of the dancrawl command line: the dashboard server, fast crawls into
// datasets, actors, saved sites and exports. src/cli.js hands these commands over to this file.

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { RunManager } from './runs.js';
import { Dataset, exportDataset, storageDir } from './storage.js';
import { listActors } from './actors.js';
import { listTasks } from './tasks.js';

export const PLATFORM_HELP = `Crawl and collect
  dancrawl crawl <url...> [options]   Crawl one or many sites, fast, into a dataset
  dancrawl serve [--port 3000] [--host 127.0.0.1]   Dashboard, API and the Claude endpoint (/mcp)
  dancrawl run <actor> [--input file.json]   Run any actor with a JSON input
  dancrawl run-all                    Run every saved site
  dancrawl sites                      List saved sites
  dancrawl actors                     List actors
  dancrawl export <datasetId> [--format csv] [--out file]
  dancrawl setup-browser              Install the browser used for JavaScript pages (one time)

Crawl options
  --max-pages <n>      Stop after n pages (default 200)
  --mode <m>           auto | http | browser (default auto)
  --format <list>      markdown,text,html,links,jsonLd,meta (default markdown)
  --scope <s>          hostname | domain | path | any (default hostname)
  --include <pattern>  Only URLs matching this (repeatable)
  --exclude <pattern>  Skip URLs matching this (repeatable)
  --concurrency <n>    Pages in flight in total (default 20)
  --per-site <n>       Pages in flight per site (default 8)
  --delay <ms>         Pause between requests to one site
  --fields <json>      Custom fields, e.g. '{"price":".price"}'
  --items <json>       Repeating items, e.g. '{"selector":".card","fields":{"name":"h3"}}'
  --incremental        Return only pages that are new or changed since the last run
  --no-follow          Scrape only the URLs given
  --no-sitemap         Do not read the sitemap
  --no-robots          Ignore robots.txt
  --out <file>         Save results as .json, .jsonl or .csv
`;

function die(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

function jsonOption(value, name) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return die(`--${name} must be valid JSON`);
  }
}

async function saveDataset(datasetId, outFile, format) {
  const fmt = format || path.extname(outFile).slice(1).toLowerCase() || 'json';
  if (!['json', 'jsonl', 'csv'].includes(fmt)) die(`Cannot save as ".${fmt}". Use .json, .jsonl or .csv`);
  const out = fs.createWriteStream(outFile);
  await exportDataset(new Dataset(datasetId), out, { format: fmt });
  await new Promise((resolve) => out.end(resolve));
}

/** Start a run, show live progress, and return when it ends. */
async function runAndWatch(manager, startOptions, label) {
  const run = manager.start(startOptions);
  const tty = process.stderr.isTTY;
  const show = (r) => {
    const s = r.stats || {};
    const text = `${label}: ${s.pagesDone ?? 0} pages | ${s.pagesPerSec ?? 0}/s | ${s.queued ?? 0} queued | ${s.pagesFailed ?? 0} failed${s.browserPages ? ` | ${s.browserPages} via browser` : ''}`;
    if (tty) process.stderr.write(`\r\x1b[K${text}`);
  };
  const onProgress = (r) => r.id === run.id && show(r);
  manager.on('progress', onProgress);

  let interrupted = false;
  const onSigint = () => {
    if (interrupted) process.exit(130);
    interrupted = true;
    process.stderr.write('\nStopping (press Ctrl-C again to force)...\n');
    try {
      manager.abort(run.id);
    } catch {
      process.exit(130);
    }
  };
  process.on('SIGINT', onSigint);

  const finished = await manager.waitFor(run.id, 2 ** 31 - 1);
  manager.off('progress', onProgress);
  process.off('SIGINT', onSigint);
  if (tty) process.stderr.write('\r\x1b[K');
  return finished;
}

function printSummary(run) {
  const s = run.stats || {};
  const secs = (run.durationMs / 1000).toFixed(1);
  console.log(`${run.status}  ${run.taskName || run.actorId}  ${s.pagesDone ?? run.itemCount} pages, ${run.itemCount} rows in ${secs}s${s.pagesPerSec ? ` (${s.pagesPerSec} pages/s)` : ''}`);
  if (s.pagesDone !== undefined) {
    console.log(`  http ${s.httpPages}  browser ${s.browserPages}  unchanged ${s.unchanged}  duplicates ${s.duplicates}  failed ${s.pagesFailed}  retries ${s.retries}  blocked by robots ${s.robotsBlocked}`);
  }
  if (run.error) console.log(`  error: ${run.error}`);
  console.log(`  dataset: ${run.datasetId}  (${path.join(storageDir(), 'datasets', run.datasetId, 'items.jsonl')})`);
  console.log(`  log:     ${path.join(storageDir(), 'runs', `${run.id}.log`)}`);
}

const commands = {
  async serve(argv) {
    const { values } = parseArgs({ args: argv, options: { port: { type: 'string' }, host: { type: 'string' } } });
    const { startServer } = await import('./server.js');
    const port = Number(values.port || process.env.PORT || 3000);
    const host = values.host || process.env.HOST || '127.0.0.1';
    const app = await startServer({ port, host });
    console.log(`Dan Crawl is running: ${app.url}`);
    console.log(app.tokenRequired ? 'API token required (DANCRAWL_TOKEN is set).' : 'Local only, no token set.');
    const stop = async () => {
      console.log('\nShutting down, stopping active runs...');
      await app.close();
      await (await import('../billing/core.js')).finalFlush();
      process.exit(0);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  },

  /** One-time install of Playwright and its Chromium, into this copy of Dan Crawl. */
  async 'setup-browser'() {
    const { spawnSync } = await import('node:child_process');
    const { ROOT } = await import('./storage.js');
    const run = (args) => spawnSync(args[0], args.slice(1), { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' }).status === 0;
    console.log('Installing the browser package...');
    if (!run(['npm', 'install', '--omit=dev', '--no-audit', '--no-fund'])) die('npm install failed. Check your internet connection and try again.');
    console.log('Downloading Chromium (about 150 MB)...');
    if (!run(['npx', 'playwright', 'install', 'chromium'])) die('The Chromium download failed. Try again, or run: npx playwright install chromium');
    console.log('Done. JavaScript pages now load in a real browser.');
    if (process.platform === 'linux') console.log('If the browser fails to start on Linux, run once: npx playwright install-deps chromium');
  },

  async crawl(argv) {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        'max-pages': { type: 'string' },
        mode: { type: 'string' },
        format: { type: 'string' },
        scope: { type: 'string' },
        include: { type: 'string', multiple: true },
        exclude: { type: 'string', multiple: true },
        concurrency: { type: 'string' },
        'per-site': { type: 'string' },
        delay: { type: 'string' },
        fields: { type: 'string' },
        items: { type: 'string' },
        'wait-for': { type: 'string' },
        incremental: { type: 'boolean' },
        'no-follow': { type: 'boolean' },
        'no-sitemap': { type: 'boolean' },
        'no-robots': { type: 'boolean' },
        out: { type: 'string' },
      },
    });
    if (!positionals.length) die('Give at least one URL. Example: dancrawl crawl https://example.com --max-pages 50');
    const num = (v) => (v === undefined ? undefined : Number(v));
    const input = {
      startUrls: positionals,
      maxPages: num(values['max-pages']),
      mode: values.mode,
      formats: values.format ? values.format.split(',').map((s) => s.trim()) : undefined,
      scope: values.scope,
      include: values.include,
      exclude: values.exclude,
      concurrency: num(values.concurrency),
      perDomainConcurrency: num(values['per-site']),
      delayMs: num(values.delay),
      fields: jsonOption(values.fields, 'fields'),
      items: jsonOption(values.items, 'items'),
      waitFor: values['wait-for'],
      incremental: values.incremental,
      crawl: values['no-follow'] ? false : undefined,
      useSitemap: values['no-sitemap'] ? false : undefined,
      respectRobots: values['no-robots'] ? false : undefined,
    };
    for (const k of Object.keys(input)) if (input[k] === undefined) delete input[k];
    const manager = new RunManager();
    const run = await runAndWatch(manager, { actorId: 'site-crawler', input, trigger: 'cli' }, 'crawl');
    printSummary(run);
    if (values.out) {
      await saveDataset(run.datasetId, values.out);
      console.log(`  saved:   ${values.out}`);
    }
    process.exit(run.status === 'SUCCEEDED' ? 0 : 1);
  },

  async run(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { input: { type: 'string' }, out: { type: 'string' } } });
    if (positionals.length !== 1) die(`Name one actor. Available: ${listActors().map((a) => a.id).join(', ')}`);
    let input = {};
    if (values.input) {
      const raw = fs.existsSync(values.input) ? fs.readFileSync(values.input, 'utf8') : values.input;
      input = jsonOption(raw, 'input');
    }
    const manager = new RunManager();
    const run = await runAndWatch(manager, { actorId: positionals[0], input, trigger: 'cli' }, positionals[0]);
    printSummary(run);
    if (values.out) {
      await saveDataset(run.datasetId, values.out);
      console.log(`  saved:   ${values.out}`);
    }
    process.exit(run.status === 'SUCCEEDED' ? 0 : 1);
  },

  async 'run-all'() {
    const tasks = listTasks();
    if (!tasks.length) die('No saved sites yet. Add one in the dashboard (dancrawl serve) first.');
    const manager = new RunManager();
    console.log(`Running ${tasks.length} site(s), up to ${manager.maxConcurrentRuns} at once...`);
    const started = tasks.map((t) => manager.start({ actorId: t.actorId, input: t.input, taskId: t.id, taskName: t.name, trigger: 'cli', webhookUrl: t.webhookUrl }));
    process.on('SIGINT', () => {
      for (const r of started) {
        try {
          manager.abort(r.id);
        } catch {
          // already finished
        }
      }
    });
    const results = await Promise.all(started.map((r) => manager.waitFor(r.id, 2 ** 31 - 1)));
    for (const r of results) printSummary(r);
    process.exit(results.every((r) => r.status === 'SUCCEEDED') ? 0 : 1);
  },

  async sites() {
    const tasks = listTasks();
    if (!tasks.length) return console.log('No saved sites yet. Add one in the dashboard (dancrawl serve).');
    for (const t of tasks) console.log(`${t.id}  ${t.name}  ${(t.input.startUrls || []).join(', ')}${t.schedule ? `  [${t.schedule}]` : ''}`);
    return undefined;
  },

  async actors() {
    for (const a of listActors()) console.log(`${a.id}\n  ${a.description}\n`);
  },

  async export(argv) {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { format: { type: 'string' }, out: { type: 'string' } } });
    if (positionals.length !== 1) die('Give one dataset id. Example: dancrawl export ds_ab12cd34ef56 --format csv --out pages.csv');
    const dataset = new Dataset(positionals[0]);
    if (!dataset.exists()) die(`Dataset "${positionals[0]}" not found in ${path.join(storageDir(), 'datasets')}`);
    if (values.out) {
      await saveDataset(positionals[0], values.out, values.format);
      console.log(`Saved ${values.out}`);
    } else {
      await exportDataset(dataset, process.stdout, { format: values.format || 'json' });
    }
  },
};

export const PLATFORM_COMMANDS = new Set(Object.keys(commands));

/** Run one platform command with its own arguments. */
export async function runPlatformCommand(command, argv) {
  try {
    await commands[command](argv);
  } catch (err) {
    die(err.message || String(err));
  }
}
