// Storage on plain files, so results are easy to inspect, copy and back up.
//
// Everything lives under ~/.dancrawl/storage (or DANCRAWL_STORAGE_DIR):
//   datasets/<id>/items.jsonl      one JSON object per line
//   key-value-stores/<id>/<key>.json
//   runs/<id>.json + <id>.log
//   cache/<key>.jsonl              what each page looked like last time (incremental crawls)
//   tasks.json                     your saved sites

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * One home for all data, wherever Dan Crawl is started from (dashboard, command line, or Claude):
 * ~/.dancrawl/storage unless DANCRAWL_STORAGE_DIR says otherwise.
 */
export function storageDir() {
  const dir = process.env.DANCRAWL_STORAGE_DIR || path.join(os.homedir(), '.dancrawl', 'storage');
  return path.resolve(dir.startsWith('~') ? path.join(os.homedir(), dir.slice(1)) : dir);
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Ids become file names, so only plain names are accepted. */
export function assertId(id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    throw Object.assign(new Error(`Invalid id "${String(id).slice(0, 80)}"`), { statusCode: 400 });
  }
  return id;
}

export function newId(prefix) {
  return `${prefix}_${randomBytes(6).toString('hex')}`;
}

export function readJsonSync(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Write to a temp file and rename, so a crash never leaves a half-written file. */
export function writeJsonSync(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

// ---------- datasets ----------

export class Dataset {
  constructor(id) {
    this.id = assertId(id);
    this.dir = path.join(storageDir(), 'datasets', id);
    this.file = path.join(this.dir, 'items.jsonl');
    this.metaFile = path.join(this.dir, 'meta.json');
    this.stream = null;
    this.count = 0;
    this.dirty = false;
  }

  exists() {
    return fs.existsSync(this.dir);
  }

  /** Open for appending. */
  open() {
    fs.mkdirSync(this.dir, { recursive: true });
    const meta = readJsonSync(this.metaFile, null);
    this.createdAt = meta?.createdAt || new Date().toISOString();
    this.count = meta?.itemCount || 0;
    this.stream = fs.createWriteStream(this.file, { flags: 'a' });
    this.saveMeta();
    return this;
  }

  push(items) {
    const list = Array.isArray(items) ? items : [items];
    if (!list.length) return;
    let chunk = '';
    for (const item of list) chunk += `${JSON.stringify(item)}\n`;
    this.stream.write(chunk);
    this.count += list.length;
    this.dirty = true;
  }

  saveMeta() {
    writeJsonSync(this.metaFile, { id: this.id, itemCount: this.count, createdAt: this.createdAt, modifiedAt: new Date().toISOString() });
    this.dirty = false;
  }

  async close() {
    if (this.stream) await new Promise((resolve) => this.stream.end(resolve));
    this.stream = null;
    this.saveMeta();
  }

  info() {
    const meta = readJsonSync(this.metaFile, null);
    if (!meta) throw Object.assign(new Error(`Dataset ${this.id} not found`), { statusCode: 404 });
    return meta;
  }

  /** Read items one at a time without loading the file into memory. */
  async *items({ offset = 0, limit = Infinity } = {}) {
    if (!fs.existsSync(this.file)) return;
    const rl = readline.createInterface({ input: fs.createReadStream(this.file), crlfDelay: Infinity });
    let i = 0;
    let sent = 0;
    try {
      for await (const line of rl) {
        if (!line) continue;
        if (i++ < offset) continue;
        if (sent++ >= limit) break;
        try {
          yield JSON.parse(line);
        } catch {
          // a line cut off by a crash; skip it
        }
      }
    } finally {
      rl.close();
    }
  }
}

function flatten(obj, prefix, out) {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out);
    else if (Array.isArray(v)) out[key] = v.every((x) => x === null || typeof x !== 'object') ? v.join('; ') : JSON.stringify(v);
    else out[key] = v;
  }
  return out;
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  let s = String(value);
  // Text that starts like a formula would run in Excel or Sheets; a leading quote keeps it as text.
  // Plain numbers such as -12.5 are left alone.
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s) && !/^[-+]?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function pick(item, fields, omit) {
  let out = item;
  if (fields?.length) {
    out = {};
    for (const f of fields) if (f in item) out[f] = item[f];
  }
  if (omit?.length) {
    out = { ...out };
    for (const f of omit) delete out[f];
  }
  return out;
}

