// One run, in its own process. It loads the actor, hands it tools (dataset, key-value store, log,
// cache), reports progress to the parent, and always saves what it collected before exiting.

import { Dataset, KeyValueStore, CrawlCache } from './storage.js';
import { loadActorMain } from './actors.js';

const controller = new AbortController();
const line = (level, message) => process.stdout.write(`${new Date().toISOString()} ${level} ${message}\n`);
const log = {
  debug() {},
  info: (m) => line('INFO ', m),
  warn: (m) => line('WARN ', m),
  error: (m) => line('ERROR', m),
};

const send = (msg) => {
  if (process.connected) process.send(msg);
};

process.on('unhandledRejection', (err) => line('ERROR', `Unhandled error: ${err?.stack || err}`));

// If the parent goes away, stop and save rather than run forever unseen.
process.on('disconnect', () => {
  controller.abort();
  setTimeout(() => process.exit(1), 5000).unref();
});

process.on('message', async (msg) => {
  if (msg.type === 'abort') {
    log.info('Stop requested; finishing up');
    controller.abort();
    return;
  }
  if (msg.type !== 'start') return;

  const { run } = msg;
  const dataset = new Dataset(run.datasetId).open();
  const kv = new KeyValueStore(run.kvStoreId);
  const caches = [];
  const metaTimer = setInterval(() => dataset.dirty && dataset.saveMeta(), 2000);
  let lastStats = {};

  const ctx = {
    runId: run.id,
    taskId: run.taskId,
    input: run.input,
    log,
    signal: controller.signal,
    /** Save one row or an array of rows to this run's dataset. */
    pushData: (items) => dataset.push(items),
    setValue: (key, value) => kv.set(key, value),
    getValue: (key) => kv.get(key),
    setStatus: (message) => send({ type: 'status', message }),
    reportStats: (stats) => {
      lastStats = { ...stats, items: dataset.count };
      send({ type: 'stats', stats: lastStats });
    },
    /** Open a cache that survives between runs (used for incremental crawls). */
    openCache: async (key) => {
      const cache = await new CrawlCache(key).load();
      caches.push(cache);
      return cache;
    },
  };

  let ok = true;
  let error = null;
  try {
    log.info(`Run ${run.id} started (actor: ${run.actorId})`);
    const main = await loadActorMain(run.actorId);
    const output = await main(ctx);
    if (output && typeof output === 'object') lastStats = { ...lastStats, ...output, items: dataset.count };
    log.info(`Run finished with ${dataset.count} item(s)`);
  } catch (err) {
    ok = false;
    error = err?.message || String(err);
    line('ERROR', err?.stack || error);
  } finally {
    clearInterval(metaTimer);
    await dataset.close().catch(() => {});
    for (const cache of caches) await cache.close().catch(() => {});
  }

  const done = { type: 'done', ok, error, stats: { ...lastStats, items: dataset.count }, itemCount: dataset.count };
  if (process.connected) process.send(done, () => process.exit(ok ? 0 : 1));
  else process.exit(ok ? 0 : 1);
});
