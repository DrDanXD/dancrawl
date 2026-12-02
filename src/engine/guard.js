// Network guard. When Dan Crawl is driven by an AI assistant or exposed on the internet, a page (or a
// person) could ask it to fetch addresses that only this machine can reach: localhost, the home or
// office network, cloud metadata endpoints. With the guard on, those requests are refused.

import dns from 'node:dns';
import net from 'node:net';

const blocked = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
]) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) blocked.addSubnet(address, prefix, 'ipv6');

/** True for loopback, private, link-local, carrier-NAT, multicast and other non-public addresses. */
export function isPrivateAddress(ip) {
  const family = net.isIP(ip);
  if (!family) return true; // not an IP address at all: do not trust it
  return blocked.check(ip, family === 6 ? 'ipv6' : 'ipv4'); // IPv4-mapped IPv6 is checked against the IPv4 rules
}

function privateError(host) {
  return Object.assign(
    new Error(`${host} is a private or local network address, and this Dan Crawl is set not to fetch those. Set DANCRAWL_ALLOW_PRIVATE=1 to allow it.`),
    { code: 'PRIVATE_ADDRESS', fatal: true },
  );
}

const cache = new Map();

/** Throw unless the URL's host is a public address. DNS answers are remembered for a minute. */
export async function assertPublicUrl(urlStr) {
  const host = new URL(urlStr).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIP(host)) {
    if (isPrivateAddress(host)) throw privateError(host);
    return;
  }
  if (host === 'localhost' || /\.(localhost|local|internal|lan|home|corp)$/.test(host)) throw privateError(host);
  const hit = cache.get(host);
  if (hit && Date.now() - hit.at < 60_000) {
    if (hit.bad) throw privateError(host);
    return;
  }
  let addresses;
  try {
    addresses = await dns.promises.lookup(host, { all: true });
  } catch {
    return; // cannot resolve here (for example behind a proxy that resolves names): the request itself will report it
  }
  const bad = addresses.some((a) => isPrivateAddress(a.address));
  if (cache.size > 5000) cache.clear();
  cache.set(host, { at: Date.now(), bad });
  if (bad) throw privateError(host);
}

export async function isPublicUrl(urlStr) {
  if (!/^https?:/i.test(urlStr)) return true; // data:, blob:, about: never leave the browser
  try {
    await assertPublicUrl(urlStr);
    return true;
  } catch {
    return false;
  }
}

/**
 * A DNS lookup for sockets that refuses private answers at the moment of connecting, so a name
 * cannot pass the check above and then resolve somewhere else a moment later.
 */
export function guardedLookup(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return callback(err);
    const list = Array.isArray(address) ? address : [{ address }];
    if (list.some((a) => isPrivateAddress(a.address))) return callback(privateError(hostname));
    return callback(null, address, family);
  });
}

/** Whether the guard is on by default for this process. */
export function blockPrivateByDefault() {
  return process.env.DANCRAWL_BLOCK_PRIVATE === '1' && process.env.DANCRAWL_ALLOW_PRIVATE !== '1';
}
