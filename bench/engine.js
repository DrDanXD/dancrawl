// Benchmark: how fast is the engine itself, with the network taken out of the picture?
// Serves a local site from a separate process and crawls it. Usage: node test/bench.js [pages] [concurrency]

import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Crawler } from '../src/engine/crawler.js';

const pages = Number(process.argv[2]) || 2000;
const concurrency = Number(process.argv[3]) || 50;
const here = path.dirname(fileURLToPath(import.meta.url));

const child = fork(path.join(here, '..', 'test', 'fixture-server.js'), [String(pages)], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
const { url } = await new Promise((resolve) => child.once('message', resolve));

let rows = 0;
let chars = 0;
const crawler = new Crawler({
  startUrls: [url],
  mode: 'http',
  maxPages: pages + 100,
  concurrency,
  perDomainConcurrency: concurrency,
  onPage: (r) => {
    rows += r.length;
    chars += r[0].markdown?.length || 0;
  },
});
const stats = await crawler.run();
child.kill();

const secs = stats.durationMs / 1000;
console.log(`pages       ${stats.pagesDone}`);
console.log(`time        ${secs.toFixed(2)} s`);
console.log(`speed       ${(stats.pagesDone / secs).toFixed(0)} pages/sec  (concurrency ${concurrency}, one CPU core)`);
console.log(`downloaded  ${(stats.bytes / 1e6).toFixed(1)} MB  ->  ${(chars / 1e6).toFixed(1)} MB of clean markdown`);
console.log(`failed      ${stats.pagesFailed}   retries ${stats.retries}`);
