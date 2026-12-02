// Engine tests. They run against the local fixture site, so they need no internet.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { startFixture } from './fixture-server.js';
import { Crawler, scrapeOne } from '../src/engine/crawler.js';
import { normalizeUrl, compilePattern, registrableDomain, hasSkippedExtension } from '../src/engine/url.js';
import { parseRobots } from '../src/engine/robots.js';
import { parseHtml, extractPage, extractLinks, looksJsRendered } from '../src/engine/extract.js';

let fx;
before(async () => {
  fx = await startFixture({ pages: 30 });
});
after(() => fx.close());

async function crawl(options) {
  const rows = [];
  const failed = [];
  const skipped = [];
  const crawler = new Crawler({ startUrls: [fx.url], onPage: (r) => rows.push(...r), ...options });
  crawler.on('failed', (f) => failed.push(f));
  crawler.on('skipped', (s) => skipped.push(s));
  const stats = await crawler.run();
  return { rows, failed, skipped, stats, crawler };
}

test('normalizeUrl makes one page one URL', () => {
  assert.equal(normalizeUrl('HTTPS://Example.com:443/a?b=2&a=1&utm_source=x#top'), 'https://example.com/a?a=1&b=2');
  assert.equal(normalizeUrl('/x/../y', 'https://site.test/a/'), 'https://site.test/y');
  assert.equal(normalizeUrl('mailto:a@b.c'), null);
  assert.equal(normalizeUrl('javascript:void(0)'), null);
  assert.equal(normalizeUrl('https://user:pw@site.test/'), 'https://site.test/');
});

test('patterns: globs, anchored globs and regex', () => {
  assert.ok(compilePattern('/blog/**').test('https://s.test/blog/2026/post'));
  assert.ok(!compilePattern('/blog/*').test('https://s.test/news/x'));
  assert.ok(compilePattern('https://s.test/a/*').test('https://s.test/a/b'));
  assert.ok(!compilePattern('https://s.test/a/*').test('https://s.test/a/b/c'));
  assert.ok(compilePattern('/page-\\d+/').test('https://s.test/page-12'));
  assert.ok(compilePattern('/search?q=').test('https://s.test/search?q=1'));
});

test('domain and extension helpers', () => {
  assert.equal(registrableDomain('blog.site.co.uk'), 'site.co.uk');
  assert.equal(registrableDomain('a.b.example.com'), 'example.com');
  assert.ok(hasSkippedExtension('https://s.test/file.PDF?x=1'));
  assert.ok(!hasSkippedExtension('https://s.test/page.html'));
});

test('robots.txt: longest rule wins, own group beats *', () => {
  const r = parseRobots('User-agent: *\nDisallow: /private/\nAllow: /private/open\nCrawl-delay: 2\nSitemap: https://s.test/sm.xml\n\nUser-agent: dancrawlbot\nDisallow: /only-us$', 'dancrawlbot');
  assert.equal(r.isAllowed('https://s.test/private/x'), true, 'our own group has no /private rule');
  assert.equal(r.isAllowed('https://s.test/only-us'), false);
  assert.equal(r.isAllowed('https://s.test/only-us/deeper'), true);
  assert.deepEqual(r.sitemaps, ['https://s.test/sm.xml']);
  const star = parseRobots('User-agent: *\nDisallow: /private/\nAllow: /private/open\nCrawl-delay: 2', 'otherbot');
  assert.equal(star.isAllowed('https://s.test/private/x'), false);
  assert.equal(star.isAllowed('https://s.test/private/open/page'), true);
  assert.equal(star.crawlDelay, 2);
});

test('extraction: metadata, markdown, fields and items', () => {
  const html = `<html lang="en"><head><title> Shop </title><meta name="description" content=" Good things "><base href="https://cdn.test/base/"></head>
    <body><nav><a href="/menu">Menu</a></nav><main><h1>Shop</h1><p>${'Words here. '.repeat(30)}</p>
    <div class="card"><h3>One</h3><a href="one.html">go</a><span class="p">$1,299.50</span></div>
    <div class="card"><h3>Two</h3><a href="/two">go</a><span class="p">$5</span></div></main><script>var x = "<b>not content</b>"</script></body></html>`;
  const $ = parseHtml(html);
  const links = extractLinks($, 'https://s.test/shop');
  // <base href> moves every relative link, including root-relative ones, onto the base host.
  assert.deepEqual(links, ['https://cdn.test/menu', 'https://cdn.test/base/one.html', 'https://cdn.test/two']);
  const { record, rows } = extractPage($, {
    url: 'https://s.test/shop',
    formats: ['markdown', 'text'],
    fields: { heading: 'h1', prices: { selector: '.p', all: true, type: 'number' }, missing: '.nope' },
    items: { selector: '.card', fields: { name: 'h3', link: 'a@href', price: { selector: '.p', type: 'number' } } },
  });
  assert.equal(record.title, 'Shop');
  assert.equal(record.description, 'Good things');
  assert.equal(record.lang, 'en');
  assert.equal(record.heading, 'Shop');
  assert.deepEqual(record.prices, [1299.5, 5]);
  assert.equal(record.missing, null);
  assert.ok(record.markdown.startsWith('# Shop'));
  assert.ok(!record.markdown.includes('Menu'), 'navigation is not content');
  assert.ok(!record.markdown.includes('not content'), 'scripts are not content');
  assert.deepEqual(rows, [
    { name: 'One', link: 'https://cdn.test/base/one.html', price: 1299.5 },
    { name: 'Two', link: 'https://cdn.test/two', price: 5 },
  ]);
});

