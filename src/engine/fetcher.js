// HTTP fast path. Keep-alive connection pools, compressed transfers, size caps, manual redirects,
// and a proxy when one is configured. This is what makes plain pages cost milliseconds, not seconds.

import { Agent, EnvHttpProxyAgent, ProxyAgent, request } from 'undici';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { assertPublicUrl, guardedLookup, blockPrivateByDefault } from './guard.js';

const gunzip = promisify(zlib.gunzip);
const inflate = promisify(zlib.inflate);
const inflateRaw = promisify(zlib.inflateRaw);
const brotliDecompress = promisify(zlib.brotliDecompress);

export const DEFAULT_USER_AGENT = 'Mozilla/5.0 (compatible; DanCrawlBot/0.1)';

const first = (v) => (Array.isArray(v) ? v[0] : v);

function isHtmlType(contentType) {
  return !contentType || /text\/html|application\/xhtml/i.test(contentType);
}

async function decompress(buf, encoding) {
  if (!encoding || !buf.length) return buf;
  const enc = String(encoding).toLowerCase().trim();
  if (enc === 'gzip' || enc === 'x-gzip') return gunzip(buf);
  if (enc === 'br') return brotliDecompress(buf);
  if (enc === 'deflate') return inflate(buf).catch(() => inflateRaw(buf));
  return buf;
}

function decodeBody(buf, contentType) {
  let charset = /charset=["']?([\w-]+)/i.exec(contentType || '')?.[1];
  if (!charset) {
    const head = buf.subarray(0, 2048).toString('latin1');
    charset = /<meta[^>]+charset=["']?\s*([\w-]+)/i.exec(head)?.[1];
  }
  if (!charset || /^utf-?8$/i.test(charset)) return buf.toString('utf8');
  try {
    return new TextDecoder(charset).decode(buf);
  } catch {
    return buf.toString('utf8');
  }
}

/** "Retry-After" as milliseconds (it can be seconds or an HTTP date). */
export function retryAfterMs(headers) {
  const raw = first(headers?.['retry-after']);
  if (!raw) return 0;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
}

const FATAL_CODES = new Set([
  'ENOTFOUND',
  'ERR_INVALID_URL',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'NO_BROWSER',
  'PRIVATE_ADDRESS',
]);

/** Network hiccups and timeouts are worth another try; bad hostnames and bad certificates are not. */
export function isRetryableError(err) {
  if (!err) return false;
  const code = err.code || err.cause?.code;
  if (code && FATAL_CODES.has(code)) return false;
  if (err.fatal) return false;
  return true;
}

export class Fetcher {
  constructor({
    userAgent = DEFAULT_USER_AGENT,
    timeoutMs = 20_000,
    maxBodyBytes = 8 * 1024 * 1024,
    proxyUrl,
    connectionsPerOrigin = 32,
    headers = {},
    blockPrivate = blockPrivateByDefault(),
  } = {}) {
    this.timeoutMs = timeoutMs;
    this.maxBodyBytes = maxBodyBytes;
    this.blockPrivate = Boolean(blockPrivate);
    const pool = {
      connections: connectionsPerOrigin,
      pipelining: 1,
      keepAliveTimeout: 15_000,
      keepAliveMaxTimeout: 60_000,
      connect: this.blockPrivate ? { timeout: 10_000, lookup: guardedLookup } : { timeout: 10_000 },
    };
    const env = process.env;
    if (proxyUrl) this.dispatcher = new ProxyAgent({ uri: proxyUrl, ...pool });
    else if (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy) this.dispatcher = new EnvHttpProxyAgent(pool);
    else this.dispatcher = new Agent(pool);

    this.baseHeaders = {
      'user-agent': userAgent,
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
      'accept-encoding': 'gzip, deflate, br',
    };
    for (const [k, v] of Object.entries(headers || {})) {
      // Host is always derived from the URL being fetched.
      if (k.toLowerCase() !== 'host') this.baseHeaders[k.toLowerCase()] = String(v);
    }
  }

  /**
   * GET a URL.
   * expect: 'html' skips the body of anything that is not an HTML page; 'any' returns whatever comes back.
   * Returns { url (after redirects), status, headers, contentType, isHtml, text, buffer, bytes, ms }.
   */
  async fetch(url, { headers, signal, expect = 'html', maxRedirects = 5 } = {}) {
    const started = performance.now();
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const startOrigin = new URL(url).origin;

    let current = url;
    let redirects = 0;
    for (;;) {
      // A fresh headers object for every request. The HTTP library's proxy agent writes a Host header
      // into the object it is given, so a shared object would send one site's Host to every other site.
      const reqHeaders = { ...this.baseHeaders, ...headers };
      delete reqHeaders.host;
      if (redirects > 0 && new URL(current).origin !== startOrigin) {
        // Credentials meant for one site must not follow a redirect to another.
        delete reqHeaders.authorization;
        delete reqHeaders.cookie;
      }
      if (this.blockPrivate) await assertPublicUrl(current); // checked again on every redirect hop
      const res = await request(current, {
        method: 'GET',
        headers: reqHeaders,
        dispatcher: this.dispatcher,
        signal: sig,
        headersTimeout: this.timeoutMs,
        bodyTimeout: this.timeoutMs,
      });
      const status = res.statusCode;
      const h = res.headers;

      const location = first(h.location);
      if (status >= 300 && status < 400 && status !== 304 && location) {
        await res.body.dump().catch(() => {});
        if (++redirects > maxRedirects) throw Object.assign(new Error(`Too many redirects (over ${maxRedirects})`), { fatal: true });
        const next = new URL(location, current);
        if (next.protocol !== 'http:' && next.protocol !== 'https:') {
          throw Object.assign(new Error(`Redirect to unsupported address ${next.protocol}`), { fatal: true });
        }
        current = next.href;
        continue;
      }

      const contentType = first(h['content-type']) || '';
      const out = {
        url: current,
        status,
        headers: h,
        contentType,
        redirected: redirects > 0,
        isHtml: false,
        text: '',
        buffer: null,
        bytes: 0,
        ms: 0,
      };

      const wanted = status < 400 && status !== 304 && (expect === 'any' || isHtmlType(contentType));
      if (!wanted) {
        await res.body.dump().catch(() => {});
        out.ms = performance.now() - started;
        return out;
      }

      const chunks = [];
      let size = 0;
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > this.maxBodyBytes) break; // leaving the loop closes the stream
        chunks.push(chunk);
      }
      out.bytes = size;
      let buf = Buffer.concat(chunks);
      try {
        buf = await decompress(buf, first(h['content-encoding']));
      } catch {
        // truncated or mislabelled compression: keep the raw bytes
      }
      out.buffer = buf;
      out.text = decodeBody(buf, contentType);
      out.isHtml = isHtmlType(contentType);
      out.ms = performance.now() - started;
      return out;
    }
  }

  async close() {
    await this.dispatcher.close().catch(() => {});
  }
}
