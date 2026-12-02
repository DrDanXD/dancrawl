// Runs. Each run is its own process, so a heavy crawl never slows the API, a crash stays contained,
// several sites use several CPU cores at once, and stopping a run is always possible.

import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { request, EnvHttpProxyAgent } from 'undici';
import { ROOT, storageDir, readJsonSync, writeJsonSync, newId, assertId } from './storage.js';
import { getActor, applyInputDefaults, validateInput } from './actors.js';

const WORKER = path.join(ROOT, 'src', 'platform', 'run-worker.js');
const FINAL = new Set(['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT']);

export const isFinal = (status) => FINAL.has(status);

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export class RunManager extends EventEmitter {
  constructor({ maxConcurrentRuns, recover = false } = {}) {
    super();
    this.dir = path.join(storageDir(), 'runs');
    fs.mkdirSync(this.dir, { recursive: true });
    this.maxConcurrentRuns = maxConcurrentRuns || Number(process.env.DANCRAWL_MAX_RUNS) || Math.max(2, os.availableParallelism());
    this.runs = new Map();
    this.children = new Map();
    this.pending = [];
    this.lastSaved = new Map();
    this.refresh();
    if (recover) this._recover();
  }

  metaFile(id) {
    return path.join(this.dir, `${assertId(id)}.json`);
  }

  logFile(id) {
    return path.join(this.dir, `${assertId(id)}.log`);
  }

  /** Pick up runs written by other processes (for example the CLI while the server is up). */
  refresh() {
    let files = [];
    try {
      files = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const id = f.slice(0, -5);
      const known = this.runs.get(id);
      if (known && (known.ownerPid === process.pid || FINAL.has(known.status))) continue;
      const run = readJsonSync(path.join(this.dir, f), null);
      if (run?.id) this.runs.set(run.id, run);
    }
  }

  /** After a restart, runs whose process is gone can never finish; say so instead of showing them as running. */
  _recover() {
    for (const run of this.runs.values()) {
      // Nothing has been started by this process yet, so a run carrying our own pid is left over from an earlier one.
      if (FINAL.has(run.status) || (run.ownerPid && run.ownerPid !== process.pid && pidAlive(run.ownerPid))) continue;
      run.status = 'ABORTED';
      run.statusMessage = 'Stopped because the server restarted';
      run.finishedAt = run.finishedAt || new Date().toISOString();
      this._save(run);
    }
  }

  _save(run) {
    writeJsonSync(this.metaFile(run.id), run);
    this.lastSaved.set(run.id, Date.now());
  }

  get(id) {
    assertId(id);
    let run = this.runs.get(id);
    if (!run || (run.ownerPid !== process.pid && !FINAL.has(run.status))) {
      const fresh = readJsonSync(this.metaFile(id), null);
      if (fresh) {
        this.runs.set(id, fresh);
        run = fresh;
      }
    }
    if (!run) throw Object.assign(new Error(`Run "${id}" not found`), { statusCode: 404 });
    return run;
  }

  list({ limit = 50, offset = 0, taskId, status } = {}) {
    this.refresh();
    let all = [...this.runs.values()];
    if (taskId) all = all.filter((r) => r.taskId === taskId);
    if (status) all = all.filter((r) => r.status === status);
    all.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    return { total: all.length, items: all.slice(offset, offset + limit) };
  }

  activeCount() {
    return this.children.size + this.pending.length;
  }

  /** Queue a run. It starts right away if a slot is free. */
  start({ actorId, input = {}, taskId = null, taskName = null, trigger = 'manual', timeoutSecs, webhookUrl = '' }) {
    const actor = getActor(actorId);
    const fullInput = applyInputDefaults(actor, input);
    validateInput(actor, fullInput);
    const id = newId('run');
    const suffix = id.slice(4);
    const run = {
      id,
      actorId,
      actorTitle: actor.title || actorId,
      taskId,
      taskName,
      trigger,
      status: 'READY',
      statusMessage: 'Waiting to start',
      input: fullInput,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      durationMs: 0,
      stats: {},
      itemCount: 0,
      datasetId: `ds_${suffix}`,
      kvStoreId: `kv_${suffix}`,
      error: null,
      webhookUrl,
      timeoutSecs: Math.max(10, Number(timeoutSecs) || 6 * 3600),
      ownerPid: process.pid,
    };
    this.runs.set(id, run);
    this._save(run);
    this.pending.push(id);
    setImmediate(() => this._drain());
    return run;
  }

  _drain() {
    while (this.children.size < this.maxConcurrentRuns && this.pending.length) {
      const run = this.runs.get(this.pending.shift());
      if (run && run.status === 'READY') this._launch(run);
    }
  }

  _launch(run) {
    const child = fork(WORKER, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], cwd: process.cwd(), env: process.env });
    const logStream = fs.createWriteStream(this.logFile(run.id), { flags: 'a' });
    child.stdout.on('data', (d) => logStream.write(d));
    child.stderr.on('data', (d) => logStream.write(d));

    const state = { child, result: null, stopAs: null, killTimer: null, timeoutTimer: null };
    this.children.set(run.id, state);

    run.status = 'RUNNING';
    run.statusMessage = 'Starting';
    run.startedAt = new Date().toISOString();
    this._save(run);
    this.emit('started', run);

    state.timeoutTimer = setTimeout(() => this._stop(run.id, 'TIMED-OUT'), run.timeoutSecs * 1000);

    child.on('message', (msg) => {
      if (msg.type === 'stats') {
        run.stats = msg.stats;
        run.itemCount = msg.stats.items ?? run.itemCount;
        run.durationMs = Date.now() - Date.parse(run.startedAt);
        if (Date.now() - (this.lastSaved.get(run.id) || 0) > 2000) this._save(run);
        this.emit('progress', run);
      } else if (msg.type === 'status') {
        run.statusMessage = String(msg.message).slice(0, 300);
      } else if (msg.type === 'done') {
        state.result = msg;
      }
    });

    child.on('error', (err) => {
      state.result = state.result || { ok: false, error: `Could not start the run process: ${err.message}` };
    });

    child.on('exit', (code, sig) => {
      clearTimeout(state.timeoutTimer);
      clearTimeout(state.killTimer);
      logStream.end();
      this.children.delete(run.id);
      const result = state.result;
      if (result?.stats) run.stats = result.stats;
      if (result?.itemCount !== undefined) run.itemCount = result.itemCount;
      let status;
      let error = null;
      if (state.stopAs) status = state.stopAs;
      else if (result?.ok) status = 'SUCCEEDED';
      else {
        status = 'FAILED';
        error = result?.error || `The run process stopped unexpectedly (${sig || `exit code ${code}`}). See the log.`;
      }
      this._finish(run, status, error);
    });

    child.send({
      type: 'start',
      run: { id: run.id, actorId: run.actorId, input: run.input, datasetId: run.datasetId, kvStoreId: run.kvStoreId, taskId: run.taskId },
    });
  }

  _finish(run, status, error) {
    run.status = status;
    run.error = error;
    run.finishedAt = new Date().toISOString();
    run.durationMs = run.startedAt ? Date.parse(run.finishedAt) - Date.parse(run.startedAt) : 0;
    run.statusMessage =
      status === 'SUCCEEDED' ? 'Finished' : status === 'ABORTED' ? 'Stopped by you' : status === 'TIMED-OUT' ? `Stopped after the ${run.timeoutSecs}s time limit` : error;
    this._save(run);
    this.emit('finished', run);
    if (run.webhookUrl) this._webhook(run).catch(() => {});
    this._drain();
  }

  _stop(id, as) {
    const state = this.children.get(id);
    if (!state || state.stopAs) return;
    state.stopAs = as;
    try {
      state.child.send({ type: 'abort' });
    } catch {
      // the process is already gone
    }
    // Give it a moment to save what it has, then make sure it ends.
    state.killTimer = setTimeout(() => state.child.kill('SIGKILL'), 8000);
  }

  abort(id) {
    const run = this.get(id);
    if (FINAL.has(run.status)) return run;
    const queued = this.pending.indexOf(id);
    if (queued >= 0) {
      this.pending.splice(queued, 1);
      this._finish(run, 'ABORTED', null);
      return run;
    }
    if (!this.children.has(id)) {
      throw Object.assign(new Error('This run belongs to another process (for example a CLI command); stop it there'), { statusCode: 409 });
    }
    run.statusMessage = 'Stopping';
    this._stop(id, 'ABORTED');
    return run;
  }

  /** Resolve when the run ends, or after timeoutMs with whatever state it is in. */
  waitFor(id, timeoutMs = 60_000) {
    const run = this.get(id);
    if (FINAL.has(run.status)) return Promise.resolve(run);
    return new Promise((resolve) => {
      const done = (finished) => {
        if (finished.id !== id) return;
        clearTimeout(timer);
        this.off('finished', done);
        resolve(finished);
      };
      const timer = setTimeout(() => {
        this.off('finished', done);
        resolve(this.get(id));
      }, timeoutMs);
      this.on('finished', done);
    });
  }

  delete(id) {
    const run = this.get(id);
    if (!FINAL.has(run.status)) throw Object.assign(new Error('Stop the run before deleting it'), { statusCode: 409 });
    fs.rmSync(this.metaFile(id), { force: true });
    fs.rmSync(this.logFile(id), { force: true });
    fs.rmSync(path.join(storageDir(), 'datasets', assertId(run.datasetId)), { recursive: true, force: true });
    fs.rmSync(path.join(storageDir(), 'key-value-stores', assertId(run.kvStoreId)), { recursive: true, force: true });
    this.runs.delete(id);
  }

  /** Stop everything this process started. Used on shutdown. */
  async shutdown() {
    for (const id of [...this.pending]) this.abort(id);
    const waits = [...this.children.keys()].map((id) => {
      this._stop(id, 'ABORTED');
      return this.waitFor(id, 10_000);
    });
    await Promise.all(waits);
  }

  /** Tell another system that a run ended. Three tries, then give up quietly. */
  async _webhook(run) {
    const body = JSON.stringify({
      event: 'run.finished',
      run: {
        id: run.id,
        status: run.status,
        actorId: run.actorId,
        taskId: run.taskId,
        taskName: run.taskName,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        durationMs: run.durationMs,
        itemCount: run.itemCount,
        datasetId: run.datasetId,
        stats: run.stats,
        error: run.error,
      },
    });
    const dispatcher = new EnvHttpProxyAgent();
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await request(run.webhookUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'user-agent': 'Dan Crawl-Webhook/0.1' },
            body,
            dispatcher,
            signal: AbortSignal.timeout(10_000),
          });
          await res.body.dump().catch(() => {});
          if (res.statusCode < 500) return;
        } catch {
          // try again
        }
        await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
      }
    } finally {
      await dispatcher.close().catch(() => {});
    }
  }
}
