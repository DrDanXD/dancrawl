# Dan Crawl

Your own web reading, crawling and research toolkit for AI. One install, one Claude connector, no subscription, no API key, no per-page credits.

It does three jobs that usually take three products:

- **Read anything.** Any web page or PDF comes back as clean markdown.
- **Crawl and collect.** Whole sites, fast, into datasets you can read, export or re-run on a schedule. Pull exact values with CSS selectors.
- **Search research.** Papers, preprints, clinical trials and arXiv, as structured results from official data services.

Use it from **Claude** (19 tools), the **command line**, a **dashboard**, or an **HTTP API**.

## The tools

**Read**

| Tool | What it does |
| --- | --- |
| `scrape` | One URL (web page or PDF) → clean markdown. With `fields` or `items` it also returns structured data picked by CSS selector |
| `map` | List the URLs of a site, fast, from sitemaps and links |
| `search` | Search the web, optionally read every result |

**Crawl and collect**

| Tool | What it does |
| --- | --- |
| `crawl_site` | Crawl one or many sites into a stored run: sitemap first, fast HTTP, a real browser only where a page needs it |
| `get_run`, `list_runs`, `stop_run` | Check, list and stop runs |
| `get_results` | Read the rows a run collected, a page of rows at a time |
| `save_site`, `list_sites`, `run_site`, `delete_site` | Keep sites you scrape regularly and re-run them by name |
| `list_actors`, `run_actor` | Small scraping programs you can write yourself (`actors/`) |

**Research** (official data services, so nothing is blocked and nothing is guessed)

| Tool | What it does | Source |
| --- | --- | --- |
| `papers_search` | Papers and preprints with filters for year, open access and preprints; sort by relevance, date or citations | Europe PMC (PubMed, PubMed Central, bioRxiv, medRxiv) |
| `paper_read` | One paper by DOI, PMID, PMCID or link, with the whole text as structured markdown when it is open access | Europe PMC |
| `trials_search`, `trial_read` | Clinical trials by condition, treatment, status and phase; one trial in full | ClinicalTrials.gov |
| `arxiv_search` | AI, computer science, physics and quantitative-biology preprints | arXiv |

## Install

Needs Node.js 20.11 or newer.

```bash
npm install
```

```bash
npx playwright install chromium
```

The second command installs the browser used for JavaScript-heavy pages. Skip it and everything else still works over plain HTTP.

## Command line

Read:

```bash
node src/cli.js scrape https://en.wikipedia.org/wiki/Sirolimus
```

```bash
node src/cli.js scrape https://arxiv.org/pdf/1706.03762
```

```bash
node src/cli.js scrape https://books.toscrape.com/ --items '{"selector":"article.product_pod","fields":{"title":"h3 a@title","price":{"selector":".price_color","type":"number"}}}'
```

```bash
node src/cli.js map https://books.toscrape.com --limit 20
```

```bash
node src/cli.js search "brain aging biomarkers" --limit 5
```

Crawl and collect:

```bash
node src/cli.js crawl https://books.toscrape.com --max-pages 200 --out books.csv
```

```bash
node src/cli.js crawl https://site-a.com https://site-b.com --max-pages 500 --incremental
```

