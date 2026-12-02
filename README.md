# Dan Crawl

One connector for reading the web and searching research. It turns any website or PDF into clean markdown for AI, and it has ready-made tools that return structured results from papers, preprints, clinical trials and arXiv. It runs on your own machine or your own server. No subscription, no API key, no per-page credits.

**Read anything**

| Tool | What it does |
| --- | --- |
| `scrape` | One URL (web page or PDF) → clean markdown, plus links, HTML, screenshot, metadata |
| `map` | List every URL on a site, fast, from sitemaps and links |
| `crawl` | Follow links across a site and scrape each page |
| `search` | Search the web, optionally scrape every result |

**Research sources** (official data services, so nothing is blocked and nothing is guessed)

| Tool | What it does | Source |
| --- | --- | --- |
| `papers_search` | Search papers and preprints with filters for year, open access, preprints; sort by relevance, date or citations | Europe PMC (PubMed, PubMed Central, bioRxiv, medRxiv and more) |
| `paper_read` | One paper by DOI, PMID, PMCID or link: details, abstract, and the whole text as structured markdown when it is open access | Europe PMC |
| `trials_search` | Search clinical trials by condition, intervention, status and phase | ClinicalTrials.gov |
| `trial_read` | One trial in full: design, arms, outcomes, who can join, sites | ClinicalTrials.gov |
| `arxiv_search` | Search arXiv (AI, computer science, physics, quantitative biology) | arXiv |

Use them from the **command line**, as an **MCP server** inside Claude and other AI agents, or (for the four reading tools) an **HTTP API**.

## Install

Needs Node.js 20 or newer.

```bash
npm install
```

```bash
npx playwright install chromium
```

## Command line

```bash
node src/cli.js scrape https://en.wikipedia.org/wiki/Web_scraping
```

```bash
node src/cli.js scrape https://arxiv.org/pdf/1706.03762
```

```bash
node src/cli.js scrape https://a.com https://b.com https://c.com --out ./pages
```

```bash
node src/cli.js map https://books.toscrape.com --limit 20
```

```bash
node src/cli.js crawl https://quotes.toscrape.com --limit 10 --out ./pages
```

```bash
node src/cli.js search "brain aging biomarkers" --limit 5
```

Research commands:

```bash
node src/cli.js papers '"brain age" MRI' --from 2024 --sort cited --limit 5
```

```bash
node src/cli.js paper 10.1038/s41586-023-06802-1 --out paper.md
```

```bash
node src/cli.js trials --condition "Alzheimer Disease" --intervention rapamycin --status recruiting
```

```bash
node src/cli.js trial NCT04629495
```

```bash
node src/cli.js arxiv "brain computer interface" --category q-bio.NC --sort date
```

Useful options: `--json`, `--links`, `--no-images` (fewer tokens), `--max-age 3600` (reuse a copy up to an hour old), `--screenshot shot.png`, `--render always`, `--include '^/docs/'`. `node src/cli.js --help` lists them all.

## HTTP API

```bash
node src/cli.js serve
```

It listens on `http://127.0.0.1:3002`.

```bash
curl -X POST http://127.0.0.1:3002/v1/scrape \
  -H 'content-type: application/json' \
  -d '{"url": "https://example.com", "formats": ["markdown", "links"]}'
```

| Endpoint | Body | Returns |
| --- | --- | --- |
| `POST /v1/scrape` | `url`, `formats`, `onlyMainContent`, `images`, `render`, `waitFor`, `timeout`, `maxAge` | `{ success, data: { markdown, links, metadata, ... } }` |
| `POST /v1/batch/scrape` | `urls`, `concurrency`, plus scrape options | `{ success, data: [...] }`, one entry per URL, in order |
| `POST /v1/map` | `url`, `limit`, `search`, `includeSubdomains` | `{ success, links: [...] }` |
| `POST /v1/crawl` | `url`, `limit`, `maxDepth`, `includePaths`, `excludePaths`, plus scrape options | `{ success, id, url }` (a job) |
| `GET /v1/crawl/:id` | | `{ status, completed, data: [...], errors, skipped }` |
| `DELETE /v1/crawl/:id` | | Cancels the job |
| `POST /v1/search` | `query`, `limit`, `scrape`, `engine` | `{ success, data: [{ title, url, description, markdown? }] }` |

`formats` can be any of `markdown`, `html`, `rawHtml`, `links`, `screenshot`. `maxAge` is in milliseconds.

