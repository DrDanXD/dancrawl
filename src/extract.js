import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import { normalizeUrl } from './util.js';

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
  emDelimiter: '*',
});
turndown.use(gfm);
// Compact list items ("- item" rather than Turndown's "-   item").
turndown.addRule('listItem', {
  filter: 'li',
  replacement(content, node, options) {
    const list = node.parentNode;
    let prefix = `${options.bulletListMarker} `;
    if (list.nodeName === 'OL') {
      const index = Array.prototype.indexOf.call(list.children, node);
      prefix = `${(Number(list.getAttribute('start')) || 1) + index}. `;
    }
    const body = content
      .replace(/^\n+/, '')
      .replace(/\n+$/, '\n')
      .replace(/\n/gm, `\n${' '.repeat(prefix.length)}`);
    return prefix + body + (node.nextSibling && !/\n$/.test(body) ? '\n' : '');
  },
});

// A line break inside a table cell would end the row: keep the cell on one line.
turndown.addRule('tableCell', {
  filter: ['th', 'td'],
  replacement(content, node) {
    const text = content.trim().replace(/\s*\n+\s*/g, '<br>').replace(/(?<!\\)\|/g, '\\|');
    const first = Array.prototype.indexOf.call(node.parentNode.childNodes, node) === 0;
    return `${first ? '| ' : ' '}${text} |`;
  },
});

// Never content.
const NOISE = 'script,style,noscript,template,iframe,svg,canvas,object,embed';

// Page furniture, dropped when only the main content is wanted.
const FURNITURE = [
  'nav', 'aside', 'dialog', 'button', 'input', 'select', 'textarea',
  '[role=navigation]', '[role=dialog]', '[role=search]', '[aria-hidden=true]', '[hidden]',
  '[style*="display:none"]', '[style*="display: none"]',
  '.sidebar', '#sidebar', '.breadcrumb', '.breadcrumbs', '.advertisement', '.ad', '.ads',
  '.cookie-banner', '.cookie-consent', '#cookie-banner', '.newsletter', '.social-share',
  '.share-buttons', '.comments', '#comments', '.related-posts', '.popup', '.modal',
  '.mw-editsection', '.mw-jump-link', '.catlinks',
].join(',');
// Site-wide header and footer. Inside <article> or <main> these hold the title and byline, so they stay.
const PAGE_EDGES = 'header,footer,[role=banner],[role=contentinfo]';
const CONTENT_ROOTS = 'main,article,[role=main]';
// Where a button is the title itself: accordions and reference pages make each heading a button that opens it.
const TITLES = 'h1,h2,h3,h4,h5,h6,summary,dt';
const TITLE_BUTTONS = TITLES.split(',').map((tag) => `${tag} button`).join(',');
// Query parameters that only track the click.
const TRACKING = /^(utm_\w+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|ref_src)$/i;

const textLength = (node) => (node?.textContent ?? '').replace(/\s+/g, ' ').trim().length;

/**
 * Parse HTML into a document that always has <head> and <body>. Browsers add
 * the tags a page leaves out (HTML allows omitting them); this parser does not.
 */
function parse(html) {
  const source = /<html[\s>]/i.test(html) ? html : `<!doctype html><html><head></head><body>${html}</body></html>`;
  const { document } = parseHTML(source);
  const root = document.documentElement;
  if (!root) return document;
  let { head, body } = document;
  if (!head) {
    head = document.createElement('head');
    root.prepend(head);
  }
  if (!body) {
    body = document.createElement('body');
    root.append(body);
  }
  // Content written straight under <html> belongs in the body.
  for (const node of [...root.childNodes]) {
    if (node !== head && node !== body) body.append(node);
  }
  // Document-level tags that ended up in the body belong in the head.
  for (const node of body.querySelectorAll('title,base,meta[name],meta[property],link[rel="canonical"]')) {
    if (!node.closest('svg')) head.append(node);
  }
  return document;
}