Research:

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
node src/cli.js arxiv "brain computer interface" --category q-bio.NC --sort date
```

`node src/cli.js --help` lists every command and option.

## Dashboard and API

```bash
npm start
```

Open http://127.0.0.1:3000. Add a site, press Run, watch it, download the results as JSON, CSV or JSONL.

The same address serves the API:

| Endpoint | What it does |
| --- | --- |
| `POST /v1/scrape` | One page: `url`, `formats`, `fields`, `items`, `onlyMainContent`, `images`, `render`, `waitFor`, `maxAge` |
| `POST /v1/batch/scrape` | Many pages at once: `urls`, `concurrency`, plus scrape options |
| `POST /v1/map`, `POST /v1/search` | List a site's URLs; search the web |
| `POST /api/actors/:id/runs[?wait=secs&webhook=url]` | Start a run (body = input). `site-crawler` is the crawler |
| `GET /api/runs`, `GET /api/runs/:id`, `POST /api/runs/:id/abort` | List, check and stop runs |
| `GET /api/datasets/:id/items?format=json\|jsonl\|csv&offset&limit&fields&omit` | Results |
| `GET/POST /api/tasks`, `PUT/DELETE /api/tasks/:id`, `POST /api/tasks/:id/run` | Saved sites |
| `POST /mcp` | The Claude tools over HTTP |

```bash
curl -s http://127.0.0.1:3000/v1/scrape -H 'content-type: application/json' -d '{"url": "https://example.com"}'
```

```bash
curl -s 'http://127.0.0.1:3000/api/actors/site-crawler/runs?wait=60' -H 'content-type: application/json' -d '{"startUrls": ["https://example.com"], "maxPages": 50}'
```

## Getting exactly the data you want

**Fields** read one value per page:

```json
{
  "title": "h1",
  "price": { "selector": ".price", "type": "number" },
  "image": "img.main@src",
  "tags": { "selector": ".tag", "all": true }
}
```

**Items** give one row per repeating element, for listings:

```json
{
  "selector": ".product",
  "fields": { "name": "h3", "link": "a@href", "price": { "selector": ".price", "type": "number" } }
}
```

`selector@attr` reads an attribute. Links and image addresses come back complete. Both work in `scrape` (one page, right now) and in `crawl_site` (every page of a site).

**Which pages** a crawl takes: `scope` (`hostname`, `domain`, `path`, `any`), `include` and `exclude` patterns (`/blog/**`, `/tag/`, or a `/regex/`), `maxPages`. With several start sites, each gets an equal share.

**Incremental runs**: turn on `incremental` and the next run returns only pages that are new or changed.

**Schedules and webhooks**: give a saved site a cron line such as `0 6 * * *` and a webhook address. Schedules fire while the dashboard server is running.

## Install in Claude

The agent gets all 19 tools. Pick the route that matches where you use Claude.

### A. Claude Code on your computer

```bash
claude mcp add --transport stdio --scope user dancrawl -- node /absolute/path/to/dancrawl/src/cli.js mcp
```

Or as a plugin, inside Claude Code:

```
/plugin marketplace add DrDanXD/dancrawl
/plugin install dancrawl@dancrawl-marketplace
```

On Claude Code 2.1.275 or later this one line does both:

```
/plugin install dancrawl --marketplace DrDanXD/dancrawl
```

### B. Claude Desktop app

Open Settings → Developer → Edit Config, add this to `claude_desktop_config.json`, then quit and reopen the app:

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

Chat only uses connectors that live at a public HTTPS address, so Dan Crawl has to be hosted once. After that the same connector works in chat on the web, the desktop app and the phone, and in Cowork.

**Host it on Render (a few clicks, free plan):**

1. Open the [Render Dashboard](https://dashboard.render.com/) and sign in with GitHub.
2. Click **New > Blueprint**, then **Connect** next to this repository.
3. Render reads `render.yaml` and asks for `DANCRAWL_MCP_TOKEN`. Make up a long secret: 32 or more letters and digits, nothing else. Keep it somewhere safe.
4. Click **Deploy Blueprint** and wait for the first build (a few minutes).
5. Copy the service address Render shows. Opening `<that address>/health` in a browser should show `"status":"ok"` and how many seconds the service has been up.

**Add it to Claude:**

1. Open https://claude.ai/customize/connectors → **Add** → **Add custom connector**.
2. Name it `Dan Crawl`. As the server URL enter `https://<your Render address>/mcp/<your secret>`.
3. Choose **No sign-in**, then **Add**.
4. In a chat, click **+** in the message box, find Dan Crawl under Connectors, and switch it on.

The secret in the address is what keeps strangers out, so treat that URL like a password.

**What the free plan can and cannot do.** It gives a tenth of a CPU and 512 MB of memory, sleeps after 15 minutes without traffic, and keeps no files between restarts. So:

- Small pages answer in about a second; large pages and anything that needs the browser take several seconds, because the work is CPU-bound. On your own computer the same page takes a fraction of that.
- The first request after a pause waits for the service to wake (about a minute). **To stay awake**, open the service in Render, go to **Environment**, add `DANCRAWL_KEEP_AWAKE` with the value `true`, and save. Dan Crawl then visits its own `/health` every ten minutes, so Render never sees it idle. One always-on service uses up to 744 of the 750 free hours Render gives a workspace each month; with a second free service in the same workspace the hours run out before the month does.
- Runs, datasets and saved sites live only until the next restart or deploy, and schedules do not fire while it sleeps. For crawls you want to keep, run Dan Crawl on your own computer or a host with a disk.
- DuckDuckGo turns cloud servers away, so key-free search is weak there. Set `SERPER_API_KEY` (see "Search") for dependable results.

Every `scrape` answer carries a line such as `Time: 0.42 s (download 0.31 s, convert 0.11 s)`. It is measured on the server, so it tells a slow site (download), a heavy page (browser, convert) and a sleeping or distant server (the wait you felt minus this number) apart.

**When you want it faster.** The code is the same everywhere; the CPU is what changes. In order of effort: use the local install (A, B or D) for heavy work, which costs nothing and runs at your computer's full speed; keep the free service awake as above; or move the same `Dockerfile` to a host with a whole CPU.

**Any other host.** The `Dockerfile` runs anywhere containers run:

```bash
docker build -t dancrawl .
```

```bash
docker run -p 3003:3003 -e DANCRAWL_MCP_TOKEN=your-long-secret dancrawl
```

To serve the dashboard and API as well as the Claude tools, start it with `node src/cli.js serve` (set `HOST=0.0.0.0` and a token). Put HTTPS in front; Claude requires HTTPS on port 443.

### D. Cowork on your own computer, without hosting

Open **Customize > Plugins** in Claude, choose **Add > Add marketplace**, and enter `DrDanXD/dancrawl`. A plugin's local server loads when the Cowork session runs on your computer. Chat does not use it.

## How it works

```
one page (scrape)                               a whole site (crawl_site)

URL                                             start URLs
 │                                               │
 ├─ cache: a recent copy, if you allowed one     ├─ sitemap gives hundreds of pages in one request
 ├─ plain HTTP fetch (PDFs are read here too)    ├─ every URL normalized and fetched once
 │    └─ empty shell, or refused?                ├─ fast HTTP: keep-alive, many pages in flight,
 │         └─ headless browser: reuses the HTML  │   per-site speed limits, backs off when asked
 │            already downloaded, blocks images, │    └─ page is an empty shell?
 │            fonts and trackers, stops the      │         └─ real browser, only for those pages
 │            moment the page finished drawing   ├─ extract: markdown, links, JSON-LD, your fields
 ├─ main content: <main>/<article> first,        └─ dataset → JSON / CSV / JSONL / API / webhook
 │   else everything except navigation
 └─ HTML → markdown: headings, lists, links,
    tables (with captions), code blocks
```

Two engines, each used where it is strongest. `scrape` uses the careful reader: best markdown, tables, PDFs with their structure, a cache. `crawl_site` uses the fast crawler: a light converter built for throughput, one process per run.

## Speed

Single pages, median of 5 live fetches in one warm process (`npm run bench`):

| Page | Time |
| --- | --- |
| Small static page | 90 ms |
| Wikipedia article (242 KB) | 144 ms |
| Huge table page (1.3 MB) | 766 ms |
| JavaScript-only page | 730 ms |
| Same page again, cached | under 1 ms |

Crawling (`npm run bench:crawl`, and a live practice site):

| Test | Result |
| --- | --- |
| Engine only, local site, 2,004 pages, one CPU core | 747 pages/sec |
| Live site, 60 pages, 8 connections | 1.9 s |

Against Firecrawl, on 1 December 2026 from one cloud server: 11 public pages, 3 live fetches each, median time. Dan Crawl was faster on 10 of 11 (6.8 s against 13.7 s in total); on the eleventh, a page that draws its content two seconds late, Firecrawl answered sooner but without the content. That race used open, unprotected pages and a full CPU. Sites behind strong bot protection were not raced, and that is where a hosted service with proxy networks is expected to do better. To run it yourself (one Firecrawl credit per page per run):

```bash
FIRECRAWL_API_KEY=fc-your-key node bench/bench.js --firecrawl --fc-per-minute 8
```

Numbers depend on your network and your CPU.

## Search

With nothing configured, `search` asks DuckDuckGo and Bing together and uses DuckDuckGo when it answers. From a home connection that works well. Cloud servers get turned away by DuckDuckGo, and Bing's answers to automated requests are weak; the result says so when that happens.

For dependable results:

| Route | Cost | Setup |
| --- | --- | --- |
| **Serper** (Google results) | 2,500 free queries, no card. After that you top up credits; there is no subscription. | Get a key at serper.dev, set `SERPER_API_KEY`. |
| **SearXNG** | Free and unlimited. You host it. | Run SearXNG, enable its `json` format, set `SEARXNG_URL`. |

Google's own Custom Search JSON API is closed to new customers and ends on January 1, 2027.

## Sell it (Stripe)

Dan Crawl can sell itself. Turn it on and anyone can buy pages on `/billing`, get their own API key, and use Dan Crawl from Claude or from code. You keep your own token, unmetered.

```
customer ──> /billing ──> Stripe Checkout ──> webhook ──> API key (shown once)
                                                              │
                 Claude connector  /mcp/<key>  ◄──────────────┤  every page read is counted
                 Your code         /v1/scrape  ◄──────────────┘
                                                              │
        actors that name a creator ──> creator's share ──> monthly Stripe transfer (Connect)
```

| What | Stripe product | Default |
| --- | --- | --- |
| **Dan Crawl Pro**: a monthly plan, cancel any time | Billing (subscription + Customer Portal) | $19 a month for 20,000 pages |
| **Page pack**: pages that never expire, used after the plan's pages | Payments (Checkout) | $10 for 10,000 pages, buy 1 to 50 at once |
| **Creators**: people whose actors customers run get a share | Connect (Accounts v2 recipients, Express dashboard) | 50% of a page's pack price, paid monthly |

One page is one page read, one search or one research lookup (a search that also scrapes counts its pages too). Failed reads cost nothing. Crawls hold the pages left when they start, may not read more than that, and are charged for the pages they actually read. Reading back results is free.

**Set it up (about 15 minutes, in Stripe's test mode first):**

1. In the Stripe Dashboard, make a restricted key (`rk_test_...`). It needs write access to products, prices, Checkout, customers, the customer portal, transfers and connected accounts, and read access to subscriptions and charges; if a call is refused, Stripe's error names the missing permission. Set it as `STRIPE_API_KEY` on your server (on Render: the service's Environment page).
2. Run `dancrawl billing setup`. It creates the plan and the page pack and prints the next steps. (Without a shell, skip it: the first checkout creates them.)
3. Add a webhook endpoint at `https://<your server>/billing/webhook` with the events `setup` printed (the list is also in `src/billing/core.js`). Put its signing secret in `STRIPE_WEBHOOK_SECRET`.
4. Turn on the Customer Portal in the Dashboard's billing settings, so subscribers can change their card or cancel.
5. For creators: add an event destination for connected accounts with thin events at `https://<your server>/billing/webhook/connect` and put its secret in `STRIPE_CONNECT_WEBHOOK_SECRET`.
6. Share `https://<your server>/billing`. Buy a pack with a [Stripe test card](https://docs.stripe.com/testing) to see the whole path.

**Running it.** Without a shell (Render's free plan has none), use the owner's API with your token as `Authorization: Bearer <token>`:

| | Command line | HTTP |
| --- | --- | --- |
| Customers, creators, earnings | `dancrawl billing status` | `GET /billing/admin/status` |
| Add a creator, get their onboarding link | `dancrawl billing creator add --name "Ana" --email ana@example.com` | `POST /billing/admin/creators` `{"name","email","country"}` |
| Pay creators for last month | `dancrawl billing payout [--month 2026-11] [--dry-run]` | `POST /billing/admin/payouts` `{"month","dryRun"}` |
| Lift a pause after a dispute | `dancrawl billing unsuspend cus_...` | `POST /billing/admin/customers/cus_.../unsuspend` |
| New key for a customer who lost theirs | `dancrawl billing new-key cus_...` | `POST /billing/admin/customers/cus_.../key` |

A creator's actors earn once their `actor.json` has `"creator": "crt_..."`. Payouts run only for finished months, skip creators who have not finished Stripe's onboarding, and carry an idempotency key, so running one twice never pays twice.

**What happens on its own.** Refunds take back their pages. A dispute or an early fraud warning pauses that customer's key until you lift it. A bank payment that has not cleared grants nothing until it does. Each customer's key fingerprint, pack pages, pages used this month and pause are copied into their Stripe customer record, so a server whose disk is wiped (Render's free plan, on every restart) rebuilds everything from Stripe. Customers never get your saved sites or run history, and never reach private-network addresses.

**Good to know.**
- **Tax.** Stripe Tax is off until you turn it on. To collect sales tax or VAT: register where you must in the Dashboard, pick your product's tax code from [Stripe's tax code list](https://docs.stripe.com/tax/tax-codes) and set it as `DANCRAWL_TAX_CODE` before `billing setup`, then set `STRIPE_AUTOMATIC_TAX=1`.
- **Usage billing.** Pages are counted by Dan Crawl, not billed per use by Stripe. That keeps it simple: a flat plan plus prepaid packs. If you later want true pay-as-you-go invoices, credit burn-down or per-customer contracts, Stripe recommends Metronome for that.
- **Lost keys.** Customers cannot recover a key themselves yet. You issue a new one (table above) and the old one stops working.

## Settings

| Variable | Meaning |
| --- | --- |
| `HOST`, `PORT` | Where `serve` listens (default `127.0.0.1:3000`). `mcp --http` uses `MCP_PORT`, then `PORT`, then `3003`. |
| `DANCRAWL_MCP_TOKEN` (or `DANCRAWL_TOKEN`) | The secret. Required when the address is not localhost. 16 or more letters, digits or `- . _ ~`. |
| `DANCRAWL_ALLOW_PRIVATE=1` | Let Claude and public servers fetch localhost and private-network addresses. Off by default. |
| `DANCRAWL_STORAGE_DIR` | Where runs, datasets and saved sites are kept (default `~/.dancrawl/storage`). |
| `DANCRAWL_MAX_RUNS` | Crawl runs at the same time (default: number of CPU cores). |
| `DANCRAWL_MAX_PAGES` | Browser tabs open at once for `scrape` (default 4). |
| `DANCRAWL_MAX_AGE_MS` | Default cache age for `scrape`. `0` always fetches live; the Claude tools default to ten minutes. |
| `DANCRAWL_CACHE_DIR` | Also keep the page cache on disk in this folder. |
| `DANCRAWL_KEEP_AWAKE` | For hosts that sleep when idle. `true` visits the service's own `/health` every ten minutes, using the address the host reports (Render's `RENDER_EXTERNAL_URL`); on other hosts give the public address itself, for example `https://my-app.example.com`. Off by default. |
| `SERPER_API_KEY`, `SEARXNG_URL`, `SEARXNG_ENGINES`, `SEARCH_ENGINE` | Search (see above). `SEARCH_ENGINE` forces `auto`, `duckduckgo`, `bing`, `google` or `searxng`. |
| `DANCRAWL_PROXY`, `HTTPS_PROXY` | Send traffic through a proxy. |
| `DANCRAWL_USER_AGENT` | Override the user agent used by `scrape`. |
| `DANCRAWL_BROWSER_IDLE_MS` | Close the browser after this long without a JavaScript page (default five minutes). |
| `STRIPE_API_KEY` | Turns on selling (see [Sell it](#sell-it-stripe)). A restricted key (`rk_test_...`, later `rk_live_...`) is best. |
| `STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET` | Signing secrets of the two webhook endpoints. |
| `DANCRAWL_PUBLIC_URL` | The address customers come back to after paying. Render's `RENDER_EXTERNAL_URL` is used when this is empty. |
| `DANCRAWL_PRO_PRICE_CENTS`, `DANCRAWL_PRO_PAGES`, `DANCRAWL_PACK_PRICE_CENTS`, `DANCRAWL_PACK_PAGES` | Prices and pages (defaults 1900, 20000, 1000, 10000). Run `billing setup` after changing them; existing subscribers keep their price. |
| `DANCRAWL_CREATOR_SHARE_PERCENT`, `DANCRAWL_MIN_PAYOUT_CENTS` | Creators' share (default 50) and the smallest transfer (default 100 cents). |
| `DANCRAWL_TAX_CODE`, `STRIPE_AUTOMATIC_TAX=1` | Stripe Tax, once you have registered (see above). |

## Write your own actor

An actor is a folder under `actors/` with two files. It appears in the dashboard, the command line, the API and Claude at once.

`actors/my-actor/actor.json`

```json
{
  "title": "My actor",
  "description": "What it does.",
  "input": { "required": ["query"], "properties": { "query": { "title": "Query", "type": "string" } } }
}
```

`actors/my-actor/main.js`

```js
export default async function main({ input, log, signal, pushData, setValue, reportStats }) {
  log.info(`Working on ${input.query}`);
  pushData({ query: input.query, answer: 42 }); // one row, or an array of rows
  reportStats({ pagesDone: 1 });
}
```

`actors/pubmed-search` is a complete example that calls an API. Inside an actor you can use the crawler directly: `import { Crawler } from '../../src/engine/crawler.js'`.

## Good to know

- **Protected sites.** Sites behind strong bot protection refuse a plain browser, more so from cloud servers than from home connections. Dan Crawl does not try to disguise itself. It fails fast, marks the result `blocked`, and you can route it through a proxy.
- **Rate limits.** When a site answers 429 ("slow down"), Dan Crawl reports it and does not try again through the browser. Wikipedia in particular limits automated requests from cloud servers; for regular use there, set `DANCRAWL_USER_AGENT` to a name with your contact details, as Wikimedia asks, and let the cache serve repeats.
- **Research tools.** `paper_read` returns the whole text only for open-access papers; for the rest it returns the abstract and the links where the paper can be read. Calls to arXiv are spaced three seconds apart, as arXiv asks.
- **PDFs.** Text PDFs are read with their structure. Scanned PDFs have no text to read (no OCR).
- **Safety when Claude drives.** Web pages can contain text written to steer an AI. Started by Claude or on a public address, Dan Crawl refuses to fetch localhost and private-network addresses, and the tools tell Claude to treat scraped text as data, not instructions.
- **Good manners.** Crawls respect `robots.txt`, honor `Crawl-delay`, and slow down when a site asks. Check a site's terms before collecting from it at scale.

## Where things live

```
src/                reading: scrape, extract, browser, cache, map, search, pdf
src/sources/        research: papers, trials, arxiv
src/engine/         the fast crawler: fetcher, queues, robots, sitemaps, selector extraction
src/platform/       runs, storage, saved sites, schedules, the server, the crawl tools for Claude
src/billing/        selling: Stripe Checkout, plans, page counting, webhooks, creators (Connect)
src/mcp.js          the one MCP server (all 19 tools)
actors/             site-crawler, pubmed-search, and yours
public/index.html   the dashboard (one file, no build step)
bench/              benchmarks
test/               99 tests (Stripe is a local stand-in)
```

## Tests

```bash
npm test
```

99 tests, all against local practice sites and stand-in data services (Stripe included), so they need no internet or keys: reading (static and JavaScript pages, late-loading content, PDFs, tables, caching), structured data, search, the research tools, the crawl engine, the platform and its API, the Claude tools over both connection types, and selling (Checkout, webhooks, page counting, refunds, disputes, restarts, creator payouts).

## Licence

MIT. See [LICENSE](LICENSE).

## Built on

[Playwright](https://playwright.dev) (browser), [linkedom](https://github.com/WebReflection/linkedom) and [cheerio](https://cheerio.js.org) (HTML parsing), [Turndown](https://github.com/mixmark-io/turndown) (HTML to markdown), [undici](https://undici.nodejs.org) (HTTP), [unpdf](https://github.com/unjs/unpdf) (PDF text), [Europe PMC](https://europepmc.org/RestfulWebService), [ClinicalTrials.gov](https://clinicaltrials.gov/data-api/api) and [arXiv](https://info.arxiv.org/help/api/index.html) (research data), [robots-parser](https://github.com/samclarke/robots-parser), and the [MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk). All open source.
