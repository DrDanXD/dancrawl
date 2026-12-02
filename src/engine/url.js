// URL helpers: normalization (so one page is fetched once), scope checks, and pattern matching.

const TRACKING_PARAM =
  /^(utm_\w+|fbclid|gclid|gclsrc|dclid|gbraid|wbraid|msclkid|mc_cid|mc_eid|igshid|yclid|_hsenc|_hsmi|__hssc|__hstc|__hsfp|ref_src|s_kwcid|vero_id|_openstat)$/i;

const SKIP_EXTENSION =
  /\.(?:jpe?g|png|gif|webp|avif|svg|ico|bmp|tiff?|css|js|mjs|map|json|xml|rss|atom|pdf|zip|gz|tgz|bz2|7z|rar|tar|dmg|exe|msi|apk|iso|mp[34]|m4[av]|mov|avi|wmv|flv|webm|ogg|wav|flac|woff2?|ttf|eot|otf|docx?|xlsx?|pptx?|csv|epub|mobi)$/i;

/**
 * Turn any href into one canonical absolute URL, or null if it is not a web page link.
 * Drops the #fragment, credentials and tracking params, and sorts the query string,
 * so /a?b=1&a=2 and /a?a=2&b=1#top count as the same page.
 */
export function normalizeUrl(input, base) {
  let u;
  try {
    u = new URL(String(input).trim(), base);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  u.hash = '';
  u.username = '';
  u.password = '';
  if (u.search.length > 1) {
    const kept = [];
    for (const [k, v] of u.searchParams) if (!TRACKING_PARAM.test(k)) kept.push([k, v]);
    kept.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const qs = new URLSearchParams(kept).toString();
    u.search = qs ? `?${qs}` : '';
  } else {
    u.search = '';
  }
  return u.href;
}

/** Links to images, archives, media and so on are never worth a page fetch. */
export function hasSkippedExtension(urlStr) {
  const q = urlStr.indexOf('?');
  return SKIP_EXTENSION.test(q === -1 ? urlStr : urlStr.slice(0, q));
}

/** Hostname without a leading "www." so www.site.com and site.com are one site. */
export function hostKey(hostname) {
  return hostname.startsWith('www.') ? hostname.slice(4) : hostname;
}

const SECOND_LEVEL = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'or', 'ne', 'go']);

/**
 * Approximate registrable domain (blog.site.co.uk -> site.co.uk).
 * This is a heuristic, not the full public-suffix list; it is only used for scope: "domain".
 */
export function registrableDomain(hostname) {
  if (/^[\d.]+$/.test(hostname) || hostname.includes(':')) return hostname;
  const parts = hostname.split('.');
  if (parts.length <= 2) return hostname;
  const tld = parts[parts.length - 1];
  const sld = parts[parts.length - 2];
  if (tld.length === 2 && SECOND_LEVEL.has(sld)) return parts.slice(-3).join('.');
  return parts.slice(-2).join('.');
}

/**
 * Compile an include/exclude pattern.
 *   "/regex/flags"            -> regular expression
 *   "https://site.com/blog/**" -> glob that must match the whole URL
 *   "/blog/" or "/tag/*"      -> glob that may match anywhere in the URL
 * In globs, * matches within one path segment and ** matches anything.
 */
export function compilePattern(pattern) {
  if (pattern instanceof RegExp) return new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''));
  const s = String(pattern).trim();
  const rx = /^\/(.+)\/([a-z]*)$/.exec(s);
  if (rx && !s.startsWith('//')) {
    try {
      return new RegExp(rx[1], rx[2].replace(/[gy]/g, ''));
    } catch {
      // fall through and treat it as a glob
    }
  }
  const body = s
    .replace(/[.+^${}()|[\]\\?]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '.*');
  return /^https?:/i.test(s) ? new RegExp(`^${body}$`, 'i') : new RegExp(body, 'i');
}
