import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium } from 'playwright';
import { scrape, scrapeMany } from '../src/scrape.js';
import { clearCache } from '../src/cache.js';
import { map } from '../src/map.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { parseBing, parseDuckDuckGo, search } from '../src/search.js';
import { closeBrowser } from '../src/browser.js';
import { startFixture } from './fixture.js';

// Runs, datasets and saved sites made by these tests go to a throwaway folder, never to ~/.dancrawl.
process.env.DANCRAWL_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dancrawl-test-'));
delete process.env.DANCRAWL_TOKEN;
delete process.env.DANCRAWL_MCP_TOKEN;

let site;
before(async () => {
  // A real two-page PDF, printed by the browser, for the PDF tests.
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.setContent(
    `<title>Attention Is All You Need</title><h1>Attention Is All You Need</h1>
     <p>The dominant sequence transduction models are based on recurrent networks.</p>
     <div style="break-before: page"><h2>Second Page Heading</h2><p>We propose the Transformer architecture.</p></div>`,
  );
  const pdf = await page.pdf();
  await browser.close();
  site = await startFixture({ pdf });
});
after(async () => {
  await closeBrowser();
  await site.close();
});

describe('scrape', () => {
  test('semantic page: keeps every heading, drops site furniture', async () => {
    const { markdown, metadata } = await scrape(`${site.origin}/semantic`);
    for (const heading of ['# Semantic Title', '## History', '## Techniques', '### Parsing']) {
      assert.ok(markdown.includes(heading), `missing "${heading}"`);
    }
    assert.ok(markdown.includes('By Sam Poe'), 'byline inside <article><header> is kept');
    assert.ok(markdown.includes('- First item\n- Second item'), 'compact list items');
    assert.ok(!markdown.includes('SITE NAV LINK'));
    assert.ok(!markdown.includes('SITE FOOTER TEXT'));
    assert.ok(!markdown.includes('Deutsch'), 'language switcher is dropped');
    assert.ok(!markdown.includes('[]('), 'no empty links');
    assert.equal(metadata.title, 'Semantic Page');
    assert.equal(metadata.statusCode, 200);
    assert.equal(metadata.rendered, false, 'static page needs no browser');
  });

  test('plain article: finds the article without semantic tags', async () => {
    const { markdown } = await scrape(`${site.origin}/article`);
    assert.ok(markdown.includes('Plain Article'));
    assert.ok(markdown.includes('## Second Section'));
    assert.ok(markdown.includes('Jane Roe'), 'author name is kept');
    assert.ok(!markdown.includes('SIDEBAR PROMO TEXT'));
    assert.ok(markdown.includes(`[semantic page](${site.origin}/semantic)`), 'absolute link, no tooltip');
  });

  test('onlyMainContent false keeps the whole page', async () => {
    const { markdown } = await scrape(`${site.origin}/semantic`, { onlyMainContent: false });
    assert.ok(markdown.includes('SITE FOOTER TEXT'));
  });

  test('JavaScript page: falls back to the browser automatically', async () => {
    const { markdown, metadata } = await scrape(`${site.origin}/app`);
    assert.ok(markdown.includes('# Rendered by JavaScript'));
    assert.ok(markdown.includes('Client side content'));
    assert.equal(metadata.rendered, true);
  });

  test('render "never" stays on plain HTTP', async () => {
    const { markdown, metadata } = await scrape(`${site.origin}/app`, { render: 'never' });
    assert.ok(!markdown.includes('Rendered by JavaScript'));
    assert.equal(metadata.rendered, false);
  });

  test('tables: data table becomes markdown, layout table is unwrapped', async () => {
    const { markdown } = await scrape(`${site.origin}/tables`);
    assert.match(markdown, /\| Name \| Height \|\n\| --- \| --- \|\n\| Burj Khalifa \| 828 \|/);
    assert.ok(markdown.includes('LAYOUT CELL ONE'));
    assert.ok(!markdown.includes('<table'), 'no raw HTML tables');

    const { extract } = await import('../src/extract.js');
    // A caption used to make the whole table fall through as raw HTML (Wikipedia infoboxes).
    const info = extract(
      `<main><table class="infobox"><caption>Sirolimus</caption><tbody>
         <tr><td colspan="2"><img src="/s.png" alt="structure"></td></tr>
         <tr><th colspan="2">Clinical data</th></tr>
         <tr><th>Trade names</th><td>Rapamune</td></tr><tr><th>Routes</th><td>By mouth</td></tr></tbody></table>
       <table><caption></caption><thead><tr><td>A</td><td>B</td></tr></thead><tr><td>1</td><td>2</td></tr></table></main>`,
      'https://example.com/',
      { images: false },
    ).markdown;
    assert.ok(!info.includes('<table') && !info.includes('<caption'), info);
    assert.ok(info.includes('**Sirolimus**'), 'the caption becomes a bold line');
    assert.ok(info.includes('| Trade names | Rapamune |') && info.includes('| Routes | By mouth |'));
    assert.ok(info.includes('| Clinical data |  |\n| --- | --- |\n| Trade names | Rapamune |'), 'empty rows go, and the header row is padded to the full width');
    assert.ok(info.includes('| A | B |\n| --- | --- |\n| 1 | 2 |'));

    const cells = extract(
      '<main><table><tr><th>Key</th><th>Value</th></tr><tr><td>DOI</td><td><p>10.1000/x</p><p>via DataCite</p></td></tr><tr><td>a|b</td><td>c</td></tr></table></main>',
      'https://example.com/',
    ).markdown;
    assert.ok(cells.includes('| DOI | 10.1000/x<br>via DataCite |'), cells);
    assert.ok(cells.includes('| a\\|b | c |'), 'a pipe inside a cell is escaped');
  });

  test('formats: links, html, rawHtml, screenshot', async () => {
    const page = await scrape(`${site.origin}/`, { formats: ['markdown', 'links', 'html', 'rawHtml', 'screenshot'] });
    assert.ok(page.links.includes(`${site.origin}/article`));
    assert.ok(page.links.includes('https://example.org/elsewhere'));
    assert.ok(page.html.includes('<h1>Fixture Home</h1>'));
    assert.ok(page.rawHtml.includes('SITE FOOTER TEXT'));
    assert.equal(Buffer.from(page.screenshot, 'base64').subarray(1, 4).toString(), 'PNG');
  });

  test('follows redirects and reports the final URL', async () => {
    const { metadata } = await scrape(`${site.origin}/redirect`);
    assert.equal(metadata.url, `${site.origin}/article`);
    assert.equal(metadata.sourceURL, `${site.origin}/redirect`);
  });

  test('decodes non-UTF-8 pages', async () => {
    const { markdown } = await scrape(`${site.origin}/latin1`);
    assert.ok(markdown.includes('# Café crème'));
  });

  test('returns JSON as a fenced block', async () => {
    const { markdown } = await scrape(`${site.origin}/data.json`);
    assert.equal(markdown, '```json\n{"hello":"world"}\n```');
  });

  test('a rate limit (429) is reported as such, without a second request through the browser', async () => {
    site.hits.length = 0;
    const { metadata } = await scrape(`${site.origin}/slow-down`);
    assert.equal(metadata.statusCode, 429);
    assert.equal(metadata.rendered, false);
    assert.equal(metadata.blocked, true);
    assert.match(metadata.warning, /rate-limiting this address \(HTTP 429\)/);
    assert.deepEqual(site.hits, ['/slow-down'], 'asked once, not twice');
  });

  test('reports a 404 through statusCode', async () => {
    const { metadata } = await scrape(`${site.origin}/missing`, { render: 'never' });
    assert.equal(metadata.statusCode, 404);
  });

  test('rejects bad input clearly', async () => {
    await assert.rejects(scrape(`${site.origin}/archive.zip`), /Unsupported content type "application\/zip"/);
    await assert.rejects(scrape(`${site.origin}/file.pdf`), /Could not read the PDF/);
    await assert.rejects(scrape('ftp://example.com/x'), /Only http and https/);
    await assert.rejects(scrape(''), /A URL is required/);
    await assert.rejects(scrape(`${site.origin}/`, { formats: ['pdf'] }), /Unknown format "pdf"/);
  });

  test('allowPrivate false blocks local and private addresses', async () => {
    await assert.rejects(scrape(`${site.origin}/`, { allowPrivate: false }), /private or local address/);
    await assert.rejects(scrape('http://localhost:1/', { allowPrivate: false }), /private or local address/);
    await assert.rejects(scrape('http://[::1]/', { allowPrivate: false }), /private or local address/);
    await assert.rejects(scrape('http://169.254.169.254/latest/meta-data', { allowPrivate: false }), /private or local address/);
  });
});

