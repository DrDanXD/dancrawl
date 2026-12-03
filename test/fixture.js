import http from 'node:http';

const filler = (topic) =>
  `<p>${`This paragraph about ${topic} is long enough to count as real content for the extractor. `.repeat(4)}</p>`;

const page = (title, body, head = '') =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>${head}</head><body>${body}</body></html>`;

const pages = {
  '/': () =>
    page(
      'Fixture Home',
      `<header><nav><a href="/">Home</a> <a href="/semantic">SITE NAV LINK</a></nav></header>
       <main><h1>Fixture Home</h1>${filler('the home page')}
         <ul><li><a href="/article">Article</a></li><li><a href="/app">App</a></li>
         <li><a href="/tables">Tables</a></li><li><a href="/private/secret">Secret</a></li>
         <li><a href="/file.pdf">A PDF</a></li><li><a href="/missing">Broken</a></li>
         <li><a href="https://example.org/elsewhere">Other site</a></li></ul></main>
       <footer>SITE FOOTER TEXT</footer>`,
    ),

  // No semantic tags at all: plain divs, a sidebar marked only by its class.
  '/article': () =>
    page(
      'Plain Article | Fixture',
      `<div class="top"><a href="/">Home</a></div>
       <div class="sidebar">SIDEBAR PROMO TEXT <a href="/app">app</a></div>
       <div class="post"><h1>Plain Article</h1>
         <p>Written by <span class="author" itemprop="author">Jane Roe</span></p>
         ${filler('rivers')}<h2>Second Section</h2>${filler('mountains')}
         <p>Read the <a href="/semantic" title="Semantic page">semantic page</a> next.</p></div>
       <script>console.log("tracking")</script>`,
    ),

  '/semantic': () =>
    page(
      'Semantic Page',
      `<header><nav><a href="/">SITE NAV LINK</a></nav></header>
       <main><article><header><h1>Semantic Title</h1><p>By Sam Poe</p></header>
         <h2>History</h2>${filler('history')}<h2>Techniques</h2>${filler('techniques')}
         <h3>Parsing</h3>${filler('parsing')}
         <ul><li>First item</li><li>Second item</li></ul>
         <a href="#anchor"><svg></svg></a>
         <ul class="langs"><li><a hreflang="de" href="https://de.example.org/page">Deutsch</a></li><li><a hreflang="fr" href="https://fr.example.org/page">Français</a></li>
           <li><a hreflang="es" href="https://es.example.org/page">Español</a></li><li><a hreflang="it" href="https://it.example.org/page">Italiano</a></li>
           <li><a hreflang="pt" href="https://pt.example.org/page">Português</a></li></ul>
       </article></main>
       <footer>SITE FOOTER TEXT</footer>`,
    ),

  // Content exists only after JavaScript runs.
  '/app': () =>
    page(
      'JS App',
      `<div id="root"></div>
       <script>
         document.getElementById('root').innerHTML =
           '<main><h1>Rendered by JavaScript</h1><p>' + 'Client side content that a plain fetch never sees. '.repeat(6) + '</p></main>';
       </script>`,
    ),

  '/tables': () =>
    page(
      'Tables',
      `<main><h1>Tables</h1>${filler('tables')}
       <table><tr><td>Name</td><td>Height</td></tr><tr><td>Burj Khalifa</td><td>828</td></tr><tr><td>Shanghai Tower</td><td>632</td></tr></table>
       <table role="presentation"><tr><td>LAYOUT CELL ONE</td><td>LAYOUT CELL TWO</td></tr></table></main>`,
    ),

  // The content arrives 1.5 seconds after load, from a timer.
  '/late': () =>
    page(
      'Late App',
      `<div id="box"><p>Loading</p></div>
       <script>
         setTimeout(function () {
           document.getElementById('box').innerHTML =
             '<main><h1>Arrived Late</h1><p>' + 'Content drawn by a timer well after the page loaded. '.repeat(6) + '</p></main>';
         }, 1500);
       </script>`,
    ),

  // The content arrives from an API call.
  '/fetch-app': () =>
    page(
      'Fetch App',
      `<div id="root"></div>
       <script>
         fetch('/api/items').then((r) => r.json()).then((items) => {
           document.getElementById('root').innerHTML =
             '<main><h1>Loaded From API</h1><ul>' + items.map((item) => '<li>' + item + ' is an item that came from the API response</li>').join('') + '</ul></main>';
         });
       </script>`,
    ),

  // Needs the session cookie its own document response sets.
  '/cookie-app': () =>
    page(
      'Cookie App',
      `<div id="root"></div>
       <script>
         fetch('/api/session').then((r) => r.text()).then((text) => {
           document.getElementById('root').innerHTML = '<main><h1>' + text + '</h1><p>' + 'Session content body. '.repeat(15) + '</p></main>';
         });
       </script>`,
    ),

  // A page with almost no text and a timer loop that never ends: must not make us wait forever.
  '/polling': () =>
    page(
      'Polling',
      `<main><p>Short page.</p></main>
       <script>(function tick() { window.ticks = (window.ticks || 0) + 1; setTimeout(tick, 400); })();</script>`,
    ),

  '/noisy': () =>
    page(
      'Noisy Page',
      `<main><h1 id="top">Noisy Page</h1>${filler('noise')}
       <p>See the <a href="#notes">footnote[1]</a>, the <a href="/article?utm_source=news&utm_medium=email&id=7">tracked link</a>
          and <a href="javascript:void(0)">a fake button</a>.</p>
       <p><img src="/pic.png?utm_campaign=x" alt="A picture"> <a href="/app"><img src="/icon.png" alt="icon link"></a></p>
       <h2 id="notes">Notes</h2><p>The note.</p></main>`,
    ),

  '/shop': () =>
    page(
      'Shop',
      `<main><h1>Shop</h1>${filler('the shop')}
         <div class="product"><h3>Alpha</h3><span class="price">$19.99</span> <a href="/shop/alpha">details</a></div>
         <div class="product"><h3>Beta</h3><span class="price">$1,250.00</span> <a href="/shop/beta">details</a></div></main>`,
      '<script type="application/ld+json">{"@type":"Store","name":"Fixture Shop"}</script>',
    ),

  '/private/secret': () => page('Secret', `<main><h1>Secret</h1>${filler('secrets')}</main>`),
  '/only-in-sitemap': () => page('Sitemap Only', `<main><h1>Sitemap Only</h1>${filler('sitemaps')}</main>`),
};

/** Local website used by the tests. */
export function startFixture({ pdf } = {}) {
  const hits = [];
  const server = http.createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://fixture');
    const origin = `http://127.0.0.1:${server.address().port}`;
    hits.push(pathname);
    const send = (status, type, body, headers = {}) => {
      response.writeHead(status, { 'content-type': type, ...headers });
      response.end(body);
    };

    if (pathname === '/cookie-app') return send(200, 'text/html; charset=utf-8', pages[pathname](), { 'set-cookie': 'session=abc; Path=/' });
    if (pathname === '/api/session') {
      return send(200, 'text/plain', /session=abc/.test(request.headers.cookie || '') ? 'Signed In' : 'No Cookie');
    }
    if (pages[pathname]) return send(200, 'text/html; charset=utf-8', pages[pathname]());
    if (pathname === '/robots.txt') {
      return send(200, 'text/plain', `User-agent: *\nDisallow: /private/\nSitemap: ${origin}/sitemap.xml\n`);
    }
    if (pathname === '/sitemap.xml') {
      const locs = ['/', '/article', '/only-in-sitemap?a=1&amp;b=2'].map((path) => `<url><loc>${origin}${path}</loc></url>`);
      return send(200, 'application/xml', `<?xml version="1.0"?><urlset>${locs.join('')}</urlset>`);
    }
    if (pathname === '/redirect') return send(302, 'text/plain', '', { location: '/article' });
    if (pathname === '/slow-down') return send(429, 'text/html', page('Error', '<main><h1>Error</h1><p>We suspect this request is automated.</p></main><script>1</script>'));
    if (pathname === '/latin1') {
      return send(200, 'text/html; charset=iso-8859-1', Buffer.from(page('Latin', `<main><h1>Caf\xe9 cr\xe8me</h1>${filler('coffee')}</main>`), 'latin1'));
    }
    if (pathname === '/data.json') return send(200, 'application/json', '{"hello":"world"}');
    if (pathname === '/file.pdf') return send(200, 'application/pdf', '%PDF-1.4');
    if (pathname === '/paper.pdf' && pdf) return send(200, 'application/pdf', pdf);
    if (pathname === '/archive.zip') return send(200, 'application/zip', 'PK');
    if (pathname === '/api/items') {
      return void setTimeout(() => send(200, 'application/json', '["Alpha","Beta","Gamma","Delta"]'), 400);
    }
    return send(404, 'text/html', page('Not Found', '<main><h1>Not Found</h1></main>'));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        origin: `http://127.0.0.1:${server.address().port}`,
        hits,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}
