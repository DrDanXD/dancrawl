// Turn raw HTML into clean data: metadata, main content as markdown or text, links,
// structured data, and any custom fields you ask for by CSS selector.

import { load } from 'cheerio/slim';
import { normalizeUrl } from './url.js';

export function parseHtml(html) {
  return load(html);
}

const collapse = (s) => s.replace(/\s+/g, ' ').trim();

function absolute(href, base) {
  if (!href) return null;
  try {
    const u = new URL(href.trim(), base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

function baseUrl($, pageUrl) {
  const href = $('base[href]').attr('href');
  return (href && absolute(href, pageUrl)) || pageUrl;
}

/** Every distinct page link on the page, normalized. Call this before extractPage. */
export function extractLinks($, pageUrl) {
  const base = baseUrl($, pageUrl);
  const out = new Set();
  $('a[href]').each((_, el) => {
    const href = el.attribs.href;
    if (!href || href[0] === '#') return;
    const url = normalizeUrl(href, base);
    if (url) out.add(url);
  });
  return [...out];
}

/** Rough count of the text a visitor would see, measured on the raw HTML string. */
export function visibleTextLength(html) {
  const at = html.search(/<body[\s>]/i);
  const body = at >= 0 ? html.slice(at) : html;
  return body
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim().length;
}

/**
 * Does this page look like an empty shell that JavaScript fills in later?
 * If so, plain HTTP is not enough and the page needs a real browser.
 */
export function looksJsRendered(html) {
  if (html.length > 600_000 || !/<script[\s>]/i.test(html)) return false;
  const len = visibleTextLength(html);
  if (len < 200) return true;
  if (len < 1000 && /<noscript[\s\S]{0,400}?(enable|requires?|turn on|need)\s+javascript/i.test(html)) return true;
  if (len < 500 && /<div[^>]+id=["'](root|app|__next|__nuxt|svelte)["'][^>]*>\s*<\/div>/i.test(html)) return true;
  return false;
}

// ---------- markdown / text rendering ----------

const BLOCK = new Set([
  'p', 'div', 'section', 'article', 'main', 'header', 'footer', 'aside', 'figure', 'figcaption',
  'address', 'details', 'summary', 'dl', 'dt', 'dd', 'form', 'fieldset', 'tr', 'tbody', 'thead',
]);

// List indentation is written with this placeholder and turned into spaces at the very end,
// so cleanup can strip stray leading spaces without flattening nested lists.
const PAD = '\u0001';
const PAD_PREFIX = /^\u0001+/;

/** Clean up line by line, leaving fenced code untouched. */
function tidy(s) {
  const out = [];
  let fenced = false;
  let blank = 0;
  for (let line of s.split('\n')) {
    const bare = line.replace(PAD_PREFIX, '');
    const isFence = bare.startsWith('```');
    if (isFence) fenced = !fenced;
    if (!fenced || isFence) {
      line = line.replace(/[ \t]+$/, '');
      if (line[0] !== PAD) line = line.replace(/^[ \t]+/, '');
      line = line.replace(/(\S) {2,}(?=\S)/g, '$1 ');
      if (!line.trim()) {
        if (++blank > 1) continue;
        line = '';
      } else {
        blank = 0;
      }
    }
    out.push(line);
  }
  return out.join('\n').trim();
}

function wrap(text, mark) {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
  return m[2] ? `${m[1]}${mark}${m[2]}${mark}${m[3]}` : text;
}

function render(node, st) {
  if (node.type === 'text') return st.pre ? node.data : node.data.replace(/\s+/g, ' ');
  if (node.type !== 'tag') return '';
  const tag = node.name;
  const kids = (n = node) => {
    let s = '';
    for (const c of n.children) s += render(c, st);
    return s;
  };

  switch (tag) {
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
      const t = collapse(kids());
      if (!t) return '';
      return `\n\n${st.plain ? '' : `${'#'.repeat(Number(tag[1]))} `}${t}\n\n`;
    }
    case 'br':
      return '\n';
    case 'hr':
      return st.plain ? '\n\n' : '\n\n---\n\n';
    case 'strong': case 'b':
      return st.plain || st.pre ? kids() : wrap(kids(), '**');
    case 'em': case 'i':
      return st.plain || st.pre ? kids() : wrap(kids(), '*');
    case 'code': {
      if (st.pre || st.plain) return kids();
      const t = kids().trim();
      return t ? `\`${t}\`` : '';
    }
    case 'pre': {
      const was = st.pre;
      st.pre = true;
      const t = kids().replace(/^\n+|\s+$/g, '');
      st.pre = was;
      if (!t) return '';
      return st.plain ? `\n\n${t}\n\n` : `\n\n\`\`\`\n${t}\n\`\`\`\n\n`;
    }
    case 'a': {
      const inner = kids();
      const text = collapse(inner);
      if (!text) return '';
      if (st.plain) return inner;
      const href = absolute(node.attribs.href, st.base);
      return href ? `[${text}](${href})` : text;
    }
    case 'blockquote': {
      const t = tidy(kids());
      if (!t) return '';
      return `\n\n${st.plain ? t : t.split('\n').map((l) => `> ${l}`).join('\n')}\n\n`;
    }
    case 'ul': case 'ol': {
      let i = 0;
      let out = '';
      st.listDepth++;
      for (const c of node.children) {
        if (c.type !== 'tag' || c.name !== 'li') continue;
        i++;
        const t = tidy(kids(c));
        if (!t) continue;
        const bullet = tag === 'ol' ? `${i}. ` : '- ';
        const pad = PAD.repeat(bullet.length);
        out += `${bullet}${t.split('\n').filter((l, j) => j === 0 || l.trim()).map((l, j) => (j === 0 ? l : pad + l)).join('\n')}\n`;
      }
      st.listDepth--;
      if (!out) return '';
      return st.listDepth > 0 ? `\n${out}` : `\n\n${out}\n`;
    }
    case 'li':
      return `\n- ${collapse(kids())}\n`;
    case 'table': {
      const rows = [];
      const walk = (n) => {
        for (const c of n.children || []) {
          if (c.type !== 'tag') continue;
          if (c.name === 'tr') {
            const cells = c.children
              .filter((x) => x.type === 'tag' && (x.name === 'td' || x.name === 'th'))
              .map((x) => collapse(kids(x)).replace(/\|/g, '\\|'));
            if (cells.some(Boolean)) rows.push(cells);
          } else if (c.name !== 'table') {
            walk(c);
          }
        }
      };
      walk(node);
      if (!rows.length) return '';
      if (st.plain) return `\n\n${rows.map((r) => r.join('\t')).join('\n')}\n\n`;
      const width = Math.max(...rows.map((r) => r.length));
      const line = (r) => `| ${Array.from({ length: width }, (_, k) => r[k] || '').join(' | ')} |`;
      return `\n\n${line(rows[0])}\n| ${Array(width).fill('---').join(' | ')} |\n${rows.slice(1).map(line).join('\n')}\n\n`;
    }
    case 'img': case 'picture': case 'video': case 'audio': case 'canvas': case 'button': case 'select': case 'input': case 'textarea':
      return '';
    default: {
      const t = kids();
      return BLOCK.has(tag) ? `\n\n${t}\n\n` : t;
    }
  }
}

/** Pick the part of the page that holds the real content and drop menus, footers and scripts. */
function mainContent($) {
  $('script, style, noscript, template, svg, iframe, link, meta').remove();
  let root = null;
  for (const sel of ['main', 'article', '[role="main"]', '#main-content', '#content', '#main', '.content']) {
    const els = $(sel);
    if (els.length === 1 && els.text().trim().length > 200) {
      root = els;
      break;
    }
  }
  const isBody = !root;
  if (!root) root = $('body').length ? $('body').first() : $.root();
  root.find('nav, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"], [aria-hidden="true"]').remove();
  if (isBody) {
    root.find('header').each((_, el) => {
      if ($(el).find('h1').length === 0) $(el).remove();
    });
  }
  return root;
}

function renderRoot(root, st) {
  let s = '';
  for (const node of root.toArray()) s += render(node, st);
  return tidy(s).replaceAll(PAD, ' ');
}

// ---------- custom fields ----------

const URL_ATTRS = new Set(['href', 'src', 'data-src', 'action', 'poster']);

function toNumber(text) {
  const m = /-?\d[\d,]*(?:\.\d+)?/.exec(String(text).replace(/\s/g, ''));
  return m ? Number(m[0].replace(/,/g, '')) : null;
}

/**
 * Read one field.
 *   "h1"                         text of the first match
 *   "a.next@href"                an attribute (links and image sources come back absolute)
 *   { selector, attr, all, type } type: "text" | "number" | "html"; all: true returns every match
 */
function pickField($, scope, spec, base) {
  let cfg = typeof spec === 'string' ? { selector: spec } : { ...spec };
  let selector = cfg.selector || '';
  let attr = cfg.attr;
  const at = /^(.*)@([\w:-]+)$/.exec(selector);
  if (!attr && at) {
    selector = at[1].trim();
    attr = at[2];
  }
  let els;
  try {
    els = selector ? (scope ? scope.find(selector) : $(selector)) : scope || $.root();
  } catch {
    return null; // an invalid selector should not kill the page
  }
  const read = (el) => {
    const $el = $(el);
    let v;
    if (attr) v = $el.attr(attr);
    else if (cfg.type === 'html') v = $el.html();
    else v = collapse($el.text());
    if (v == null) return null;
    if (attr && URL_ATTRS.has(attr)) v = absolute(v, base) || v;
    if (cfg.type === 'number') v = toNumber(v);
    return v;
  };
  if (cfg.all) return els.toArray().map(read).filter((v) => v !== null && v !== '');
  return els.length ? read(els[0]) : null;
}

function pickFields($, scope, fields, base) {
  const out = {};
  for (const [name, spec] of Object.entries(fields || {})) out[name] = pickField($, scope, spec, base);
  return out;
}

// ---------- the page record ----------

/**
 * Build the record for one page. This changes the parsed document (it strips scripts and menus),
 * so read links with extractLinks first.
 *
 * Returns { record, rows }. `rows` is set only when `items` is configured: one row per matching element.
 */
export function extractPage($, { url, html = '', formats = ['markdown'], fields, items, links } = {}) {
  const want = new Set(formats);
  const base = baseUrl($, url);

  const meta = {};
  $('meta').each((_, el) => {
    const key = (el.attribs.name || el.attribs.property || '').toLowerCase();
    if (key && el.attribs.content != null && !(key in meta)) meta[key] = el.attribs.content;
  });

  const record = {
    url,
    title: collapse($('title').first().text()) || meta['og:title'] || null,
    description: collapse(meta.description || meta['og:description'] || '') || null,
    canonical: absolute($('link[rel="canonical"]').attr('href'), base),
    lang: $('html').attr('lang') || null,
  };

  if (want.has('jsonLd')) {
    const blocks = [];
    $('script[type="application/ld+json"]').each((_, el) => {
      try {
        blocks.push(JSON.parse($(el).text()));
      } catch {
        // malformed structured data is common; skip it
      }
    });
    record.jsonLd = blocks;
  }
  if (want.has('meta')) record.meta = meta;
  if (want.has('rawHtml')) record.rawHtml = html;

  // Custom fields are read from the full page, before menus and scripts are stripped.
  let rows = null;
  if (items?.selector) {
    rows = [];
    let matches = [];
    try {
      matches = $(items.selector).toArray();
    } catch {
      matches = [];
    }
    for (const el of matches) rows.push(pickFields($, $(el), items.fields, base));
  }
  if (fields && Object.keys(fields).length) Object.assign(record, pickFields($, null, fields, base));

  if (want.has('links')) record.links = links || extractLinks($, url);

  if (want.has('markdown') || want.has('text') || want.has('html')) {
    const root = mainContent($);
    if (want.has('html')) record.html = (root.html() || '').trim();
    if (want.has('markdown')) record.markdown = renderRoot(root, { plain: false, pre: false, listDepth: 0, base });
    if (want.has('text')) record.text = renderRoot(root, { plain: true, pre: false, listDepth: 0, base });
  }

  return { record, rows };
}
