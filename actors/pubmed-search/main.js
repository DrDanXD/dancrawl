// PubMed Search: a custom actor in about 60 lines.
// It uses NCBI's public E-utilities API (https://www.ncbi.nlm.nih.gov/books/NBK25501/), which allows
// 3 requests per second without an API key, so batches are spaced out.

import { load } from 'cheerio/slim';
import { Fetcher } from '../../src/engine/fetcher.js';

const API = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export default async function main({ input, log, signal, pushData, reportStats, setStatus }) {
  const max = Math.min(Math.max(1, Number(input.maxResults) || 50), 5000);
  const fetcher = new Fetcher({ userAgent: 'Dan Crawl/0.1 (pubmed-search actor)' });
  try {
    const search = await fetcher.fetch(
      `${API}/esearch.fcgi?db=pubmed&retmode=json&retmax=${max}&sort=${input.sort === 'pub_date' ? 'pub_date' : 'relevance'}&term=${encodeURIComponent(input.query)}`,
      { expect: 'any', signal },
    );
    if (search.status !== 200) throw new Error(`PubMed search failed (HTTP ${search.status})`);
    const result = JSON.parse(search.text).esearchresult;
    const ids = result.idlist || [];
    log.info(`"${input.query}": ${result.count} papers match, fetching ${ids.length}`);

    let done = 0;
    for (let i = 0; i < ids.length && !signal.aborted; i += 100) {
      await sleep(400);
      const batch = await fetcher.fetch(`${API}/efetch.fcgi?db=pubmed&retmode=xml&id=${ids.slice(i, i + 100).join(',')}`, { expect: 'any', signal });
      if (batch.status !== 200) throw new Error(`PubMed fetch failed (HTTP ${batch.status})`);
      const $ = load(batch.text, { xml: true });
      const rows = $('PubmedArticle')
        .toArray()
        .map((el) => {
          const a = $(el);
          const pmid = a.find('MedlineCitation > PMID').first().text();
          const date = a.find('JournalIssue PubDate');
          return {
            pmid,
            title: a.find('ArticleTitle').text().trim(),
            authors: a.find('AuthorList > Author').toArray().map((au) => `${$(au).find('ForeName').text()} ${$(au).find('LastName').text()}`.trim()).filter(Boolean),
            journal: a.find('Journal > Title').text(),
            published: [date.find('Year').text(), date.find('Month').text(), date.find('Day').text()].filter(Boolean).join(' ') || date.find('MedlineDate').text(),
            abstract: a.find('Abstract > AbstractText').toArray().map((t) => $(t).text().trim()).join('\n\n'),
            doi: a.find('ArticleIdList > ArticleId[IdType="doi"]').first().text() || null,
            url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
          };
        });
      pushData(rows);
      done += rows.length;
      reportStats({ pagesDone: done });
      setStatus(`${done} of ${ids.length} papers`);
    }
    return { pagesDone: done, totalMatches: Number(result.count) };
  } finally {
    await fetcher.close();
  }
}