/** Stream a dataset to `out` as json, jsonl or csv. */
export async function exportDataset(dataset, out, { format = 'json', offset = 0, limit = Infinity, fields, omit } = {}) {
  const range = { offset, limit };
  const write = (chunk) => (out.write(chunk) ? null : new Promise((resolve) => out.once('drain', resolve)));

  if (format === 'jsonl') {
    for await (const item of dataset.items(range)) await write(`${JSON.stringify(pick(item, fields, omit))}\n`);
    return;
  }
  if (format === 'csv') {
    const columns = [];
    const seen = new Set();
    for await (const item of dataset.items(range)) {
      for (const key of Object.keys(flatten(pick(item, fields, omit), '', {}))) {
        if (!seen.has(key)) {
          seen.add(key);
          columns.push(key);
        }
      }
    }
    await write(`﻿${columns.map(csvCell).join(',')}\n`);
    for await (const item of dataset.items(range)) {
      const flat = flatten(pick(item, fields, omit), '', {});
      await write(`${columns.map((c) => csvCell(flat[c])).join(',')}\n`);
    }
    return;
  }
  if (format !== 'json') throw Object.assign(new Error(`Unknown format "${format}". Use json, jsonl or csv.`), { statusCode: 400 });
  await write('[');
  let n = 0;
  for await (const item of dataset.items(range)) await write(`${n++ ? ',' : ''}\n${JSON.stringify(pick(item, fields, omit))}`);
  await write('\n]\n');
}

// ---------- key-value stores ----------

export class KeyValueStore {
  constructor(id) {
    this.id = assertId(id);
    this.dir = path.join(storageDir(), 'key-value-stores', id);
  }

  set(key, value) {
    writeJsonSync(path.join(this.dir, `${assertId(key)}.json`), value);
  }

  get(key) {
    return readJsonSync(path.join(this.dir, `${assertId(key)}.json`), undefined);
  }

  keys() {
    try {
      return fs.readdirSync(this.dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5));
    } catch {
      return [];
    }
  }
}

// ---------- incremental crawl cache ----------

/** Remembers each page's ETag, content hash and links, so the next run can skip what did not change. */
export class CrawlCache {
  constructor(key) {
    this.file = path.join(storageDir(), 'cache', `${assertId(key)}.jsonl`);
    this.map = new Map();
    this.lines = 0;
    this.stream = null;
  }

  async load() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    if (fs.existsSync(this.file)) {
      const rl = readline.createInterface({ input: fs.createReadStream(this.file), crlfDelay: Infinity });
      for await (const line of rl) {
        if (!line) continue;
        try {
          const [url, entry] = JSON.parse(line);
          this.map.set(url, entry);
          this.lines++;
        } catch {
          // skip a damaged line
        }
      }
    }
    this.stream = fs.createWriteStream(this.file, { flags: 'a' });
    return this;
  }

  get size() {
    return this.map.size;
  }

  get(url) {
    return this.map.get(url);
  }

  set(url, entry) {
    this.map.set(url, entry);
    this.stream.write(`${JSON.stringify([url, entry])}\n`);
    this.lines++;
  }

  async close() {
    if (this.stream) await new Promise((resolve) => this.stream.end(resolve));
    this.stream = null;
    // The file is append-only; rewrite it once old entries outnumber live ones.
    if (this.lines > this.map.size * 2 + 100) {
      const tmp = `${this.file}.tmp`;
      const out = fs.createWriteStream(tmp);
      for (const pair of this.map) out.write(`${JSON.stringify(pair)}\n`);
      await new Promise((resolve) => out.end(resolve));
      await fsp.rename(tmp, this.file);
    }
  }
}
