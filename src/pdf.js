import { InputError, normalizeUrl } from './util.js';

const SECTION_NAMES =
  /^(abstract|introduction|background|related work|methods?|materials and methods|results|discussion|conclusions?|references|bibliography|acknowledge?ments?|appendix|supplementary materials?)$/i;
const NUMBERED = /^(\d+(?:\.\d+){0,3})\.?\s+[A-Z]/;
const PAGE_NUMBER = /^(page\s+)?\d{1,4}(\s+of\s+\d{1,4})?$/i;
// "self-" at a line end is a real hyphen; "transfor-" is the typesetter splitting a word.
const KEEPS_HYPHEN =
  /(?:^|[\s(])(?:self|cross|well|state|end|long|short|high|low|real|large|small|fine|single|double|first|second|third|one|two|three|four|five|non|encoder|decoder|sequence|word|character|open)-$/i;

const tidy = (text) => text.replace(/\s+/g, ' ').trim();
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** Group a page's text fragments into visual lines, each with its dominant font size. */
function toLines(items) {
  const lines = [];
  let line = null;
  for (const item of items) {
    if (!item.str) continue;
    const size = item.fontSize || item.height || 0;
    const sameLine =
      line &&
      Math.abs(item.y - line.y) <= 0.6 * Math.max(size, line.size) &&
      item.x + item.width >= line.x - size; // text that jumps back to the left is a different run
    if (!sameLine) {
      line = { x: item.x, y: item.y, endX: item.x, size, text: '', weights: new Map() };
      lines.push(line);
    }
    const gap = item.x - line.endX;
    if (line.text && (gap > 0.25 * size || gap < -0.5 * size) && !/\s$/.test(line.text) && !/^\s/.test(item.str)) line.text += ' ';
    line.text += item.str;
    line.x = Math.min(line.x, item.x);
    line.endX = Math.max(line.endX, item.x + item.width);
    const weight = item.str.trim().length;
    line.weights.set(size, (line.weights.get(size) || 0) + weight);
    // Superscripts and footnote marks must not decide the size of the line.
    line.size = [...line.weights].sort((a, b) => b[1] - a[1])[0][0];
  }
  for (const entry of lines) entry.text = tidy(entry.text);
  return lines.filter((entry) => entry.text);
}

/** Group lines into blocks (paragraphs, headings) by spacing and font size. */
function toBlocks(lines, pitch) {
  const blocks = [];
  let block = null;
  for (const line of lines) {
    const previous = block?.lines.at(-1);
    const gap = previous ? previous.y - line.y : Infinity;
    const size = previous ? Math.max(line.size, previous.size) : line.size;
    const continues = previous && Math.abs(line.size - previous.size) < 0.7 && gap > 0 && gap <= pitch * 1.3 * size;
    if (!continues) {
      block = { lines: [], size: line.size };
      blocks.push(block);
    }
    block.lines.push(line);
  }
  for (const entry of blocks) {
    // Words split across lines by the typesetter are joined back; other lines get a space.
    entry.text = entry.lines.reduce((text, line) => {
      if (!text) return line.text;
      const splitWord =
        /[a-z]-$/.test(text) && /^[a-z]/.test(line.text) && !KEEPS_HYPHEN.test(text) && !/^[a-z]+-/.test(line.text);
      if (splitWord) return text.slice(0, -1) + line.text;
      return /-$/.test(text) && /^[a-z]/.test(line.text) ? text + line.text : `${text} ${line.text}`;
    }, '');
  }
  return blocks;
}

function headingLevel(block, bodySize, count) {
  const { text } = block;
  // Preprint stamps and figure labels are large, but they are not headings. Real headings do not repeat.
  if (/^arXiv:\d/i.test(text) || count > 1) return 0;
  const numbered = block.lines.length === 1 && text.length <= 90 && !/[.,;:]$/.test(text) && NUMBERED.exec(text);
  if (numbered) return Math.min(1 + numbered[1].split('.').length, 5);
  if (SECTION_NAMES.test(text)) return 2;
  const ratio = block.size / bodySize;
  if (block.lines.length <= 2 && text.length <= 120 && /[A-Za-z]{3}/.test(text) && ratio >= 1.15) {
    return ratio >= 1.6 ? 1 : ratio >= 1.3 ? 2 : 3;
  }
  return 0;
}

/** Text fragments with positions -> markdown with headings and reflowed paragraphs. */
export function layoutToMarkdown(pages) {
  const pageLines = pages.map(toLines);
  const all = pageLines.flat();
  if (!all.length) return '';

  // Body text is the font size that carries the most characters.
  const bySize = new Map();
  for (const line of all) {
    const size = Math.round(line.size * 2) / 2;
    bySize.set(size, (bySize.get(size) || 0) + line.text.length);
  }
  const bodySize = [...bySize].sort((a, b) => b[1] - a[1])[0][0] || 10;

  // Normal line spacing, as a multiple of the font size. A bigger gap starts a new paragraph.
  const ratios = [];
  for (const lines of pageLines) {
    for (let index = 1; index < lines.length; index++) {
      const ratio = (lines[index - 1].y - lines[index].y) / lines[index].size;
      if (Math.abs(lines[index].size - lines[index - 1].size) < 0.3 && ratio > 0.8 && ratio < 3) ratios.push(ratio);
    }
  }
  const pitch = ratios.length ? median(ratios) : 1.2;

  const pageBlocks = pageLines.map((lines) => toBlocks(lines, pitch));

  // Running headers, footers and page numbers repeat on most pages: drop them.
  const seenOn = new Map();
  for (const blocks of pageBlocks) {
    for (const text of new Set(blocks.map((block) => block.text))) seenOn.set(text, (seenOn.get(text) || 0) + 1);
  }
  const repeated = (text) => pages.length >= 4 && seenOn.get(text) >= Math.max(3, 0.6 * pages.length);

  const seenIn = new Map();
  for (const block of pageBlocks.flat()) seenIn.set(block.text, (seenIn.get(block.text) || 0) + 1);

  const out = [];
  let hasTitle = false;
  for (const block of pageBlocks.flat()) {
    if (PAGE_NUMBER.test(block.text) || repeated(block.text)) continue;
    let level = headingLevel(block, bodySize, seenIn.get(block.text));
    if (level === 1) {
      if (hasTitle) level = 2;
      hasTitle = true;
    }
    out.push(level ? `${'#'.repeat(level)} ${block.text}` : block.text);
  }
  return out.join('\n\n');
}

/** PDF bytes -> markdown, links and metadata. */
export async function readPdf(buffer, url) {
  const { extractLinks, extractText, extractTextItems, getDocumentProxy, getMeta } = await import('unpdf');
  let pdf;
  let markdown;
  let numPages;
  try {
    pdf = await getDocumentProxy(new Uint8Array(buffer));
    numPages = pdf.numPages;
    try {
      markdown = layoutToMarkdown((await extractTextItems(pdf)).items);
    } catch {
      // Unusual layout data: fall back to plain text, page by page.
      const { text } = await extractText(pdf, { mergePages: false });
      markdown = text.map((page) => page.trim()).filter(Boolean).join('\n\n');
    }
  } catch (error) {
    throw new InputError(`Could not read the PDF at ${url}: ${error.message}`);
  }

  const { info = {} } = await getMeta(pdf).catch(() => ({}));
  const links = await extractLinks(pdf)
    .then((found) => [...new Set(found.links.flat().map((link) => normalizeUrl(link)).filter(Boolean))])
    .catch(() => []);

  const metadata = { numPages };
  const title = typeof info.Title === 'string' ? info.Title.trim() : '';
  if (title.length > 2) metadata.title = title;
  if (typeof info.Author === 'string' && info.Author.trim()) metadata.author = info.Author.trim();
  if (!markdown) metadata.warning = 'This PDF has no text layer (it is probably a scan). OCR is not supported.';
  if (markdown && metadata.title && !/^# /m.test(markdown.slice(0, 1500))) markdown = `# ${metadata.title}\n\n${markdown}`;
  return { markdown, html: '', links, metadata };
}
