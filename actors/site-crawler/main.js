// Site Crawler: the universal actor. All the real work happens in the engine; this file wires the
// engine to the platform (dataset, progress, incremental cache).

import { createHash } from 'node:crypto';
import { Crawler } from '../../src/engine/crawler.js';

export default async function main({ input, taskId, log, signal, pushData, setValue, reportStats, setStatus, openCache }) {
  let cache;
  if (input.incremental) {
    const key = taskId || `urls_${createHash('sha1').update(JSON.stringify(input.startUrls)).digest('hex').slice(0, 16)}`;
    cache = await openCache(key);
    log.info(cache.size ? `Incremental run: ${cache.size} pages remembered from before` : 'Incremental run: first pass, remembering every page');
  }

  const failed = [];
  const crawler = new Crawler({ ...input, cache, log, onPage: (rows) => pushData(rows) });
  crawler.on('failed', (f) => failed.length < 5000 && failed.push(f));
  crawler.on('progress', (s) => {
    reportStats(s);
    setStatus(`${s.pagesDone} pages, ${s.pagesPerSec}/s, ${s.queued} queued`);
  });
  signal.addEventListener('abort', () => crawler.abort(), { once: true });

  const stats = await crawler.run();
  if (failed.length) setValue('FAILED_URLS', failed);
  setValue('STATS', stats);
  log.info(
    `Done: ${stats.pagesDone} pages in ${(stats.durationMs / 1000).toFixed(1)}s (${stats.pagesPerSec}/s). ` +
      `HTTP ${stats.httpPages}, browser ${stats.browserPages}, unchanged ${stats.unchanged}, failed ${stats.pagesFailed}.`,
  );
  return stats;
}
