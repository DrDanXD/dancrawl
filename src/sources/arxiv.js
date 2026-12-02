import { DOMParser } from 'linkedom';
import { InputError } from '../util.js';
import { compact, fetchApi } from './http.js';

// arXiv, through its official API. arXiv asks clients to leave three seconds between calls.
const base = () => process.env.DANCRAWL_ARXIV_URL || 'https://export.arxiv.org/api/query';
const gapMs = () => Number(process.env.DANCRAWL_ARXIV_GAP_MS ?? 3000);

const tidy = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const first = (entry, name) => [...entry.children].find((node) => node.tagName === name);
const all = (entry, name) => [...entry.children].filter((node) => node.tagName === name);

/** Plain words become "every word must appear"; arXiv field syntax (ti:, au:, cat: ...) passes through. */
function toQuery(text, category) {
  const words = tidy(text);
  let expression = words;
  if (!/\b(all|ti|au|abs|co|jr|cat|rn|id):/.test(words)) {
    expression = (words.match(/"[^"]+"|\S+/g) || []).map((term) => `all:${term}`).join(' AND ');
  }
  return category ? `(${expression}) AND cat:${category}` : expression;
}

/**
 * Search arXiv preprints (physics, maths, computer science, quantitative biology and more).
 *
 * @param {string} text
 * @param {object} [options]
 * @param {number} [options.limit]    Default 10, at most 100.
 * @param {'relevance'|'date'} [options.sort] Default relevance.
 * @param {string} [options.category] arXiv category, e.g. "cs.LG" or "q-bio.NC".
 * @param {number} [options.maxAge]
 * @returns {Promise<{total: number, results: object[]}>}
 */
export async function searchArxiv(text, { limit = 10, sort = 'relevance', category, maxAge } = {}) {
  if (!tidy(text)) throw new InputError('A search query is required');
  if (sort !== 'relevance' && sort !== 'date') throw new InputError('sort must be relevance or date');

  const url = new URL(base());
  url.searchParams.set('search_query', toQuery(text, category));
  url.searchParams.set('max_results', String(Math.min(Math.max(Number(limit) || 10, 1), 100)));
  url.searchParams.set('sortBy', sort === 'date' ? 'submittedDate' : 'relevance');
  url.searchParams.set('sortOrder', 'descending');

  const xml = await fetchApi(url.href, { maxAge, gapMs: gapMs() });
  const doc = new DOMParser().parseFromString(xml, 'text/xml');
  const feed = doc.querySelector('feed');
  if (!feed) throw new Error('arXiv sent an answer that could not be read');

  const results = all(feed, 'entry').map((entry) => {
    const id = tidy(first(entry, 'id')?.textContent).replace(/^https?:\/\/arxiv\.org\/abs\//, '');
    const links = all(entry, 'link');
    return compact({
      id,
      title: tidy(first(entry, 'title')?.textContent),
      authors: all(entry, 'author').map((author) => tidy(first(author, 'name')?.textContent)).join(', '),
      published: tidy(first(entry, 'published')?.textContent).slice(0, 10),
      updated: tidy(first(entry, 'updated')?.textContent).slice(0, 10),
      categories: all(entry, 'category').map((node) => node.getAttribute('term')),
      abstract: tidy(first(entry, 'summary')?.textContent),
      comment: tidy(first(entry, 'arxiv:comment')?.textContent),
      journal: tidy(first(entry, 'arxiv:journal_ref')?.textContent),
      doi: tidy(first(entry, 'arxiv:doi')?.textContent),
      url: `https://arxiv.org/abs/${id}`,
      pdf: links.find((link) => link.getAttribute('title') === 'pdf')?.getAttribute('href') || `https://arxiv.org/pdf/${id}`,
    });
  });
  // The feed's own error entries carry no authors.
  if (results.length === 1 && /^Error$/i.test(results[0].title)) throw new InputError(`arXiv rejected the query: ${results[0].abstract}`);

  return { total: Number(tidy(first(feed, 'opensearch:totalResults')?.textContent)) || results.length, results };
}