describe('smart waiting', () => {
  test('content drawn by a timer 1.5 s after load is captured without any waitFor', async () => {
    const { markdown, metadata } = await scrape(`${site.origin}/late`);
    assert.ok(markdown.includes('# Arrived Late'), markdown);
    assert.equal(metadata.rendered, true);
  });

  test('content loaded from an API call is captured', async () => {
    const { markdown } = await scrape(`${site.origin}/fetch-app`);
    assert.ok(markdown.includes('# Loaded From API'));
    assert.ok(markdown.includes('- Delta is an item that came from the API response'));
  });

  test('the browser reuses the HTML that was already downloaded', async () => {
    clearCache();
    site.hits.length = 0;
    const { markdown } = await scrape(`${site.origin}/app`);
    assert.ok(markdown.includes('# Rendered by JavaScript'));
    assert.deepEqual(site.hits, ['/app'], 'the page was downloaded once, not twice');
  });

  test('a page that sets cookies is loaded by the browser itself', async () => {
    const { markdown } = await scrape(`${site.origin}/cookie-app`);
    assert.ok(markdown.includes('# Signed In'), markdown.slice(0, 80));
  });

  test('an endless timer loop on a thin page does not stall the scrape', async () => {
    const started = Date.now();
    const { markdown } = await scrape(`${site.origin}/polling`);
    assert.ok(markdown.includes('Short page.'));
    assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
  });
});

describe('PDF', () => {
  test('reads text, title and page count', async () => {
    const { markdown, metadata } = await scrape(`${site.origin}/paper.pdf`);
    assert.ok(markdown.includes('The dominant sequence transduction models'));
    assert.ok(markdown.includes('We propose the Transformer architecture.'), 'second page is included');
    assert.equal(metadata.numPages, 2);
    assert.equal(metadata.title, 'Attention Is All You Need');
    assert.ok(markdown.startsWith('# Attention Is All You Need'));
    assert.equal(metadata.rendered, false);
  });
});

describe('lean output', () => {
  test('drops same-page links, tracking parameters and fake buttons', async () => {
    const { markdown, links } = await scrape(`${site.origin}/noisy`, { formats: ['markdown', 'links'] });
    assert.ok(markdown.includes('See the footnote\\[1\\], the'), 'same-page link became plain text');
    assert.ok(markdown.includes(`[tracked link](${site.origin}/article?id=7)`), 'utm parameters removed');
    assert.ok(markdown.includes('a fake button') && !markdown.includes('javascript:'));
    assert.ok(markdown.includes(`![A picture](${site.origin}/pic.png)`));
    assert.ok(links.includes(`${site.origin}/article?id=7`));
  });

  test('a tooltip completes a shortened link text; other tooltips are dropped', async () => {
    const { extract } = await import('../src/extract.js');
    const html = `<main><p><a href="/a" title="A Light in the Attic">A Light in the ...</a>
      <a href="/b" title="Same Text">same text</a> <a href="/c" title="Internet bot">bot</a></p></main>`;
    const { markdown } = extract(html, 'https://example.com/');
    assert.ok(markdown.includes('[A Light in the Attic](https://example.com/a)'));
    assert.ok(markdown.includes('[same text](https://example.com/b)'));
    assert.ok(markdown.includes('[bot](https://example.com/c)'), 'other tooltips are dropped');
  });

  test('a title that sits inside a button is kept; a control beside a title is dropped', async () => {
    const { extract } = await import('../src/extract.js');
    const html = `<main>
      <h2>Reference <button>Copy link</button></h2>
      <h6><a href="#x"><svg></svg></a><button aria-expanded="false"><code>RENDER_EXTERNAL_URL</code></button></h6>
      <p>The full address of the service.</p>
      <h3><button>How do I pay?<span aria-hidden="true">+</span></button></h3><p>By card.</p>
      <details><summary><button>More</button></summary><p>Hidden text.</p></details>
      <p>Done. <button>Subscribe</button></p></main>`;
    const { markdown } = extract(html, 'https://example.com/');
    assert.ok(markdown.includes('###### `RENDER_EXTERNAL_URL`'), 'the name inside the button is the heading');
    assert.ok(markdown.includes('### How do I pay?'), 'accordion question kept, its icon dropped');
    assert.ok(markdown.includes('More'), 'a summary made of a button keeps its words');
    assert.ok(markdown.includes('## Reference') && !markdown.includes('Copy link'), 'a control beside a title still goes');
    assert.ok(!markdown.includes('Subscribe'), 'ordinary buttons still go');
  });

  test('images: false removes images and image-only links', async () => {
    const { markdown } = await scrape(`${site.origin}/noisy`, { images: false });
    assert.ok(!markdown.includes('!['));
    assert.ok(!markdown.includes('[]('));
    assert.ok(markdown.includes('## Notes'));
  });
});

describe('cache', () => {
  test('maxAge serves a recent copy without touching the site', async () => {
    clearCache();
    const first = await scrape(`${site.origin}/semantic`, { maxAge: 60000 });
    assert.equal(first.metadata.cached, undefined);
    site.hits.length = 0;
    const second = await scrape(`${site.origin}/semantic`, { maxAge: 60000, formats: ['markdown', 'links'] });
    assert.equal(second.metadata.cached, true);
    assert.equal(second.markdown, first.markdown);
    assert.ok(second.links.length > 0, 'other formats come from the same cached page');
    assert.deepEqual(site.hits, []);

    const live = await scrape(`${site.origin}/semantic`);
    assert.equal(live.metadata.cached, undefined, 'default is always live');
    assert.deepEqual(site.hits, ['/semantic']);

    await new Promise((resolve) => setTimeout(resolve, 30));
    const expired = await scrape(`${site.origin}/semantic`, { maxAge: 10 });
    assert.equal(expired.metadata.cached, undefined, 'older than maxAge means a fresh fetch');
  });

  test('rendered pages are cached too', async () => {
    clearCache();
    await scrape(`${site.origin}/app`, { maxAge: 60000 });
    site.hits.length = 0;
    const again = await scrape(`${site.origin}/app`, { maxAge: 60000 });
    assert.equal(again.metadata.cached, true);
    assert.equal(again.metadata.rendered, true);
    assert.ok(again.markdown.includes('# Rendered by JavaScript'));
    assert.deepEqual(site.hits, []);
  });
});

