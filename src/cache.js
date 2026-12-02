import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

// Fetched pages, newest last. Lives in memory; also on disk when DANCRAWL_CACHE_DIR is set.
const MAX_ENTRIES = 300;
const MAX_CHARS = 96 * 1024 * 1024;
const memory = new Map();
let storedChars = 0;

const sizeOf = ({ page }) => {
  let size = (page.body?.length || 0) + (page.pdf?.markdown.length || 0) + 500;
  for (const view of Object.values(page.views || {})) size += view.markdown.length + view.html.length;
  return size;
};
const cacheDir = () => process.env.DANCRAWL_CACHE_DIR || '';
const fileFor = (key) => path.join(cacheDir(), `${createHash('sha256').update(key).digest('hex').slice(0, 40)}.json`);

function remember(key, entry) {
  const previous = memory.get(key);
  if (previous) storedChars -= previous.size;
  memory.delete(key);
  entry.size = sizeOf(entry);
  memory.set(key, entry);
  storedChars += entry.size;
  for (const [oldKey, oldEntry] of memory) {
    if (memory.size <= MAX_ENTRIES && storedChars <= MAX_CHARS) break;
    if (oldKey === key) break;
    memory.delete(oldKey);
    storedChars -= oldEntry.size;
  }
}

/**
 * A page fetched no longer than `maxAge` milliseconds ago, or null.
 * @returns {Promise<{at: number, page: object} | null>}
 */
export async function readCache(key, maxAge) {
  if (!(maxAge > 0)) return null;
  let entry = memory.get(key);
  if (!entry && cacheDir()) {
    try {
      const stored = JSON.parse(await fs.readFile(fileFor(key), 'utf8'));
      if (stored.key === key) {
        entry = { at: stored.at, page: stored.page };
        remember(key, entry);
      }
    } catch {
      // not cached, or unreadable: fetch it live
    }
  }
  if (!entry || Date.now() - entry.at > maxAge) return null;
  remember(key, entry); // most recently used
  return entry;
}

export async function writeCache(key, page) {
  const entry = { at: Date.now(), page };
  remember(key, entry);
  if (!cacheDir()) return;
  try {
    await fs.mkdir(cacheDir(), { recursive: true });
    await fs.writeFile(fileFor(key), JSON.stringify({ key, at: entry.at, page }));
  } catch {
    // a cache that cannot be written is only a slower cache
  }
}

export function clearCache() {
  memory.clear();
  storedChars = 0;
}