Every result carries `metadata.timing` (where the time went), `metadata.rendered` (whether the browser was needed), `metadata.cached`, and `metadata.blocked` with a `warning` when the site refused the request.

## Install in Claude

The agent gets nine tools: the four reading tools and the five research tools above. Images are left out by default to save tokens, and a page read twice within ten minutes is served from memory.

Pick the route that matches where you use Claude.

### A. Claude Code on your computer

One command, with the real path to this folder:

```bash
claude mcp add --transport stdio --scope user dancrawl -- node /absolute/path/to/dancrawl/src/cli.js mcp
```

Or as a plugin. Put this folder in a GitHub repository, then inside Claude Code:

```
/plugin marketplace add DrDanXD/dancrawl
/plugin install dancrawl@dancrawl-marketplace
```

On Claude Code 2.1.275 or later this one line does both:

```
/plugin install dancrawl --marketplace DrDanXD/dancrawl
```

To try the plugin straight from this folder, without GitHub:

```bash
claude --plugin-dir /absolute/path/to/dancrawl
```

Claude Code installs the plugin's packages itself. Pages that need JavaScript also need the browser once: `npx playwright install chromium`.

### B. Claude Desktop app

Open Settings → Developer → Edit Config and add this to `claude_desktop_config.json`, then quit and reopen the app:

```json
{
  "mcpServers": {
    "dancrawl": {
      "command": "node",
      "args": ["/absolute/path/to/dancrawl/src/cli.js", "mcp"]
    }
  }
}
```

### C. Connector for Claude chat, the phone app and Cowork

Chat only uses connectors that live at a public HTTPS address; it ignores anything running on your computer. So Dan Crawl has to be hosted once. After that the same connector works in chat on the web, the desktop app and the phone, and in Cowork.

**Host it on Render (a few clicks, free plan):**