describe('scrapeMany', () => {
  test('scrapes in parallel, keeps order, reports failures per page', async () => {
    const pages = await scrapeMany([`${site.origin}/semantic`, `${site.origin}/archive.zip`, `${site.origin}/paper.pdf`, `${site.origin}/app`]);
    assert.ok(pages[0].markdown.includes('# Semantic Title'));
    assert.match(pages[1].error, /Unsupported content type/);
    assert.equal(pages[2].metadata.numPages, 2);
    assert.ok(pages[3].markdown.includes('# Rendered by JavaScript'));
    await assert.rejects(scrapeMany([]), /non-empty list/);
  });
});

describe('map', () => {
  test('combines sitemap and page links, same site only', async () => {
    const urls = await map(site.origin);
    assert.ok(urls.includes(`${site.origin}/only-in-sitemap?a=1&b=2`), 'from sitemap, entities decoded');
    assert.ok(urls.includes(`${site.origin}/app`), 'from page links');
    assert.ok(!urls.some((url) => url.includes('example.org')));
    assert.equal(new Set(urls).size, urls.length, 'no duplicates');
  });

  test('search filter and limit', async () => {
    assert.deepEqual(await map(site.origin, { search: 'sitemap' }), [`${site.origin}/only-in-sitemap?a=1&b=2`]);
    assert.equal((await map(site.origin, { limit: 2 })).length, 2);
  });
});

describe('structured data', () => {
  test('fields read one value each, items give one row per repeating element', async () => {
    const page = await scrape(`${site.origin}/shop`, {
      fields: { heading: 'h1', firstLink: '.product a@href', prices: { selector: '.price', type: 'number', all: true }, missing: '.nope' },
      items: { selector: '.product', fields: { name: 'h3', price: { selector: '.price', type: 'number' }, link: 'a@href' } },
      formats: ['markdown', 'jsonLd'],
    });
    assert.deepEqual(page.fields, { heading: 'Shop', firstLink: `${site.origin}/shop/alpha`, prices: [19.99, 1250], missing: null });
    assert.deepEqual(page.items, [
      { name: 'Alpha', price: 19.99, link: `${site.origin}/shop/alpha` },
      { name: 'Beta', price: 1250, link: `${site.origin}/shop/beta` },
    ]);
    assert.deepEqual(page.jsonLd, [{ '@type': 'Store', name: 'Fixture Shop' }]);
    assert.ok(page.markdown.includes('# Shop'), 'the page text still comes along');
  });

  test('works on pages drawn by JavaScript, and rejects malformed requests', async () => {
    const drawn = await scrape(`${site.origin}/app`, { fields: { heading: 'h1' } });
    assert.equal(drawn.fields.heading, 'Rendered by JavaScript');
    await assert.rejects(scrape(`${site.origin}/shop`, { fields: ['h1'] }), /fields must be an object/);
    await assert.rejects(scrape(`${site.origin}/shop`, { items: { selector: '.product' } }), /items must look like/);
  });
});

describe('search', () => {
  test('parses DuckDuckGo results and unwraps redirect links', () => {
    const html = `
      <div class="result results_links web-result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fx%3D1&amp;rut=abc">First <b>Result</b></a>
        <a class="result__snippet">Snippet one.</a></div>
      <div class="result result--ad"><a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Ad</a></div>
      <div class="result"><a class="result__a" href="https://example.org/direct">Second</a></div>`;
    assert.deepEqual(parseDuckDuckGo(html), [
      { title: 'First Result', url: 'https://example.com/a?x=1', description: 'Snippet one.' },
      { title: 'Second', url: 'https://example.org/direct', description: '' },
    ]);
  });
});

