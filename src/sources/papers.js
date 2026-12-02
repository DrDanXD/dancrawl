import { InputError } from '../util.js';
import { compact, fetchApi, fetchJson } from './http.js';
import { jatsToMarkdown } from './jats.js';

// Europe PMC: one free index over PubMed, PubMed Central and preprint servers
// (bioRxiv, medRxiv and others), with abstracts and open-access full text.
const base = () => process.env.DANCRAWL_EPMC_URL || 'https://www.ebi.ac.uk/europepmc/webservices/rest';

const SORTS = { date: 'P_PDATE_D desc', cited: 'CITED desc' };

const plain = (html) =>
  String(html || '')
    .replace(/<h\d[^>]*>\s*([^<]*?)\s*<\/h\d>/gi, ' $1: ') // structured abstracts: "Background: ..."
    .replace(/<\/(p|div)>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x?27;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

function toRecord(item) {
  const preprint = item.source === 'PPR';
  return compact({
    title: plain(item.title).replace(/\.$/, ''),
    authors: item.authorString?.replace(/\.$/, ''),
    journal: preprint ? item.bookOrReportDetails?.publisher : item.journalInfo?.journal?.title,
    date: item.firstPublicationDate || item.pubYear,
    preprint: preprint || undefined,
    doi: item.doi,
    pmid: item.pmid,
    pmcid: item.pmcid,
    id: preprint ? item.id : undefined,
    openAccess: item.isOpenAccess === 'Y' || undefined,
    fullText: item.inEPMC === 'Y' || Boolean(item.fullTextIdList?.fullTextId?.length) || undefined,
    citedBy: item.citedByCount || undefined,
    abstract: plain(item.abstractText),
    url: `https://europepmc.org/article/${item.source}/${item.id}`,
  });
}

async function query(expression, { limit, sort, abstracts = true, maxAge }) {
  const url = new URL(`${base()}/search`);
  url.searchParams.set('query', expression);
  url.searchParams.set('format', 'json');
  url.searchParams.set('resultType', abstracts ? 'core' : 'lite');
  url.searchParams.set('pageSize', String(limit));
  if (sort) url.searchParams.set('sort', sort);
  const data = await fetchJson(url.href, { maxAge });
  return { total: data.hitCount ?? 0, items: data.resultList?.result ?? [] };
}

/**
 * Search papers and preprints.
 *
 * @param {string} text Plain words, or Europe PMC field syntax such as AUTH:"Wyss-Coray T" or TITLE:rapamycin.
 * @param {object} [options]
 * @param {number}  [options.limit]      Default 10, at most 100.
 * @param {number}  [options.from]       Earliest publication year.
 * @param {number}  [options.to]         Latest publication year.
 * @param {boolean} [options.openAccess] Only papers anyone may read in full.
 * @param {'only'|'exclude'} [options.preprints] Only preprints, or no preprints. Default: both.
 * @param {'relevance'|'date'|'cited'} [options.sort] Default relevance.
 * @param {boolean} [options.abstracts]  Include abstracts. Default true.
 * @param {number}  [options.maxAge]     Reuse an answer up to this many milliseconds old.
 * @returns {Promise<{total: number, results: object[]}>}
 */
export async function searchPapers(text, options = {}) {
  const words = String(text ?? '').trim();
  if (!words) throw new InputError('A search query is required');
  const { limit = 10, from, to, openAccess, preprints, sort = 'relevance', abstracts, maxAge } = options;
  if (sort !== 'relevance' && !SORTS[sort]) throw new InputError('sort must be relevance, date or cited');
  if (preprints && preprints !== 'only' && preprints !== 'exclude') throw new InputError('preprints must be "only" or "exclude"');

  const parts = [`(${words})`];
  if (from || to) parts.push(`PUB_YEAR:[${Number(from) || 1800} TO ${Number(to) || 3000}]`);
  if (openAccess) parts.push('OPEN_ACCESS:y');
  if (preprints === 'only') parts.push('SRC:PPR');
  if (preprints === 'exclude') parts.push('NOT SRC:PPR');

  const count = Math.min(Math.max(Number(limit) || 10, 1), 100);
  const { total, items } = await query(parts.join(' AND '), { limit: count, sort: SORTS[sort], abstracts, maxAge });
  return { total, results: items.map(toRecord) };
}

/** Work out which paper is meant from a DOI, PMID, PMCID, preprint id, or a link containing one. */
function lookupFor(reference) {
  const ref = decodeURIComponent(String(reference ?? '').trim());
  if (!ref) throw new InputError('Give a DOI, PMID, PMCID, or a link to the paper');
  const pmcid = /PMC\d+/i.exec(ref)?.[0];
  if (pmcid) return `PMCID:${pmcid.toUpperCase()}`;
  const preprint = /PPR\d+/i.exec(ref)?.[0];
  if (preprint) return `EXT_ID:${preprint.toUpperCase()} AND SRC:PPR`;
  const doi = /10\.\d{4,9}\/[^\s"<>]+/.exec(ref)?.[0].replace(/[.,;)\]]+$/, '');
  if (doi) return `DOI:"${doi}"`;
  const pmid = /(?:pubmed\.ncbi\.nlm\.nih\.gov\/|\/MED\/|^)(\d{1,9})\/?$/.exec(ref)?.[1];
  if (pmid) return `EXT_ID:${pmid} AND SRC:MED`;
  throw new InputError(`Could not find a DOI, PMID or PMCID in "${ref}"`);
}

/**
 * One paper: its details, abstract, where to read it, and the full text as markdown when it is open access.
 *
 * @param {string} reference DOI, PMID, PMCID, Europe PMC preprint id (PPR...), or a link containing one.
 * @param {object} [options]
 * @param {boolean} [options.fullText]   Fetch the full text when available. Default true.
 * @param {boolean} [options.references] Include the reference list in the full text. Default false.
 * @param {number}  [options.maxAge]
 */
export async function getPaper(reference, { fullText = true, references = false, maxAge } = {}) {
  const { items } = await query(lookupFor(reference), { limit: 1, maxAge });
  if (!items.length) throw new InputError(`No paper found for "${reference}"`);
  const item = items[0];
  const paper = toRecord(item);

  paper.links = (item.fullTextUrlList?.fullTextUrl ?? []).map((link) =>
    compact({ url: link.url, kind: link.documentStyle, access: link.availability, site: link.site }),
  );
  if (!paper.links.length) delete paper.links;

  if (fullText) {
    const ids = item.fullTextIdList?.fullTextId ?? (item.pmcid ? [item.pmcid] : []);
    for (const id of ids) {
      try {
        const xml = await fetchApi(`${base()}/${encodeURIComponent(id)}/fullTextXML`, { maxAge, timeout: 60000 });
        const markdown = jatsToMarkdown(xml, { references });
        if (markdown) {
          paper.markdown = markdown;
          break;
        }
      } catch (error) {
        if (error.status !== 404) throw error; // 404 simply means "no full text on file"
      }
    }
  }
  return paper;
}
