import { DOMParser } from 'linkedom';

// Research papers are archived in an XML format called JATS. This turns one into markdown.

const BOILERPLATE = /^(references|footnotes|associated data|publisher.?s note|supplementary (materials?|information))$/i;
const text = (node) => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();
const child = (node, name) => [...node.children].find((entry) => entry.tagName === name);
const children = (node, name) => [...node.children].filter((entry) => entry.tagName === name);

/** Text of a node with its inline formatting (italic, bold, links) kept. */
function inline(node) {
  let out = '';
  for (const part of node.childNodes) {
    if (part.nodeType === 3) {
      out += part.textContent;
      continue;
    }
    if (part.nodeType !== 1) continue;
    const inner = inline(part);
    switch (part.tagName) {
      case 'italic':
        out += inner.trim() ? `*${inner.trim()}*` : '';
        break;
      case 'bold':
        out += inner.trim() ? `**${inner.trim()}**` : '';
        break;
      case 'ext-link':
      case 'uri': {
        const href = part.getAttribute('xlink:href') || part.getAttribute('href');
        out += href && /^https?:/i.test(href) && inner.trim() !== href ? `[${inner.trim() || href}](${href})` : inner || href || '';
        break;
      }
      case 'break':
        out += ' ';
        break;
      case 'sup':
        out += /^[\d,\s–-]+$/.test(inner) ? `[${inner.trim()}]` : inner; // numeric citation marks
        break;
      default:
        out += inner;
    }
  }
  return out.replace(/\s+/g, ' ');
}

function table(wrap) {
  const label = text(child(wrap, 'label'));
  const caption = text(child(wrap, 'caption'));
  const lines = [`**${[label, caption].filter(Boolean).join(' ')}**`.replace('****', '')];
  const rows = [...wrap.querySelectorAll('tr')].map((row) =>
    [...row.children].filter((cell) => cell.tagName === 'td' || cell.tagName === 'th').map((cell) => inline(cell).trim().replace(/\|/g, '\\|')),
  );
  const width = Math.max(0, ...rows.map((row) => row.length));
  if (width >= 2) {
    rows.forEach((row, index) => {
      while (row.length < width) row.push('');
      lines.push(`| ${row.join(' | ')} |`);
      if (index === 0) lines.push(`| ${row.map(() => '---').join(' | ')} |`);
    });
  }
  const foot = text(child(wrap, 'table-wrap-foot'));
  if (foot) lines.push(foot);
  return lines.filter(Boolean).join('\n');
}

function blocks(node, depth, out, options) {
  for (const part of node.children) {
    switch (part.tagName) {
      case 'title':
      case 'label':
        break; // written by the section that owns them
      case 'sec': {
        const title = text(child(part, 'title'));
        if (!options.references && BOILERPLATE.test(title)) break;
        if (title) out.push(`${'#'.repeat(Math.min(depth + 2, 6))} ${title}`);
        blocks(part, depth + 1, out, options);
        break;
      }
      case 'p': {
        // A paragraph can carry lists, tables and figures inside it: write the text, then those.
        const nested = [...part.children].filter((entry) => ['list', 'table-wrap', 'fig', 'disp-quote'].includes(entry.tagName));
        nested.forEach((entry) => entry.remove());
        const body = inline(part).trim();
        if (body) out.push(body);
        if (nested.length) {
          const holder = { children: nested };
          blocks(holder, depth, out, options);
        }
        break;
      }
      case 'list': {
        const ordered = part.getAttribute('list-type') === 'order';
        const items = children(part, 'list-item').map((item, index) => `${ordered ? `${index + 1}.` : '-'} ${inline(item).trim()}`);
        if (items.length) out.push(items.join('\n'));
        break;
      }
      case 'table-wrap':
        out.push(table(part));
        break;
      case 'fig': {
        const caption = [text(child(part, 'label')), text(child(part, 'caption'))].filter(Boolean).join(' ');
        if (caption) out.push(`*${caption}*`);
        break;
      }
      case 'disp-quote':
        out.push(`> ${inline(part).trim()}`);
        break;
      case 'def-list':
        out.push(
          children(part, 'def-item')
            .map((item) => `- **${text(child(item, 'term'))}**: ${text(child(item, 'def'))}`)
            .join('\n'),
        );
        break;
      case 'disp-formula':
      case 'boxed-text':
      case 'statement': {
        const body = inline(part).trim();
        if (body) out.push(body);
        break;
      }
      case 'ref-list':
        if (options.references) {
          out.push('## References');
          out.push(
            [...part.querySelectorAll('ref')]
              .map((ref, index) => `${index + 1}. ${text(ref.querySelector('mixed-citation, element-citation') || ref)}`)
              .join('\n'),
          );
        }
        break;
      default:
        break; // supplementary files, graphics and other non-text parts
    }
  }
}

/**
 * Full text of a paper (JATS XML) as markdown: title, authors, abstract and every section.
 * @param {string} xml
 * @param {object} [options]
 * @param {boolean} [options.references] Include the reference list. Default false.
 */
export function jatsToMarkdown(xml, { references = false } = {}) {
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  const article = doc.querySelector('article');
  if (!article) return '';
  const options = { references };
  const out = [];

  const title = text(article.querySelector('front article-title'));
  if (title) out.push(`# ${title}`);

  const authors = [...article.querySelectorAll('front contrib[contrib-type="author"] name')]
    .map((name) => [text(child(name, 'given-names')), text(child(name, 'surname'))].filter(Boolean).join(' '))
    .filter(Boolean);
  if (authors.length) out.push(authors.length > 12 ? `${authors.slice(0, 12).join(', ')}, and ${authors.length - 12} more` : authors.join(', '));

  const journal = text(article.querySelector('front journal-title'));
  const year = text(article.querySelector('front pub-date year'));
  if (journal || year) out.push([journal, year].filter(Boolean).join(', '));

  const abstract = article.querySelector('front abstract');
  if (abstract) {
    out.push('## Abstract');
    blocks(abstract, 1, out, options);
  }

  const body = child(article, 'body');
  if (body) blocks(body, 0, out, options);
  const back = child(article, 'back');
  if (back) blocks(back, 0, out, options);

  return out.filter(Boolean).join('\n\n').replace(/\n{3,}/g, '\n\n').trim();
}