test('JavaScript shell detection', () => {
  assert.equal(looksJsRendered('<html><body><div id="root"></div><script src="app.js"></script></body></html>'), true);
  assert.equal(looksJsRendered(`<html><body><p>${'Real text. '.repeat(40)}</p><script>track()</script></body></html>`), false);
  assert.equal(looksJsRendered('<html><body><p>Short page, no scripts.</p></body></html>'), false);
});

test('crawl: finds every page once, respects robots, retries, skips non-pages', async () => {
  fx.hits.clear();
  const { rows, failed, skipped, stats } = await crawl({ mode: 'http', maxPages: 500 });
  const paths = rows.map((r) => new URL(r.url).pathname).sort();
  for (let n = 1; n <= 30; n++) assert.ok(paths.includes(`/page/${n}`), `page ${n} missing`);
  assert.equal(new Set(paths).size, paths.length, 'no page is stored twice');
  assert.equal(fx.hits.get('/private/secret'), undefined, 'robots.txt was respected');
  assert.equal(fx.hits.get('/file.pdf'), undefined, 'files are not fetched as pages');
  assert.ok(skipped.some((s) => s.reason.includes('robots')));
  assert.equal(fx.hits.get('/flaky'), 2, 'a 503 is retried once and then succeeds');
  assert.ok(paths.includes('/flaky'));
  assert.deepEqual(failed.map((f) => new URL(f.url).pathname), ['/missing']);
  assert.equal(failed[0].status, 404);
  assert.equal(stats.pagesFailed, 1);
  assert.equal(stats.robotsBlocked, 1);
  assert.equal(stats.browserPages, 0);
  const page = rows.find((r) => r.url.endsWith('/page/7'));
  assert.equal(page.title, 'Page 7 | Fixture');
  assert.ok(page.markdown.includes('| number | 7 |'));
  assert.ok(!page.markdown.includes('Footer text'));
});

test('crawl: maxPages is a hard budget', async () => {
  const { rows, stats } = await crawl({ mode: 'http', maxPages: 7 });
  assert.equal(rows.length, 7);
  assert.equal(stats.pagesDone, 7);
});

test('crawl: include/exclude and no-follow', async () => {
  const only = await crawl({ mode: 'http', useSitemap: false, include: ['/page/'], exclude: ['/\\/page\\/1\\d$/'] });
  assert.ok(only.rows.length > 5);
  assert.ok(only.rows.every((r) => r.depth === 0 || r.url.includes('/page/')));
  assert.ok(!only.rows.some((r) => /\/page\/1\d$/.test(r.url)), 'pages 10-19 are excluded');
  const single = await crawl({ mode: 'http', crawl: false });
  assert.equal(single.rows.length, 1);
  assert.equal(new URL(single.rows[0].url).pathname, '/');
});

test('crawl: scope "path" stays under the start path', async () => {
  const { rows } = await crawl({ mode: 'http', startUrls: [`${fx.url}/page/1`], scope: 'path', useSitemap: false, maxPages: 50 });
  assert.ok(rows.length > 1);
  assert.ok(rows.every((r) => new URL(r.url).pathname.startsWith('/page/1')));
});

test('items: one row per product, with the page it came from', async () => {
  const { rows, stats } = await crawl({
    mode: 'http',
    startUrls: [`${fx.url}/products`],
    crawl: false,
    formats: [],
    items: { selector: '.product', fields: { name: '.name', link: '.name@href', price: { selector: '.price', type: 'number' }, image: 'img@src' } },
  });
  assert.equal(rows.length, 5);
  assert.equal(stats.pagesDone, 1);
  assert.equal(stats.items, 5);
  assert.deepEqual(rows[1], { name: 'Product 2', link: `${fx.url}/page/2`, price: 20.5, image: `${fx.url}/img/2.png`, pageUrl: `${fx.url}/products` });
});

test('incremental: second run downloads nothing that did not change', async () => {
  const store = new Map();
  const cache = { get: (u) => store.get(u), set: (u, e) => store.set(u, e) };
  const firstRun = await crawl({ mode: 'http', maxPages: 500, cache });
  assert.ok(firstRun.rows.length >= 33);
  assert.ok(firstRun.rows.every((r) => r.change === 'new'));
  const secondRun = await crawl({ mode: 'http', maxPages: 500, cache });
  assert.equal(secondRun.rows.length, 0, 'nothing new, so nothing is returned');
  assert.equal(secondRun.stats.unchanged, firstRun.stats.pagesDone);
  assert.ok(secondRun.stats.bytes < firstRun.stats.bytes / 4, '304 responses mean far fewer bytes');
});