/** Absolute URL with tracking parameters removed, or null when it is not a web link. */
function cleanUrl(raw, base) {
  let url;
  try {
    url = new URL(raw, base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  for (const name of [...url.searchParams.keys()]) {
    if (TRACKING.test(name)) url.searchParams.delete(name);
  }
  return url.href;
}

function readMetadata(doc, base) {
  const head = doc.head || doc;
  const meta = (selector) => head.querySelector(selector)?.getAttribute('content')?.trim() || undefined;
  const canonical = head.querySelector('link[rel="canonical"]')?.getAttribute('href');
  const fields = {
    title: doc.title?.trim() || meta('meta[property="og:title"]'),
    description: meta('meta[name="description"]') || meta('meta[property="og:description"]'),
    language: doc.documentElement?.getAttribute('lang') || undefined,
    author: meta('meta[name="author"]'),
    publishedTime: meta('meta[property="article:published_time"]'),
    ogImage: meta('meta[property="og:image"]'),
    canonical: (canonical && normalizeUrl(canonical, base)) || undefined,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value));
}

const rowsOf = (table) => {
  const rows = [];
  for (const child of table.children) {
    if (child.tagName === 'TR') rows.push(child);
    else if (/^(THEAD|TBODY|TFOOT)$/.test(child.tagName)) {
      for (const row of child.children) if (row.tagName === 'TR') rows.push(row);
    }
  }
  return rows;
};
const cellsOf = (row) => [...row.children].filter((cell) => cell.tagName === 'TD' || cell.tagName === 'TH');

/**
 * Make every table something markdown can express, so none falls through as raw HTML.
 *  - A caption becomes a bold line above the table.
 *  - Layout tables (one column, one row, nested, or marked as presentation) become plain blocks.
 *  - Data tables get a proper header section, padded to the table's full width.
 */
function normalizeTables(doc) {
  for (const table of [...doc.querySelectorAll('table')].reverse()) {
    const caption = [...table.children].find((node) => node.tagName === 'CAPTION');
    if (caption) {
      if (caption.textContent.trim()) {
        const line = doc.createElement('p');
        const strong = doc.createElement('strong');
        strong.append(...caption.childNodes);
        line.append(strong);
        table.before(line);
      }
      caption.remove();
    }

    // Rows that hold nothing (a picture that was dropped, a spacer) only add empty lines.
    for (const row of rowsOf(table)) {
      if (!row.textContent.trim() && !row.querySelector('img')) row.remove();
    }
    const rows = rowsOf(table);
    const columns = Math.max(0, ...rows.map((row) => cellsOf(row).length));
    const isLayout =
      /^(presentation|none)$/.test(table.getAttribute('role') || '') ||
      table.querySelector('table') !== null ||
      rows.length < 2 ||
      columns < 2;
    if (isLayout) {
      const block = doc.createElement('div');
      for (const row of rows) {
        for (const cell of cellsOf(row)) {
          const part = doc.createElement('div');
          part.append(...cell.childNodes);
          block.append(part);
        }
      }
      table.replaceWith(block);
      continue;
    }

    // The first row is the header. Markdown needs it in its own section, as wide as the table.
    const [first, ...rest] = rows;
    for (const cell of cellsOf(first)) {
      if (cell.tagName === 'TH') continue;
      const heading = doc.createElement('th');
      heading.append(...cell.childNodes);
      cell.replaceWith(heading);
    }
    for (let width = cellsOf(first).length; width < columns; width++) first.append(doc.createElement('th'));
    const head = doc.createElement('thead');
    const body = doc.createElement('tbody');
    head.append(first);
    body.append(...rest);
    while (table.firstChild) table.firstChild.remove();
    table.append(head, body);
  }
}

/** Remove page furniture, but never a block that holds most of the page's text. */
function prune(root) {
  const total = textLength(root);
  const drop = (node) => {
    if (root.contains(node) && textLength(node) <= 0.5 * total) node.remove();
  };
  // A heading whose only words sit inside a button would lose its text with the button.
  // Keep the words. A small control beside a real title ("Copy link") still goes.
  for (const button of root.querySelectorAll(TITLE_BUTTONS)) {
    const title = button.closest(TITLES);
    const outside = [...title.childNodes].filter((node) => !node.contains(button)).reduce((sum, node) => sum + textLength(node), 0);
    if (outside === 0 && textLength(button) > 0) button.replaceWith(...button.childNodes);
  }
  root.querySelectorAll(FURNITURE).forEach(drop);
  // Language switchers: lists made of links to translations of the same page.
  for (const list of root.querySelectorAll('ul,ol')) {
    const anchors = list.querySelectorAll('a[href]').length;
    if (anchors >= 5 && list.querySelectorAll('a[hreflang]').length >= 0.8 * anchors) drop(list);
  }
  root.querySelectorAll(PAGE_EDGES).forEach((node) => {
    if (!node.closest(CONTENT_ROOTS)) drop(node);
  });
}

/**
 * Pick the part of the page a reader came for. Nothing is guessed away: an
 * "article detector" reads well on news pages but silently drops real content
 * (result counts, tags, pagination) on listings, and losing content is the worse error.
 */
function mainContent(body) {
  prune(body);
  const total = textLength(body);

  // The tightest <main>/<article> that still holds most of the text keeps every heading and table.
  let best = null;
  for (const node of body.querySelectorAll(CONTENT_ROOTS)) {
    const length = textLength(node);
    if (length >= 0.6 * total && (!best || length < best.length)) best = { node, length };
  }
  // No semantic markup (listings, old sites, apps): everything except the furniture.
  return (best ? best.node : body).innerHTML;
}

/**
 * Turn raw HTML into clean markdown plus links and metadata.
 *
 * @param {string} html
 * @param {string} url  Final URL of the page, used to resolve relative links.
 * @param {object} [options]
 * @param {boolean} [options.onlyMainContent] Drop navigation, footers, sidebars. Default true.
 * @param {boolean} [options.images]          Keep images in the markdown. Default true.
 */
export function extract(html, url, { onlyMainContent = true, images = true } = {}) {
  const doc = parse(html);
  const root = doc.body || doc.documentElement;
  if (!root) return { markdown: '', html: '', links: [], metadata: {} };

  const base = normalizeUrl((doc.head || doc).querySelector('base[href]')?.getAttribute('href') || '', url) || url;
  const samePage = normalizeUrl(url);
  const metadata = readMetadata(doc, base);

  // Scripts, styles and embeds first: everything after this walks a smaller tree.
  doc.querySelectorAll(NOISE).forEach((node) => node.remove());

  for (const image of doc.querySelectorAll('img')) {
    if (!images) {
      image.remove();
      continue;
    }
    const lazy = image.getAttribute('data-src') || image.getAttribute('data-lazy-src');
    let source = image.getAttribute('src');
    if (lazy && (!source || source.startsWith('data:'))) source = lazy;
    const absolute = source && !source.startsWith('data:') ? cleanUrl(source, base) : null;
    if (absolute) image.setAttribute('src', absolute);
    else image.remove();
  }

  const links = new Set();
  for (const anchor of doc.querySelectorAll('a')) {
    const raw = anchor.getAttribute('href');
    const href = raw === null ? null : cleanUrl(raw, base);
    if (href) {
      const target = normalizeUrl(href);
      links.add(target);
      // A link to another spot on the same page (footnote, heading anchor) is only noise in markdown.
      if (target === samePage) anchor.removeAttribute('href');
      else anchor.setAttribute('href', href);
    } else if (raw !== null && /^\s*javascript:/i.test(raw)) {
      anchor.removeAttribute('href'); // a button in disguise; mailto: and tel: stay as they are
    }
    // Tooltips mostly repeat the link text, so they go. The exception: one that completes
    // a shortened text ("A Light in the ..." -> "A Light in the Attic") is the real name.
    const tip = anchor.getAttribute('title')?.trim();
    if (tip !== undefined) {
      const text = anchor.textContent.trim();
      const stem = text.replace(/\s*(\.{3}|…)$/, '');
      const shortened = stem !== text && stem.length >= 3 && tip.toLowerCase().startsWith(stem.toLowerCase());
      if (shortened && anchor.children.length === 0) anchor.textContent = tip;
      anchor.removeAttribute('title');
    }
    // Links packed together with no space (tag lists, menus) would read as one word.
    if (anchor.nextSibling?.nodeName === 'A') anchor.after(doc.createTextNode(' '));
    // Icon-only links (heading anchors, social icons) would become "[](url)".
    if (!anchor.firstChild || (!anchor.textContent.trim() && !anchor.querySelector('img'))) anchor.remove();
  }
  normalizeTables(doc);

  const contentHtml = onlyMainContent ? mainContent(root) : root.innerHTML;

  let markdown = turndown
    .turndown(contentHtml)
    .replace(/\u00a0/g, ' ') // non-breaking spaces are plain spaces to a reader
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (onlyMainContent && metadata.title && markdown && !/^#\s/m.test(markdown)) {
    markdown = `# ${metadata.title}\n\n${markdown}`;
  }

  return { markdown, html: contentHtml, links: [...links], metadata };
}
