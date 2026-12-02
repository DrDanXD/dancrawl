import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';

/** The user agent of the Chromium that is installed, so plain fetches and the browser say the same thing. */
function browserUserAgent() {
  let major = '131';
  try {
    const require = createRequire(import.meta.url);
    const manifest = path.join(path.dirname(require.resolve('playwright-core/package.json')), 'browsers.json');
    const chromium = JSON.parse(fs.readFileSync(manifest, 'utf8')).browsers.find((browser) => browser.name === 'chromium');
    major = String(chromium.browserVersion).split('.')[0] || major;
  } catch {
    // keep the fallback version
  }
  const platform =
    process.platform === 'darwin'
      ? 'Macintosh; Intel Mac OS X 10_15_7'
      : process.platform === 'win32'
        ? 'Windows NT 10.0; Win64; x64'
        : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

export const USER_AGENT = process.env.DANCRAWL_USER_AGENT || browserUserAgent();

// Name matched against robots.txt rules.
export const BOT_NAME = 'dancrawl';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Errors caused by bad input, so the HTTP API can answer 400 instead of 500. */
export class InputError extends Error {
  status = 400;
}

/** Parse user input into an http(s) URL. "example.com/page" is read as https. */
export function toUrl(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new InputError('A URL is required');
  let url;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new InputError(`Not a valid URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new InputError(`Only http and https URLs are supported: ${raw}`);
  }
  return url;
}

/** Absolute http(s) URL without the #fragment, or null if it is not one. */
export function normalizeUrl(input, base) {
  try {
    const url = new URL(input, base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

/** Run at most `max` async jobs at once. */
export function limiter(max) {
  let active = 0;
  const waiting = [];
  const next = () => {
    if (active >= max || waiting.length === 0) return;
    active++;
    const { job, resolve, reject } = waiting.shift();
    job()
      .then(resolve, reject)
      .finally(() => {
        active--;
        next();
      });
  };
  return (job) =>
    new Promise((resolve, reject) => {
      waiting.push({ job, resolve, reject });
      next();
    });
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith('::ffff:')) {
    const mapped = v6.slice(7);
    return net.isIPv4(mapped) ? isPrivateIp(mapped) : true;
  }
  return v6 === '::' || v6 === '::1' || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
}

const hostChecks = new Map();

async function checkHost(host) {
  if (host === 'localhost' || /\.(localhost|local|internal)$/.test(host)) return false;
  if (net.isIP(host)) return !isPrivateIp(host);
  try {
    const addresses = await dns.lookup(host, { all: true });
    return !addresses.some((entry) => isPrivateIp(entry.address));
  } catch {
    // Not resolvable from here (for example when an outbound proxy resolves
    // names). The request itself will fail if the host does not exist.
    return true;
  }
}

/**
 * Throws when a URL points at this machine or a private network. Used by the
 * HTTP API and MCP server so a caller cannot make them read internal services.
 */
export async function assertPublicUrl(url) {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (hostChecks.size > 2000) hostChecks.clear();
  if (!hostChecks.has(host)) hostChecks.set(host, checkHost(host));
  if (!(await hostChecks.get(host))) {
    throw new InputError(`Refusing to fetch a private or local address: ${host}`);
  }
}