test('several sites in one run: each gets a fair share, and unused share is not wasted', async () => {
  const slow = await startFixture({ pages: 30, latencyMs: 40 });
  const tiny = await startFixture({ pages: 2 });
  try {
    const count = (rows, site) => rows.filter((r) => r.url.startsWith(site.url)).length;
    // A fast site and a slow site share 20 pages: 10 each, even though the fast one could take them all.
    const fair = await crawl({ mode: 'http', startUrls: [fx.url, slow.url], maxPages: 20 });
    assert.equal(fair.rows.length, 20);
    assert.equal(count(fair.rows, fx), 10);
    assert.equal(count(fair.rows, slow), 10);
    // A big site and a tiny site share 30 pages: the tiny one has only a few, so the big one uses the rest.
    const spill = await crawl({ mode: 'http', startUrls: [fx.url, tiny.url], maxPages: 30 });
    assert.equal(spill.rows.length, 30);
    assert.ok(count(spill.rows, tiny) >= 5 && count(spill.rows, tiny) < 15);
    assert.equal(count(spill.rows, fx), 30 - count(spill.rows, tiny));
  } finally {
    await slow.close();
    await tiny.close();
  }
});

test('through a proxy, every site gets its own Host header', async () => {
  // A minimal forwarding proxy: plain requests are relayed, CONNECT requests are tunnelled.
  let relayed = 0;
  const proxy = http.createServer((req, res) => {
    relayed++;
    const target = new URL(req.url);
    const upstream = http.request({ host: target.hostname, port: target.port, path: target.pathname + target.search, method: req.method, headers: req.headers }, (up) => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => res.writeHead(502).end());
    req.pipe(upstream);
  });
  proxy.on('connect', (req, socket) => {
    relayed++;
    const [host, port] = req.url.split(':');
    const upstream = net.connect(Number(port), host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const other = await startFixture({ pages: 10 });
  try {
    const { rows, failed } = await crawl({
      mode: 'http',
      startUrls: [fx.url, other.url],
      maxPages: 12,
      proxyUrl: `http://127.0.0.1:${proxy.address().port}`,
    });
    assert.deepEqual(failed, []);
    assert.ok(relayed > 0, 'traffic really went through the proxy');
    assert.equal(rows.filter((r) => r.url.startsWith(fx.url)).length, 6);
    assert.equal(rows.filter((r) => r.url.startsWith(other.url)).length, 6);
  } finally {
    await other.close();
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
  }
});

test('redirects resolve to the final page and are stored once', async () => {
  const { rows } = await crawl({ mode: 'http', startUrls: [`${fx.url}/redirect`], crawl: false });
  assert.equal(rows.length, 1);
  assert.equal(new URL(rows[0].url).pathname, '/page/1');
  assert.equal(new URL(rows[0].requestedUrl).pathname, '/redirect');
});

test('abort stops a crawl early and still resolves', async () => {
  const rows = [];
  const crawler = new Crawler({ startUrls: [fx.url], mode: 'http', maxPages: 500, concurrency: 1, delayMs: 50, onPage: (r) => rows.push(...r) });
  setTimeout(() => crawler.abort(), 200);
  const stats = await crawler.run();
  assert.equal(stats.aborted, true);
  assert.ok(rows.length < 30);
});

test('auto mode: the browser is used only for the page that needs JavaScript', async (t) => {
  const { rows, stats } = await crawl({ mode: 'auto', maxPages: 500 });
  if (stats.browserPages === 0) return t.skip('no browser on this machine (run: npx playwright install chromium)');
  const js = rows.find((r) => r.url.endsWith('/js'));
  assert.equal(js.loadedVia, 'browser');
  assert.ok(js.markdown.includes('Rendered by JavaScript'));
  assert.equal(stats.browserPages, 1, 'every other page stayed on fast HTTP');
  assert.ok(stats.httpPages >= 32);
  return undefined;
});

test('scrapeOne returns a single record and reports failures', async () => {
  const page = await scrapeOne(`${fx.url}/page/3`, { mode: 'http', formats: ['markdown', 'links', 'jsonLd'] });
  assert.equal(page.title, 'Page 3 | Fixture');
  assert.equal(page.jsonLd[0].headline, 'Page 3');
  assert.ok(page.links.includes(`${fx.url}/page/4`));
  await assert.rejects(scrapeOne(`${fx.url}/missing`, { mode: 'http', maxRetries: 0 }), /HTTP 404/);
  await assert.rejects(scrapeOne(`${fx.url}/private/secret`, { mode: 'http' }), /robots/);
});

test('bad options fail fast with a clear message', async () => {
  assert.throws(() => new Crawler({ mode: 'warp' }), /Unknown mode/);
  assert.throws(() => new Crawler({ scope: 'galaxy' }), /Unknown scope/);
  await assert.rejects(new Crawler({ startUrls: ['mailto:x@y.z'] }).run(), /No valid start URLs/);
});