1. Open the [Render Dashboard](https://dashboard.render.com/) and sign in with GitHub.
2. Click **New > Blueprint**, then **Connect** next to this repository.
3. Render reads `render.yaml` and asks for `DANCRAWL_MCP_TOKEN`. Make up a long secret: 32 or more letters and digits, nothing else. Keep it somewhere safe.
4. Click **Deploy Blueprint** and wait for the first build (a few minutes).
5. Copy the service address Render shows, for example `https://dancrawl-abcd.onrender.com`. Opening `<that address>/health` in a browser should show `{"status":"ok"}`.

**Add it to Claude:**

1. Open https://claude.ai/customize/connectors → **Add** → **Add custom connector**.
2. Name it `Dan Crawl`. As the server URL enter:

   ```
   https://<your Render address>/mcp/<your secret>
   ```

3. Choose **No sign-in**, then **Add**.
4. In a chat, click **+** in the message box, find Dan Crawl under Connectors, and switch it on.

The secret in the address is what keeps strangers out, so treat that URL like a password. Requests without it get `401`.

What to expect on the free plan (512 MB memory, a tenth of a CPU), measured with the same limits in a container: ordinary pages in under a second, a page that needs the browser in about 10 seconds the first time and about 3 seconds after. Render puts a free service to sleep after 15 minutes without traffic, and waking it takes up to a minute, so the first request after a pause is slow.

**Any other host.** The `Dockerfile` runs anywhere containers run:

```bash
docker build -t dancrawl .
```

```bash
docker run -p 3003:3003 -e DANCRAWL_MCP_TOKEN=your-long-secret dancrawl
```

It serves plain HTTP on the port in `PORT` (default 3003); put HTTPS in front of it, since Claude requires HTTPS on port 443. Without Docker, `DANCRAWL_MCP_TOKEN=your-long-secret node src/cli.js mcp --http` starts the same server. Clients that can send headers may use `https://<host>/mcp` with `Authorization: Bearer <your secret>` instead of the secret in the address.

### D. Cowork on your own computer, without hosting

Open **Customize > Plugins** in Claude, choose **Add > Add marketplace**, and enter `DrDanXD/dancrawl`. A plugin's local server loads when the Cowork session runs on your computer. Chat does not use it.

## Use it as a library

```js
import { scrape, scrapeMany } from './src/scrape.js';
import { crawl } from './src/crawl.js';

const page = await scrape('https://example.com');
console.log(page.markdown);

const papers = await scrapeMany(['https://arxiv.org/pdf/1706.03762', 'https://arxiv.org/abs/1706.03762']);
const site = await crawl('https://docs.example.com', { limit: 50, includePaths: ['^/guide/'] });
```

## How it works

```
URL
 │
 ├─ 0. Cache                       a recent copy, if you allowed one with maxAge
 │
 ├─ 1. Plain HTTP fetch            about 0.1-0.2 s; PDFs are read here too
 │      └─ page empty, an app shell, or refused?
 │             └─ 2. Headless Chromium   reuses the HTML already downloaded, blocks images,
 │                                       fonts and trackers, and stops the moment the page
 │                                       has finished drawing (no fixed sleeps)
 │
 ├─ 3. Find the main content       <main>/<article> first; otherwise everything except
 │                                 navigation, footers, forms and cookie banners
 │
 └─ 4. HTML → markdown             headings, lists, links, tables, code blocks;
                                   same-page links, tracking parameters and tooltips removed
```

PDFs get their own path: text is grouped into lines and paragraphs by position, headings are found from font size and section numbers (`3.2.1 ...`), words split across lines are joined, and page numbers and running headers are dropped.

## Speed

Measured with `npm run bench` (median of 5 live fetches, one warm process), before and after the 0.2 rewrite:

| Page | 0.1 | 0.2 |
| --- | --- | --- |
| Small static page | 229 ms | 90 ms |
| Catalogue page | 531 ms | 114 ms |
| Docs page (240 KB) | 474 ms | 179 ms |
| Wikipedia article (242 KB) | 425 ms | 144 ms |
| Huge table page (1.3 MB) | 2438 ms | 766 ms |
| JavaScript-only page | 1095 ms | 730 ms |
| Same page again, cached | n/a | under 1 ms |
| Command line, start to finish, static page | 1.7-2.0 s | 0.6-0.8 s |

Numbers depend on your network.

### Race against Firecrawl

Run on 1 December 2026 from one cloud server: 11 public pages, 3 live fetches each (`maxAge: 0` on both), median time. Dan Crawl ran as a warm process, the way the API and MCP server run.

| Page | Dan Crawl | Firecrawl |
| --- | --- | --- |
| example.com | 646 ms | 1,459 ms |
| quotes.toscrape.com | 100 ms | 526 ms |
| books.toscrape.com | 167 ms | 1,341 ms |
| news.ycombinator.com | 290 ms | 1,507 ms |
| docs.python.org tutorial page | 235 ms | 1,495 ms |
| react.dev/learn | 330 ms | 1,494 ms |
| Wikipedia article | 237 ms | 485 ms |
| Wikipedia table page (1.3 MB) | 993 ms | 2,254 ms |
| arxiv.org abstract page | 200 ms | 1,370 ms |
| JavaScript-only page | 789 ms | 896 ms |
| Page that draws its content 2 s late | 2,828 ms, full content | 823 ms, header only |
| **Total** | **6.8 s** | **13.7 s** |

What this does and does not show:

- These are open, unprotected pages. Sites behind strong bot protection were not raced, and that is where a hosted service with proxy networks is expected to do better.
- Firecrawl's time includes the trip to its servers, which is part of using any hosted API. With its cache allowed (its default) Firecrawl may answer faster on popular pages; that was not measured.
- A one-off `dancrawl` command adds about half a second of start-up, and about 1.5 s more the first time a page needs the browser.
- Output for the same 11 pages: about 73,000 tokens from Dan Crawl, about 119,000 from Firecrawl. Most of the gap is link tooltips, same-page links and Wikipedia's navigation boxes.

To run the race yourself (one Firecrawl credit per page per run; `--fc-per-minute` keeps you under your plan's rate limit):

```bash
FIRECRAWL_API_KEY=fc-your-key node bench/bench.js --firecrawl --fc-per-minute 8
```

## Settings

| Variable | Meaning |
| --- | --- |
| `PORT`, `HOST` | Where the API listens. Default `3002` on `127.0.0.1`. |
| `DANCRAWL_API_KEY` | When set, the API requires `Authorization: Bearer <key>`. |
| `DANCRAWL_MCP_TOKEN`, `MCP_PORT` | Secret and port for `mcp --http`. The secret needs 16 or more letters, digits or `- . _ ~`; without one a new random secret is made on each start. The port falls back to `PORT`, then `3003`. |
| `DANCRAWL_ALLOW_PRIVATE=1` | Let the API and MCP server fetch localhost and private network addresses. Off by default. |
| `DANCRAWL_MAX_AGE_MS` | Default cache age. `0` (the default) always fetches live; the MCP server defaults to ten minutes. |
| `DANCRAWL_CACHE_DIR` | Also keep the cache on disk in this folder. The CLI uses `~/.cache/dancrawl` when you pass `--max-age`. |
| `SERPER_API_KEY` | Search with real Google results through [Serper](https://serper.dev). |
| `SEARXNG_URL` | Search through your own [SearXNG](https://github.com/searxng/searxng), e.g. `http://localhost:8080`. |
| `SEARXNG_ENGINES` | Which SearXNG engines to ask, e.g. `google` or `google,bing`. Default: all it has enabled. |
| `SEARCH_ENGINE` | Force `duckduckgo`, `google` or `searxng`. Default: Google if a Serper key is set, else SearXNG if its URL is set, else DuckDuckGo. |
| `DANCRAWL_PROXY` | Proxy for the browser, e.g. `http://user:pass@host:port`. `HTTPS_PROXY` also works. |
| `DANCRAWL_USER_AGENT` | Override the user agent. Default: the version of the installed Chromium. |
| `DANCRAWL_MAX_PAGES` | Browser tabs open at once. Default 4. |
| `DANCRAWL_BROWSER_IDLE_MS` | Close the browser after this long without a JavaScript page. Default five minutes. |

Behind a corporate proxy, also start Node with `NODE_USE_ENV_PROXY=1` so plain fetches use it.

## Google results

Google shows robots a CAPTCHA on its normal results page, and its official Custom Search JSON API is closed to new customers and ends on January 1, 2027. Two routes still give you Google results:

| Route | Cost | Setup |
| --- | --- | --- |
| **Serper** | 2,500 free queries, no card. After that you top up credits; there is no subscription. | Get a key at serper.dev, set `SERPER_API_KEY`. |
| **SearXNG** | Free and unlimited. You host it. | Run SearXNG, enable its `json` format, set `SEARXNG_URL`. Use `--engine google` (or `SEARXNG_ENGINES=google`) for Google only. |

Whether Google answers a SearXNG instance depends on that instance's IP address; home connections fare better than cloud servers.

## Good to know

- **Protected sites.** Sites behind strong bot protection (Cloudflare blocks, DataDome, some publishers) refuse a plain browser, more so from cloud servers than from home connections. Dan Crawl does not try to disguise itself. It fails fast, marks the result `blocked`, and you can route it through a residential proxy with `DANCRAWL_PROXY`.
- **Search.** With nothing configured, search uses DuckDuckGo's HTML page. It needs no key but sometimes refuses cloud or high-volume IPs.
- **PDFs.** Text PDFs are read with their structure. Scanned PDFs have no text to read (no OCR), and tables inside PDFs come out as plain lines.
- **Research tools.** They call Europe PMC, ClinicalTrials.gov and arXiv through their public APIs. `paper_read` returns the whole text only for open-access papers; for the rest it returns the abstract and the links where the paper can be read. Calls to arXiv are spaced three seconds apart, as arXiv asks.
- **Be a good guest.** `crawl` obeys `robots.txt` and pauses between requests by default. Check a site's terms before scraping it at scale.
- **Keep the API private.** It binds to localhost. If you expose it, set `DANCRAWL_API_KEY`. The private-address guard is a safety net, not a firewall.

## Tests

```bash
npm test
```

46 tests against a local practice website and stand-in data services: static and JavaScript pages, late-loading content, PDFs, tables, caching, batch scraping, robots.txt, the search engines (against stand-in servers), the research tools, the HTTP API and the MCP server (local and remote).

## Licence

MIT. See [LICENSE](LICENSE).

## Built on

[Playwright](https://playwright.dev) (browser), [linkedom](https://github.com/WebReflection/linkedom) (HTML parsing), [Turndown](https://github.com/mixmark-io/turndown) (HTML to markdown), [unpdf](https://github.com/unjs/unpdf) (PDF text), [Europe PMC](https://europepmc.org/RestfulWebService), [ClinicalTrials.gov](https://clinicaltrials.gov/data-api/api) and [arXiv](https://info.arxiv.org/help/api/index.html) (research data), [robots-parser](https://github.com/samclarke/robots-parser), and the [MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk). All open source.