describe('search without a key', () => {
  const BING = `<ol id="b_results">
    <li class="b_algo"><h2><a href="https://www.bing.com/ck/a?!&&p=abc&u=a1${Buffer.from('https://hippocraticai.com/').toString('base64url')}&ntb=1">Hippocratic AI | Safest
      Generative AI</a></h2><div class="b_caption"><p class="b_lineclamp2">Hippocratic AI builds agents. Over 180 million …Read more</p></div></li>
    <li class="b_algo"><h2><a href="https://example.org/direct">Direct link</a></h2><p class="b_lineclamp3">Snippet two.</p></li>
    <li class="b_algo"><h2>No link here</h2></li></ol>`;
  const DUCK = '<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fduck.example%2F">Duck result</a><a class="result__snippet">From DuckDuckGo.</a></div>';
  const KEYS = ['SEARCH_ENGINE', 'SERPER_API_KEY', 'SEARXNG_URL', 'BING_URL', 'DUCKDUCKGO_URL'];
  let saved;
  let fake;
  let duckMode = 'ok';

  before(async () => {
    saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    const server = http.createServer((request, response) => {
      const { pathname } = new URL(request.url, 'http://fake');
      response.setHeader('content-type', 'text/html');
      if (pathname === '/bing') return response.end(BING);
      if (pathname === '/bing-empty') return response.end('<html><body>nothing</body></html>');
      if (duckMode === 'refuse') return response.writeHead(202).end('<html>anomaly detected</html>');
      if (duckMode === 'hang') return undefined; // never answers, like a blocked connection
      return response.end(DUCK);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    fake = { server, base: `http://127.0.0.1:${server.address().port}` };
    for (const key of KEYS) delete process.env[key];
    process.env.BING_URL = `${fake.base}/bing`;
    process.env.DUCKDUCKGO_URL = `${fake.base}/duck`;
  });
  after(() => {
    for (const key of KEYS) saved[key] === undefined ? delete process.env[key] : (process.env[key] = saved[key]);
    fake.server.closeAllConnections?.();
    fake.server.close();
  });

  test('reads Bing results and unwraps its links', () => {
    assert.deepEqual(parseBing(BING), [
      { title: 'Hippocratic AI | Safest Generative AI', url: 'https://hippocraticai.com/', description: 'Hippocratic AI builds agents. Over 180 million…' },
      { title: 'Direct link', url: 'https://example.org/direct', description: 'Snippet two.' },
    ]);
  });

  test('uses DuckDuckGo when it answers, and Bing when it refuses or hangs', async () => {
    duckMode = 'ok';
    assert.equal((await search('hippocratic ai'))[0].url, 'https://duck.example/');

    assert.equal((await search('hippocratic ai')).note, undefined, 'no note when the first choice answered');

    duckMode = 'refuse'; // what cloud servers get
    const fallback = await search('hippocratic ai');
    assert.equal(fallback[0].url, 'https://hippocraticai.com/');
    assert.equal(fallback.engine, 'bing');
    assert.match(fallback.note, /Bing results.*SERPER_API_KEY/, 'the answer says it came from the fallback');

    duckMode = 'hang'; // the "fetch failed" case: the answer must still come, and within a few seconds
    const started = Date.now();
    const results = await search('hippocratic ai', { limit: 1 });
    assert.deepEqual(results.map((result) => result.url), ['https://hippocraticai.com/']);
    assert.ok(Date.now() - started < 6000, `took ${Date.now() - started} ms`);

    assert.equal((await search('x', { engine: 'bing' })).length, 2);
  });

  test('says what failed when no engine answers', async () => {
    duckMode = 'refuse';
    process.env.BING_URL = `${fake.base}/bing-empty`;
    await assert.rejects(search('x'), /Search failed\. Bing: .*DuckDuckGo: .*SERPER_API_KEY/);
    process.env.BING_URL = `${fake.base}/bing`;
  });
});

describe('search engines', () => {
  const KEYS = ['SEARCH_ENGINE', 'SERPER_API_KEY', 'SERPER_URL', 'SEARXNG_URL', 'SEARXNG_ENGINES'];
  let saved;
  let fake;
  const seen = [];

  before(async () => {
    saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    // One local server that plays both Serper (POST /serper) and SearXNG (GET /search).
    const server = http.createServer(async (request, response) => {
      const url = new URL(request.url, 'http://fake');
      let body = '';
      for await (const chunk of request) body += chunk;
      seen.push({ method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams), key: request.headers['x-api-key'], body });
      response.setHeader('content-type', 'application/json');
      if (url.pathname === '/serper') {
        if (request.headers['x-api-key'] !== 'good-key') return response.writeHead(403).end('{"message":"Unauthorized."}');
        return response.end(JSON.stringify({ organic: [
          { title: 'Google One', link: 'https://example.com/1', snippet: 'First.', position: 1 },
          { title: 'Google Two', link: 'https://example.com/2', snippet: 'Second.', position: 2 },
          { title: 'Google Three', link: 'https://example.com/3', position: 3 },
        ] }));
      }
      if (url.searchParams.get('q') === 'blocked') {
        return response.end(JSON.stringify({ results: [], unresponsive_engines: [['google', 'CAPTCHA']] }));
      }
      return response.end(JSON.stringify({ results: [{ title: 'Searx One', url: 'https://example.org/a', content: 'From SearXNG.' }] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    fake = { server, base: `http://127.0.0.1:${server.address().port}` };
  });
  after(() => {
    for (const key of KEYS) saved[key] === undefined ? delete process.env[key] : (process.env[key] = saved[key]);
    fake.server.close();
  });
  const configure = (values) => {
    for (const key of KEYS) delete process.env[key];
    Object.assign(process.env, values);
    seen.length = 0;
  };

  test('a Serper key means Google results', async () => {
    configure({ SERPER_API_KEY: 'good-key', SERPER_URL: `${fake.base}/serper` });
    assert.deepEqual(await search('brain aging', { limit: 2 }), [
      { title: 'Google One', url: 'https://example.com/1', description: 'First.' },
      { title: 'Google Two', url: 'https://example.com/2', description: 'Second.' },
    ]);
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].key, 'good-key');
    assert.deepEqual(JSON.parse(seen[0].body), { q: 'brain aging' });

    await search('brain aging', { limit: 30 });
    assert.deepEqual(JSON.parse(seen[1].body), { q: 'brain aging', num: 30 });
  });

  test('a bad Serper key gives a clear error', async () => {
    configure({ SERPER_API_KEY: 'bad-key', SERPER_URL: `${fake.base}/serper` });
    await assert.rejects(search('anything'), /Serper rejected the API key/);
  });

  test('engine "google" uses SearXNG restricted to Google when there is no key', async () => {
    configure({ SEARXNG_URL: fake.base });
    assert.deepEqual(await search('longevity', { engine: 'google' }), [
      { title: 'Searx One', url: 'https://example.org/a', description: 'From SearXNG.' },
    ]);
    assert.deepEqual(seen[0].query, { q: 'longevity', format: 'json', engines: 'google' });
  });

  test('SearXNG: default engines, SEARXNG_ENGINES, and blocked engines reported', async () => {
    configure({ SEARXNG_URL: `${fake.base}/` });
    await search('longevity');
    assert.deepEqual(seen[0].query, { q: 'longevity', format: 'json' });

    configure({ SEARXNG_URL: fake.base, SEARXNG_ENGINES: 'google,bing' });
    await search('longevity');
    assert.equal(seen[0].query.engines, 'google,bing');

    await assert.rejects(search('blocked'), /Engines that did not answer: google: CAPTCHA/);
  });

  test('asking for Google with nothing configured explains the two ways in', async () => {
    configure({});
    await assert.rejects(search('x', { engine: 'google' }), /SERPER_API_KEY .* or SEARXNG_URL/);
    await assert.rejects(search('x', { engine: 'searxng' }), /Set SEARXNG_URL/);
    await assert.rejects(search('x', { engine: 'yahoo' }), /Unknown search engine "yahoo"/);
    await assert.rejects(search('   '), /A search query is required/);
  });
});

describe('the merged server', () => {
  const call = async (base, route, body, headers = {}) => {
    const response = await fetch(base + route, {
      method: body ? 'POST' : 'GET',
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const raw = await response.text();
    let data = raw;
    try {
      data = JSON.parse(raw);
    } catch {
      // the dashboard is HTML
    }
    return { status: response.status, body: data };
  };

  test('serves the dashboard, the page-reading API, the crawl API and the Claude tools from one address', async () => {
    const { startServer } = await import('../src/platform/server.js');
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const app = await startServer({ port: 0 });
    try {
      assert.equal((await call(app.url, '/health')).body.status, 'ok');
      assert.ok((await call(app.url, '/')).body.includes('Dan Crawl'), 'dashboard page');

      const scraped = await call(app.url, '/v1/scrape', { url: `${site.origin}/semantic`, formats: ['markdown', 'links'] });
      assert.equal(scraped.status, 200);
      assert.ok(scraped.body.data.markdown.includes('# Semantic Title'));
      assert.ok(Array.isArray(scraped.body.data.links));

      const batch = await call(app.url, '/v1/batch/scrape', { urls: [`${site.origin}/semantic`, `${site.origin}/archive.zip`] });
      assert.ok(batch.body.data[0].markdown.includes('# Semantic Title'));
      assert.ok(batch.body.data[1].error);
      assert.ok((await call(app.url, '/v1/map', { url: site.origin })).body.links.includes(`${site.origin}/article`));
      assert.equal((await call(app.url, '/v1/scrape', { url: '' })).status, 400);

      // A crawl through the API: start it, wait for it, read its rows.
      const run = await call(app.url, '/api/actors/site-crawler/runs?wait=60', { startUrls: [site.origin], maxPages: 4 });
      assert.equal(run.body.status, 'SUCCEEDED', JSON.stringify(run.body).slice(0, 300));
      const rows = await call(app.url, `/api/datasets/${run.body.datasetId}/items`);
      assert.equal(rows.body.length, 4);
      assert.ok(rows.body.every((row) => row.url && row.markdown));

      // The same tools Claude sees, over HTTP at /mcp.
      const client = new Client({ name: 'server-test', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${app.url}/mcp`)));
      assert.equal((await client.listTools()).tools.length, 19);
      await client.close();
      assert.equal((await call(app.url, '/mcp')).status, 405, 'GET is not offered');
    } finally {
      await app.close();
    }
  });

  test('with a token set, every data route needs it', async () => {
    const { startServer } = await import('../src/platform/server.js');
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    process.env.DANCRAWL_MCP_TOKEN = 'server-secret-0123456789abcdef';
    const app = await startServer({ port: 0 });
    try {
      const auth = { authorization: 'Bearer server-secret-0123456789abcdef' };
      assert.equal((await call(app.url, '/health')).status, 200, 'health stays open');
      assert.equal((await call(app.url, '/v1/scrape', { url: `${site.origin}/semantic` })).status, 401);
      assert.equal((await call(app.url, '/api/runs')).status, 401);
      assert.equal((await call(app.url, '/v1/scrape', { url: `${site.origin}/semantic` }, auth)).status, 200);
      assert.equal((await call(app.url, '/mcp/wrong-secret', {})).status, 401);

      const client = new Client({ name: 'server-test', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${app.url}/mcp/server-secret-0123456789abcdef`)));
      assert.equal((await client.listTools()).tools.length, 19);
      await client.close();
    } finally {
      delete process.env.DANCRAWL_MCP_TOKEN;
      await app.close();
    }
  });
});

describe('research sources', () => {
  const KEYS = ['DANCRAWL_EPMC_URL', 'DANCRAWL_CTGOV_URL', 'DANCRAWL_ARXIV_URL', 'DANCRAWL_ARXIV_GAP_MS'];
  const JATS = `<?xml version="1.0"?>
    <article xmlns:xlink="http://www.w3.org/1999/xlink"><front>
      <journal-meta><journal-title-group><journal-title>Nature Aging</journal-title></journal-title-group></journal-meta>
      <article-meta><title-group><article-title>Organ clocks in <italic>plasma</italic></article-title></title-group>
        <contrib-group><contrib contrib-type="author"><name><surname>Roe</surname><given-names>Jane</given-names></name><xref ref-type="aff">1</xref></contrib>
          <contrib contrib-type="author"><name><surname>Poe</surname><given-names>Sam</given-names></name></contrib></contrib-group>
        <pub-date><year>2025</year></pub-date>
        <abstract><sec><title>Background</title><p>Organs age at different rates.</p></sec><p>We measured it.</p></abstract>
      </article-meta></front>
      <body>
        <sec><title>Results</title>
          <p>Brain age predicts decline<sup><xref ref-type="bibr">1,2</xref></sup> in <bold>two</bold> cohorts (see <ext-link xlink:href="https://example.org/data">the data</ext-link>).</p>
          <sec><title>Cohorts</title><p>Included groups:<list list-type="order"><list-item><p>Covance</p></list-item><list-item><p>LonGenity</p></list-item></list></p></sec>
          <table-wrap><label>Table 1</label><caption><p>Cohort sizes</p></caption>
            <table><thead><tr><th>Cohort</th><th>N</th></tr></thead><tbody><tr><td>Covance</td><td>1,029</td></tr><tr><td>A|B</td><td>55</td></tr></tbody></table>
            <table-wrap-foot><p>N is participants.</p></table-wrap-foot></table-wrap>
          <fig><label>Fig. 1</label><caption><p>Organ age gaps.</p></caption><graphic xlink:href="fig1.jpg"/></fig>
        </sec>
        <sec><title>References</title><p>Should be skipped by default.</p></sec>
      </body>
      <back><ref-list><ref><mixed-citation>Smith J. Aging. 2020.</mixed-citation></ref><ref><mixed-citation>Lee K. Brains. 2021.</mixed-citation></ref></ref-list></back>
    </article>`;
  const epmcRecord = (extra) => ({
    id: '111', source: 'MED', pmid: '111', pmcid: 'PMC1', doi: '10.1000/open', title: 'Organ clocks in plasma.',
    authorString: 'Roe J, Poe S.', journalInfo: { journal: { title: 'Nature Aging' } }, pubYear: '2025', firstPublicationDate: '2025-03-01',
    abstractText: '<h4>Background</h4>Organs age at different rates.<h4>Methods</h4>We measured <i>plasma</i> proteins &amp; more.',
    isOpenAccess: 'Y', inEPMC: 'Y', citedByCount: 42,
    fullTextUrlList: { fullTextUrl: [{ availability: 'Open access', documentStyle: 'pdf', site: 'Europe_PMC', url: 'https://europepmc.org/articles/PMC1?pdf=render' }] },
    ...extra,
  });
  const study = {
    hasResults: true,
    protocolSection: {
      identificationModule: { nctId: 'NCT00000001', briefTitle: 'Rapamycin for Memory', officialTitle: 'A Trial of Rapamycin' },
      statusModule: { overallStatus: 'RECRUITING', startDateStruct: { date: '2025-01-10', type: 'ACTUAL' }, completionDateStruct: { date: '2027-06', type: 'ESTIMATED' }, lastUpdatePostDateStruct: { date: '2026-10-01' } },
      sponsorCollaboratorsModule: { leadSponsor: { name: 'Example University' }, collaborators: [{ name: 'A Foundation' }] },
      descriptionModule: { briefSummary: 'Tests rapamycin in older adults.' },
      conditionsModule: { conditions: ['Mild Cognitive Impairment'] },
      designModule: { studyType: 'INTERVENTIONAL', phases: ['PHASE2'], enrollmentInfo: { count: 40 }, designInfo: { allocation: 'RANDOMIZED', maskingInfo: { masking: 'DOUBLE' } } },
      armsInterventionsModule: { armGroups: [{ label: 'Drug arm', type: 'EXPERIMENTAL', interventionNames: ['Drug: Rapamycin'] }], interventions: [{ type: 'DRUG', name: 'Rapamycin', description: '1 mg daily' }] },
      outcomesModule: { primaryOutcomes: [{ measure: 'Adverse events', timeFrame: '12 months' }] },
      eligibilityModule: { eligibilityCriteria: 'Inclusion Criteria:\n\n1. Age 55 to 89', minimumAge: '55 Years', maximumAge: '89 Years', sex: 'ALL', healthyVolunteers: false },
      contactsLocationsModule: { locations: [{ facility: 'Clinic One', city: 'Baltimore', state: 'Maryland', country: 'United States', status: 'RECRUITING' }] },
    },
  };
  const ATOM = `<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom" xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom">
      <opensearch:totalResults>179</opensearch:totalResults>
      <entry><id>http://arxiv.org/abs/2611.00001v2</id><updated>2026-11-05T00:00:00Z</updated><published>2026-11-01T10:00:00Z</published>
        <title>Decoding Speech
          from EEG</title><summary>  We decode speech.  </summary>
        <author><name>Ada Roe</name></author><author><name>Bo Poe</name></author>
        <arxiv:comment>12 pages</arxiv:comment><arxiv:doi>10.1000/arxiv.1</arxiv:doi>
        <link href="http://arxiv.org/abs/2611.00001v2" rel="alternate" type="text/html"/>
        <link title="pdf" href="http://arxiv.org/pdf/2611.00001v2" rel="related" type="application/pdf"/>
        <category term="q-bio.NC"/><category term="cs.LG"/></entry>
    </feed>`;

  let saved;
  let fake;
  const seen = [];

  before(async () => {
    saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    const server = http.createServer((request, response) => {
      const url = new URL(request.url, 'http://fake');
      seen.push({ path: url.pathname, query: Object.fromEntries(url.searchParams) });
      const send = (status, type, body) => {
        response.writeHead(status, { 'content-type': type });
        response.end(typeof body === 'string' ? body : JSON.stringify(body));
      };
      const q = url.searchParams.get('query') || '';
      if (url.pathname === '/epmc/search') {
        if (q.includes('nothing')) return send(200, 'application/json', { hitCount: 0, resultList: { result: [] } });
        if (q.includes('EXT_ID:222')) return send(200, 'application/json', { hitCount: 1, resultList: { result: [epmcRecord({ id: '222', pmid: '222', pmcid: undefined, doi: '10.1000/closed', isOpenAccess: 'N', inEPMC: 'N', fullTextUrlList: { fullTextUrl: [{ availability: 'Subscription required', documentStyle: 'doi', site: 'DOI', url: 'https://doi.org/10.1000/closed' }] } })] } });
        if (q.includes('SRC:PPR')) return send(200, 'application/json', { hitCount: 1, resultList: { result: [epmcRecord({ id: 'PPR9', source: 'PPR', pmid: undefined, pmcid: undefined, inEPMC: 'N', isOpenAccess: 'N', journalInfo: undefined, bookOrReportDetails: { publisher: 'bioRxiv' } })] } });
        return send(200, 'application/json', { hitCount: 3581, resultList: { result: [epmcRecord({})] } });
      }
      if (url.pathname === '/epmc/PMC1/fullTextXML') return send(200, 'application/xml', JATS);
      if (url.pathname === '/ct/studies') return send(200, 'application/json', { totalCount: 43, nextPageToken: 'NEXT', studies: [study] });
      if (url.pathname === '/ct/studies/NCT00000001') return send(200, 'application/json', study);
      if (url.pathname === '/arxiv') return send(200, 'application/atom+xml', ATOM);
      return send(404, 'application/json', { error: 'not found' });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    fake = { server, base: `http://127.0.0.1:${server.address().port}` };
    process.env.DANCRAWL_EPMC_URL = `${fake.base}/epmc`;
    process.env.DANCRAWL_CTGOV_URL = `${fake.base}/ct`;
    process.env.DANCRAWL_ARXIV_URL = `${fake.base}/arxiv`;
    process.env.DANCRAWL_ARXIV_GAP_MS = '0';
  });
  after(() => {
    for (const key of KEYS) saved[key] === undefined ? delete process.env[key] : (process.env[key] = saved[key]);
    fake.server.close();
  });
  const last = () => seen.at(-1);

  test('papers: builds the search, cleans the records', async () => {
    const { searchPapers } = await import('../src/sources/papers.js');
    const found = await searchPapers('brain aging', { from: 2024, openAccess: true, sort: 'cited', limit: 5 });
    assert.equal(last().query.query, '(brain aging) AND PUB_YEAR:[2024 TO 3000] AND OPEN_ACCESS:y');
    assert.equal(last().query.sort, 'CITED desc');
    assert.equal(last().query.pageSize, '5');
    assert.equal(last().query.resultType, 'core');
    assert.equal(found.total, 3581);
    assert.deepEqual(found.results[0], {
      title: 'Organ clocks in plasma', authors: 'Roe J, Poe S', journal: 'Nature Aging', date: '2025-03-01',
      doi: '10.1000/open', pmid: '111', pmcid: 'PMC1', openAccess: true, fullText: true, citedBy: 42,
      abstract: 'Background: Organs age at different rates. Methods: We measured plasma proteins & more.',
      url: 'https://europepmc.org/article/MED/111',
    });

    const preprints = await searchPapers('longevity', { preprints: 'only', sort: 'date' });
    assert.equal(last().query.query, '(longevity) AND SRC:PPR');
    assert.equal(last().query.sort, 'P_PDATE_D desc');
    assert.equal(preprints.results[0].preprint, true);
    assert.equal(preprints.results[0].journal, 'bioRxiv');
    assert.equal(preprints.results[0].id, 'PPR9');

    assert.deepEqual(await searchPapers('nothing here'), { total: 0, results: [] });
    await assert.rejects(searchPapers(' '), /query is required/);
    await assert.rejects(searchPapers('x', { sort: 'best' }), /sort must be/);
  });

  test('paper: finds it by DOI, PMID, PMCID or link, and returns open full text as markdown', async () => {
    const { getPaper } = await import('../src/sources/papers.js');
    const { formatPaper } = await import('../src/sources/format.js');
    const paper = await getPaper('https://doi.org/10.1000/open.');
    assert.equal(seen.find((entry) => entry.query.query?.startsWith('DOI:')).query.query, 'DOI:"10.1000/open"');
    const md = paper.markdown;
    assert.ok(md.startsWith('# Organ clocks in plasma\n\nJane Roe, Sam Poe\n\nNature Aging, 2025\n\n## Abstract\n\n### Background\n\nOrgans age at different rates.\n\nWe measured it.\n\n## Results'), md.slice(0, 200));
    assert.ok(md.includes('## Results\n\nBrain age predicts decline[1,2] in **two** cohorts (see [the data](https://example.org/data)).'));
    assert.ok(md.includes('### Cohorts\n\nIncluded groups:\n\n1. Covance\n2. LonGenity'));
    assert.ok(md.includes('**Table 1 Cohort sizes**\n| Cohort | N |\n| --- | --- |\n| Covance | 1,029 |\n| A\\|B | 55 |\nN is participants.'));
    assert.ok(md.includes('*Fig. 1 Organ age gaps.*'));
    assert.ok(!md.includes('Should be skipped') && !md.includes('Smith J.'), 'references are left out by default');
    assert.deepEqual(paper.links, [{ url: 'https://europepmc.org/articles/PMC1?pdf=render', kind: 'pdf', access: 'Open access', site: 'Europe_PMC' }]);

    const withRefs = await getPaper('PMC1', { references: true });
    assert.equal(last().path, '/epmc/PMC1/fullTextXML');
    assert.ok(withRefs.markdown.includes('## References\n\n1. Smith J. Aging. 2020.\n2. Lee K. Brains. 2021.'));

    for (const [reference, expected] of [
      ['111', 'EXT_ID:111 AND SRC:MED'],
      ['https://pubmed.ncbi.nlm.nih.gov/111/', 'EXT_ID:111 AND SRC:MED'],
      ['https://europepmc.org/article/PPR/PPR9', 'EXT_ID:PPR9 AND SRC:PPR'],
      ['https://pmc.ncbi.nlm.nih.gov/articles/pmc1/', 'PMCID:PMC1'],
    ]) {
      seen.length = 0;
      await getPaper(reference, { fullText: false });
      assert.equal(seen[0].query.query, expected, reference);
      assert.equal(seen.length, 1, 'fullText: false makes no second call');
    }

    const closed = await getPaper('222');
    assert.equal(closed.markdown, undefined);
    const shown = formatPaper(closed);
    assert.ok(shown.includes('not openly available') && shown.includes('https://doi.org/10.1000/closed') && shown.includes('## Abstract'));

    await assert.rejects(getPaper('nothing'), /Could not find a DOI/);
    await assert.rejects(getPaper('10.1000/nothing'), /No paper found/);
  });

  test('trials: filters, mapping and one full record', async () => {
    const { searchTrials, getTrial } = await import('../src/sources/trials.js');
    const { formatTrial, formatTrials } = await import('../src/sources/format.js');
    const found = await searchTrials({ condition: 'Alzheimer Disease', intervention: 'rapamycin', status: ['recruiting', 'not yet recruiting'], phase: [2, 3], sort: 'updated', limit: 5 });
    assert.deepEqual(last().query, {
      'query.cond': 'Alzheimer Disease', 'query.intr': 'rapamycin', 'filter.overallStatus': 'RECRUITING,NOT_YET_RECRUITING',
      'filter.advanced': 'AREA[Phase](PHASE2 OR PHASE3)', sort: 'LastUpdatePostDate:desc', pageSize: '5', countTotal: 'true',
    });
    assert.equal(found.total, 43);
    assert.equal(found.nextPageToken, 'NEXT');
    assert.deepEqual(found.results[0], {
      nctId: 'NCT00000001', title: 'Rapamycin for Memory', status: 'RECRUITING', phases: ['PHASE2'], studyType: 'INTERVENTIONAL',
      conditions: ['Mild Cognitive Impairment'], interventions: ['DRUG: Rapamycin'], sponsor: 'Example University', enrollment: 40,
      start: '2025-01-10', completion: '2027-06 (estimated)', lastUpdate: '2026-10-01', hasResults: true,
      url: 'https://clinicaltrials.gov/study/NCT00000001',
    });
    assert.ok(formatTrials(found).includes('43 trials found. Showing 1.') && formatTrials(found).includes('pageToken "NEXT"'));

    const trial = await getTrial('https://clinicaltrials.gov/study/nct00000001?tab=table');
    assert.equal(last().path, '/ct/studies/NCT00000001');
    assert.equal(trial.eligibility.minimumAge, '55 Years');
    assert.equal(trial.siteCount, 1);
    assert.deepEqual(trial.countries, ['United States']);
    const shown = formatTrial(trial);
    for (const part of ['# NCT00000001: Rapamycin for Memory', '## Who can join', 'from 55 Years | to 89 Years | sex: ALL | healthy volunteers: no', '## Primary outcomes', '- Adverse events · 12 months', '- Clinic One, Baltimore, Maryland, United States, RECRUITING', 'Collaborators: A Foundation']) {
      assert.ok(shown.includes(part), `missing: ${part}`);
    }

    await assert.rejects(searchTrials({}), /query, a condition or an intervention/);
    await assert.rejects(searchTrials({ query: 'x', status: 'open' }), /Unknown status "OPEN"/);
    await assert.rejects(searchTrials({ query: 'x', phase: 7 }), /Unknown phase/);
    await assert.rejects(getTrial('NCT123'), /NCT number/);
    await assert.rejects(getTrial('NCT99999999'), /No trial found with the number NCT99999999/);
  });

  test('arxiv: builds the query and reads the feed', async () => {
    const { searchArxiv } = await import('../src/sources/arxiv.js');
    const found = await searchArxiv('speech "brain computer interface"', { category: 'q-bio.NC', sort: 'date', limit: 3 });
    assert.deepEqual(last().query, { search_query: '(all:speech AND all:"brain computer interface") AND cat:q-bio.NC', max_results: '3', sortBy: 'submittedDate', sortOrder: 'descending' });
    assert.equal(found.total, 179);
    assert.deepEqual(found.results[0], {
      id: '2611.00001v2', title: 'Decoding Speech from EEG', authors: 'Ada Roe, Bo Poe', published: '2026-11-01', updated: '2026-11-05',
      categories: ['q-bio.NC', 'cs.LG'], abstract: 'We decode speech.', comment: '12 pages', doi: '10.1000/arxiv.1',
      url: 'https://arxiv.org/abs/2611.00001v2', pdf: 'http://arxiv.org/pdf/2611.00001v2',
    });
    await searchArxiv('ti:"sleep staging" AND au:roe');
    assert.equal(last().query.search_query, 'ti:"sleep staging" AND au:roe', 'arXiv field syntax passes through');
    await assert.rejects(searchArxiv(''), /query is required/);
  });

  test('the research tools answer through the MCP server', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'mcp'],
      env: { ...process.env },
      stderr: 'ignore',
    });
    const client = new Client({ name: 'research-test', version: '1.0.0' });
    await client.connect(transport);
    try {
      const call = async (name, args) => (await client.callTool({ name, arguments: args })).content[0].text;
      const papers = await call('papers_search', { query: 'brain aging', fromYear: 2024 });
      assert.ok(papers.startsWith('3,581 papers found. Showing 1.\n\n1. Organ clocks in plasma (2025-03-01)'), papers.slice(0, 120));
      assert.ok(papers.includes('DOI 10.1000/open | PMID 111 | PMC1 | cited by 42 | open access | full text on file'));
      const paper = await call('paper_read', { paper: '10.1000/open', maxChars: 1000 });
      assert.ok(paper.includes('# Organ clocks in plasma') && paper.includes('## Abstract') && paper.includes('| Covance | 1,029 |'), paper.slice(0, 300));
      assert.ok((await call('trials_search', { condition: 'Mild Cognitive Impairment' })).includes('NCT00000001: Rapamycin for Memory'));
      assert.ok((await call('trial_read', { trial: 'NCT00000001' })).includes('## Who can join'));
      assert.ok((await call('arxiv_search', { query: 'speech' })).includes('PDF: http://arxiv.org/pdf/2611.00001v2'));
      const bad = await client.callTool({ name: 'trial_read', arguments: { trial: 'nope' } });
      assert.equal(bad.isError, true);
      const { tools } = await client.listTools();
      const hint = (name) => tools.find((tool) => tool.name === name).annotations;
      for (const name of ['scrape', 'map', 'search', 'papers_search', 'paper_read', 'trials_search', 'trial_read', 'arxiv_search', 'get_results', 'list_sites']) {
        assert.equal(hint(name).readOnlyHint, true, `${name} is marked read-only`);
      }
      assert.equal(hint('crawl_site').readOnlyHint, false, 'a crawl stores data');
      assert.equal(hint('delete_site').destructiveHint, true);
    } finally {
      await client.close();
    }
  });
});

describe('staying awake on a free host', () => {
  test('is off by default, and reads the address from the host or from the setting', async () => {
    const { keepAwake, keepAwakeTarget, keepAwakeUnmet } = await import('../src/keepawake.js');
    assert.equal(keepAwakeTarget({}), null);
    assert.equal(keepAwakeTarget({ DANCRAWL_KEEP_AWAKE: 'false', RENDER_EXTERNAL_URL: 'https://app.onrender.com' }), null);
    assert.equal(keepAwakeTarget({ DANCRAWL_KEEP_AWAKE: 'true', RENDER_EXTERNAL_URL: 'https://app.onrender.com' }), 'https://app.onrender.com/health');
    assert.equal(keepAwakeTarget({ DANCRAWL_KEEP_AWAKE: 'https://my.example.com/' }), 'https://my.example.com/health');
    assert.equal(keepAwakeTarget({ DANCRAWL_KEEP_AWAKE: 'true' }), null, 'no address known');
    assert.equal(keepAwakeUnmet({ DANCRAWL_KEEP_AWAKE: 'true' }), true, 'asked for, but nowhere to visit');
    assert.equal(keepAwakeUnmet({}), false);
    assert.equal(keepAwake({ url: null }), null);
  });

  test('visits its own /health on a timer until stopped', async () => {
    const { keepAwake } = await import('../src/keepawake.js');
    let visits = 0;
    const server = http.createServer((request, response) => {
      if (request.url === '/health') visits++;
      response.end('{}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const awake = keepAwake({ url: `http://127.0.0.1:${server.address().port}/health`, everyMs: 40 });
    try {
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.ok(visits >= 2, `visited ${visits} times`);
      awake.stop();
      await new Promise((resolve) => setTimeout(resolve, 100)); // let a visit already under way finish
      const seen = visits;
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(visits, seen, 'no visits after stop');
    } finally {
      awake.stop();
      server.close();
    }
  });

  test('every answer says where the time went', async () => {
    const { timeLine } = await import('../src/mcp.js');
    assert.equal(timeLine({ timing: { fetchMs: 310, extractMs: 112, totalMs: 425 } }), 'Time: 0.42 s (download 0.31 s, convert 0.11 s)');
    assert.equal(timeLine({ timing: { fetchMs: 200, renderMs: 2400, extractMs: 90, totalMs: 12700 } }), 'Time: 12.7 s (download 0.20 s, browser 2.40 s, convert 0.09 s)');
    assert.equal(timeLine({ timing: { extractMs: 0, totalMs: 3 }, cached: true }), 'Time: 0.00 s (saved copy)');
    const page = await scrape(`${site.origin}/semantic`, { maxAge: 0 });
    const { fetchMs, extractMs, totalMs } = page.metadata.timing;
    assert.ok(extractMs >= 1, 'the conversion is timed, not only the second (free) read');
    assert.ok(fetchMs + extractMs <= totalMs + 2);
  });
});

describe('MCP server over HTTP (connector mode)', () => {
  test('serves the tools to a remote client and refuses requests without the secret', async () => {
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
    process.env.DANCRAWL_ALLOW_PRIVATE = '1'; // read when the module loads; lets it reach the local test site
    const { startMcpHttp } = await import('../src/mcp.js');
    const { server, token, generated } = await startMcpHttp({ port: 0, token: 'test-secret-0123456789abcdef' });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      assert.equal(generated, false);

      // Secret in the address, as pasted into Claude's "Add custom connector" box.
      const client = new Client({ name: 'remote-test', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${token}`)));
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((tool) => tool.name).sort(), ['arxiv_search', 'crawl_site', 'delete_site', 'get_results', 'get_run', 'list_actors', 'list_runs', 'list_sites', 'map', 'paper_read', 'papers_search', 'run_actor', 'run_site', 'save_site', 'scrape', 'search', 'stop_run', 'trial_read', 'trials_search']);
      const scraped = await client.callTool({ name: 'scrape', arguments: { url: `${site.origin}/semantic` } });
      assert.ok(scraped.content[0].text.includes('## History'));
      assert.match(scraped.content[0].text, /^Time: \d+\.\d+ s/m);
      const rendered = await client.callTool({ name: 'scrape', arguments: { url: `${site.origin}/app` } });
      assert.ok(rendered.content[0].text.includes('Rendered by JavaScript'));
      await client.close();

      // Secret as a bearer header, for clients that can send one.
      const withHeader = new Client({ name: 'remote-test', version: '1.0.0' });
      await withHeader.connect(
        new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }),
      );
      assert.equal((await withHeader.listTools()).tools.length, 19);
      await withHeader.close();

      const post = (path, headers = {}) =>
        fetch(base + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
      assert.equal((await post('/mcp')).status, 401, 'no secret');
      assert.equal((await post('/mcp/wrong-secret-0123456789abcdef')).status, 401, 'wrong secret in the address');
      assert.equal((await post('/mcp', { authorization: 'Bearer nope' })).status, 401, 'wrong bearer secret');
      assert.equal((await fetch(`${base}/mcp/${token}`)).status, 405, 'GET is not offered');
      const health = await fetch(`${base}/health`);
      assert.equal(health.status, 200);
      assert.equal(typeof (await health.json()).uptimeSeconds, 'number');
      await assert.rejects(startMcpHttp({ port: 0, token: 'short' }), /at least 16 characters/);
      await assert.rejects(startMcpHttp({ port: 0, token: 'has/slash+and=signs-0123456789' }), /may only contain/);
    } finally {
      server.close();
    }
  });

  test('makes up a strong secret when none is configured', async () => {
    const { startMcpHttp } = await import('../src/mcp.js');
    const saved = process.env.DANCRAWL_MCP_TOKEN;
    delete process.env.DANCRAWL_MCP_TOKEN;
    const { server, token, generated } = await startMcpHttp({ port: 0 });
    server.close();
    if (saved !== undefined) process.env.DANCRAWL_MCP_TOKEN = saved;
    assert.equal(generated, true);
    assert.ok(token.length >= 32);
  });
});

describe('MCP server', () => {
  test('lists every tool, scrapes, crawls and reads results through the protocol', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'mcp'],
      env: { ...process.env, DANCRAWL_ALLOW_PRIVATE: '1' },
      stderr: 'ignore',
    });
    const client = new Client({ name: 'dancrawl-test', version: '1.0.0' });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((tool) => tool.name).sort(), ['arxiv_search', 'crawl_site', 'delete_site', 'get_results', 'get_run', 'list_actors', 'list_runs', 'list_sites', 'map', 'paper_read', 'papers_search', 'run_actor', 'run_site', 'save_site', 'scrape', 'search', 'stop_run', 'trial_read', 'trials_search']);

      const scraped = await client.callTool({ name: 'scrape', arguments: { url: `${site.origin}/semantic` } });
      assert.ok(!scraped.isError);
      assert.ok(scraped.content[0].text.includes('## History'));
      assert.ok(scraped.content[0].text.includes(`Source: ${site.origin}/semantic`));

      const clipped = await client.callTool({ name: 'scrape', arguments: { url: `${site.origin}/semantic`, maxChars: 1000 } });
      assert.match(clipped.content[0].text, /\[More content: \d+ characters left\. Call again with offset=1000\.\]/);

      const mapped = await client.callTool({ name: 'map', arguments: { url: site.origin, search: 'article' } });
      assert.equal(mapped.content[0].text, `${site.origin}/article`);

      const pdfPage = await client.callTool({ name: 'scrape', arguments: { url: `${site.origin}/paper.pdf` } });
      assert.ok(pdfPage.content[0].text.includes('We propose the Transformer architecture.'));

      // Structured data through the scrape tool.
      const shop = await client.callTool({
        name: 'scrape',
        arguments: { url: `${site.origin}/shop`, fields: { heading: 'h1' }, items: { selector: '.product', fields: { name: 'h3', price: { selector: '.price', type: 'number' } } } },
      });
      assert.ok(shop.content[0].text.includes('## Fields\n- heading: Shop'), shop.content[0].text.slice(0, 300));
      assert.ok(shop.content[0].text.includes('## Items (2)\n1. {"name":"Alpha","price":19.99}\n2. {"name":"Beta","price":1250}'));

      // Reading a long page in parts.
      const part = await client.callTool({ name: 'scrape', arguments: { url: `${site.origin}/semantic`, offset: 200, maxChars: 1000 } });
      assert.ok(!part.content[0].text.includes('# Semantic Title') && part.content[0].text.includes('## Techniques'), 'the content starts at the offset');

      // A crawl: start it, then read its rows.
      const crawl = await client.callTool({ name: 'crawl_site', arguments: { start_urls: [site.origin], max_pages: 4, wait_seconds: 60 } });
      const report = crawl.content[0].text;
      assert.match(report, /^# Run run_[0-9a-f]+: SUCCEEDED/, report.slice(0, 300));
      assert.ok(report.includes('Pages: 4 · Rows: 4'), report.slice(0, 300));
      const runId = /Run (run_[0-9a-f]+)/.exec(report)[1];
      const rows = await client.callTool({ name: 'get_results', arguments: { run_id: runId, limit: 2 } });
      assert.ok(rows.content[0].text.includes('Rows 1-2 of 4.') && rows.content[0].text.includes('More rows: call again with offset=2.'), rows.content[0].text.slice(0, 300));
      assert.ok((await client.callTool({ name: 'list_runs', arguments: {} })).content[0].text.includes(runId));

      // Saved sites and actors.
      const saved = await client.callTool({ name: 'save_site', arguments: { name: 'Fixture site', start_urls: [site.origin], max_pages: 3 } });
      assert.match(saved.content[0].text, /Saved:\n- Fixture site \(site_[0-9a-f]+\)/);
      assert.ok((await client.callTool({ name: 'list_sites', arguments: {} })).content[0].text.includes('Fixture site'));
      const ran = await client.callTool({ name: 'run_site', arguments: { site: 'fixture', wait_seconds: 60 } });
      assert.ok(ran.content[0].text.includes('SUCCEEDED') && ran.content[0].text.includes('Pages: 3'), ran.content[0].text.slice(0, 200));
      assert.ok((await client.callTool({ name: 'list_actors', arguments: {} })).content[0].text.includes('site-crawler'));

      const failed = await client.callTool({ name: 'scrape', arguments: { url: `${site.origin}/archive.zip` } });
      assert.equal(failed.isError, true);
    } finally {
      await client.close();
    }
  });
});
