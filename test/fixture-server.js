// A small local website used by the tests and the benchmark. It has ordinary pages, a sitemap,
// a robots.txt with a private area, a redirect, a page that fails once, a JavaScript-only page,
// a product listing, and ETags so "nothing changed" can be tested.

import http from 'node:http';

const PARAGRAPH =
  'Sleep, movement and steady habits shape how the brain ages. This paragraph exists so each page has real text to extract and measure. ';

function pageHtml(n, total, base) {
  const links = [];
  for (const k of [n + 1, n + 2, n * 2, n * 3, n + 17]) if (k >= 1 && k <= total) links.push(`<li><a href="/page/${k}">Page ${k}</a></li>`);
  const filler = Array.from({ length: 12 }, (_, i) => `<p>${PARAGRAPH}Section ${i + 1} of page ${n}.</p>`).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Page ${n} | Fixture</title>
<meta name="description" content="Fixture page number ${n}">
<link rel="canonical" href="${base}/page/${n}">
<script type="application/ld+json">{"@type":"Article","headline":"Page ${n}"}</script></head>
<body><nav><a href="/">Home</a> <a href="/products">Products</a></nav>
<main><h1>Page ${n}</h1>${filler}
<h2>Related</h2><ul>${links.join('')}</ul>
<table><tr><th>Key</th><th>Value</th></tr><tr><td>number</td><td>${n}</td></tr></table>
<pre><code>const n = ${n};\n  indented();</code></pre></main>
<footer>Footer text that should not appear in the content.</footer>
<script>window.analytics = true;</script></body></html>`;
}

export function startFixture({ pages = 40, port = 0, latencyMs = 0 } = {}) {
  const hits = new Map();
  let flakyCalls = 0;
  let base = '';

  const server = http.createServer(async (req, res) => {
    if (latencyMs) await new Promise((resolve) => setTimeout(resolve, latencyMs));
    // Like a real server, refuse requests addressed to some other site.
    if (req.headers.host !== new URL(base).host) {
      res.writeHead(421, { 'content-type': 'text/plain' });
      return res.end('Misdirected request: wrong Host header');
    }
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    hits.set(path, (hits.get(path) || 0) + 1);
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
      res.end(body);
    };

    if (path === '/robots.txt') {
      return send(200, `User-agent: *\nDisallow: /private/\nAllow: /private/open\nSitemap: ${base}/sitemap.xml\n`, { 'content-type': 'text/plain' });
    }
    if (path === '/sitemap.xml') {
      const locs = Array.from({ length: pages }, (_, i) => `<url><loc>${base}/page/${i + 1}</loc></url>`).join('');
      return send(200, `<?xml version="1.0"?><urlset>${locs}</urlset>`, { 'content-type': 'application/xml' });
    }
    if (path === '/') {
      return send(
        200,
        `<!doctype html><html><head><title>Fixture home</title></head><body><main><h1>Fixture</h1>
<p>${PARAGRAPH.repeat(3)}</p>
<a href="/page/1">One</a> <a href="/page/1?utm_source=news#top">One again</a> <a href="/page/2">Two</a>
<a href="/private/secret">Private</a> <a href="/file.pdf">PDF</a> <a href="/redirect">Redirect</a>
<a href="/flaky">Flaky</a> <a href="/js">JS</a> <a href="/products">Products</a> <a href="/missing">Missing</a>
<a href="https://elsewhere.invalid/x">Offsite</a> <a href="mailto:a@b.c">Mail</a></main></body></html>`,
      );
    }
    const m = /^\/page\/(\d+)$/.exec(path);
    if (m && Number(m[1]) >= 1 && Number(m[1]) <= pages) {
      const etag = `"v1-${m[1]}"`;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { etag });
        return res.end();
      }
      return send(200, pageHtml(Number(m[1]), pages, base), { etag });
    }
    if (path === '/private/secret') return send(200, '<html><body><h1>Secret</h1></body></html>');
    if (path === '/file.pdf') return send(200, '%PDF-1.4 fake', { 'content-type': 'application/pdf' });
    if (path === '/redirect') {
      res.writeHead(302, { location: '/page/1' });
      return res.end();
    }
    if (path === '/flaky') {
      if (++flakyCalls === 1) return send(503, 'busy', { 'retry-after': '0' });
      return send(200, `<html><head><title>Flaky</title></head><body><main><h1>Flaky page</h1><p>${PARAGRAPH.repeat(3)} recovered.</p></main></body></html>`);
    }
    if (path === '/js') {
      return send(
        200,
        `<!doctype html><html><head><title>JS page</title></head><body><div id="root"></div>
<script>document.getElementById('root').innerHTML = '<h1>Rendered by JavaScript</h1><p class="loaded">' + ${JSON.stringify(PARAGRAPH)}.repeat(4) + '</p><a href="/page/3">Three</a>';</script>
</body></html>`,
      );
    }
    if (path === '/products') {
      const items = Array.from({ length: 5 }, (_, i) => `<div class="product"><a class="name" href="/page/${i + 1}">Product ${i + 1}</a><span class="price">$${(i + 1) * 10}.50</span><img src="/img/${i + 1}.png"></div>`).join('');
      return send(200, `<html><head><title>Products</title></head><body><main><h1>Products</h1><p>${PARAGRAPH.repeat(2)}</p>${items}</main></body></html>`);
    }
    return send(404, '<html><body>Not found</body></html>');
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve({ url: base, hits, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

// Run directly (node test/fixture-server.js 2000) to serve a site for the benchmark.
if (process.argv[1] && process.argv[1].endsWith('fixture-server.js')) {
  const fixture = await startFixture({ pages: Number(process.argv[2]) || 2000, port: Number(process.argv[3]) || 0 });
  if (process.send) process.send({ url: fixture.url });
  else console.log(fixture.url);
}
