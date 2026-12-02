// Plain-text views of research results, shared by the MCP server and the command line.

const clip = (text, max) => (text && text.length > max ? `${text.slice(0, max).trimEnd()}…` : text || '');
const join = (parts, separator = ' | ') => parts.filter(Boolean).join(separator);

function paperHead(paper) {
  return [
    join([paper.title, paper.date && `(${paper.date})`], ' '),
    join([paper.authors && clip(paper.authors, 160), paper.journal, paper.preprint && 'preprint'], ' · '),
    join([
      paper.doi && `DOI ${paper.doi}`,
      paper.pmid && `PMID ${paper.pmid}`,
      paper.pmcid,
      paper.id,
      paper.citedBy && `cited by ${paper.citedBy}`,
      paper.openAccess && 'open access',
      paper.fullText && 'full text on file',
    ]),
  ].filter(Boolean);
}

export function formatPapers({ total, results }, { abstractChars = 700 } = {}) {
  if (!results.length) return 'No papers found.';
  const items = results.map((paper, index) => {
    const lines = paperHead(paper);
    if (paper.abstract && abstractChars > 0) lines.push(clip(paper.abstract, abstractChars));
    lines.push(paper.url);
    return `${index + 1}. ${lines.join('\n   ')}`;
  });
  return `${total.toLocaleString('en-US')} papers found. Showing ${results.length}.\n\n${items.join('\n\n')}`;
}

export function formatPaper(paper, { maxChars = 50000 } = {}) {
  const lines = [`# ${paper.title}`, ...paperHead(paper).slice(1), paper.url];
  if (paper.links?.length) {
    lines.push('', 'Where to read it:', ...paper.links.map((link) => `- ${join([link.url, link.kind, link.access], ' · ')}`));
  }
  if (paper.markdown) {
    const body = paper.markdown.length > maxChars
      ? `${paper.markdown.slice(0, maxChars)}\n\n[Truncated: ${paper.markdown.length - maxChars} more characters. Raise maxChars to read on.]`
      : paper.markdown;
    lines.push('', '---', '', body);
  } else {
    if (paper.abstract) lines.push('', '## Abstract', '', paper.abstract);
    lines.push('', 'The full text is not openly available through Europe PMC. Try the scrape tool on one of the links above.');
  }
  return lines.join('\n');
}

function trialHead(trial) {
  return [
    `${trial.nctId}: ${trial.title}`,
    join([trial.status, trial.phases?.join('/'), trial.studyType, trial.enrollment && `${trial.enrollment} participants`, trial.hasResults && 'results posted']),
    join([trial.conditions?.length && `Conditions: ${trial.conditions.join('; ')}`, trial.interventions?.length && `Interventions: ${trial.interventions.join('; ')}`]),
    join([trial.sponsor && `Sponsor: ${trial.sponsor}`, trial.start && `start ${trial.start}`, trial.completion && `completion ${trial.completion}`, trial.lastUpdate && `updated ${trial.lastUpdate}`]),
  ].filter(Boolean);
}

export function formatTrials({ total, results, nextPageToken }) {
  if (!results?.length) return 'No trials found.';
  const items = results.map((trial, index) => `${index + 1}. ${[...trialHead(trial), trial.url].join('\n   ')}`);
  const more = nextPageToken ? `\n\nMore results: pass pageToken "${nextPageToken}".` : '';
  return `${total.toLocaleString('en-US')} trials found. Showing ${results.length}.\n\n${items.join('\n\n')}${more}`;
}

export function formatTrial(trial) {
  const out = [`# ${trialHead(trial)[0]}`, ...trialHead(trial).slice(1), trial.url];
  const section = (title, body) => {
    if (body) out.push('', `## ${title}`, '', body);
  };
  if (trial.officialTitle) out.push(`Official title: ${trial.officialTitle}`);
  if (trial.collaborators?.length) out.push(`Collaborators: ${trial.collaborators.join('; ')}`);
  section('Summary', trial.summary);
  section('Design', trial.design && join(Object.entries(trial.design).map(([key, value]) => `${key}: ${value}`), ' · '));
  section('Arms', trial.arms?.map((arm) => `- **${arm.label}** (${arm.type || 'arm'}): ${join([arm.description, arm.interventions?.join('; ')], ' — ')}`).join('\n'));
  section('Interventions', trial.interventionDetails?.map((item) => `- **${item.type}: ${item.name}**${item.description ? ` — ${item.description}` : ''}`).join('\n'));
  const outcomes = (list) => list?.map((item) => `- ${join([item.measure, item.timeFrame], ' · ')}${item.description ? `\n  ${clip(item.description, 400)}` : ''}`).join('\n');
  section('Primary outcomes', outcomes(trial.primaryOutcomes));
  section('Secondary outcomes', outcomes(trial.secondaryOutcomes));
  if (trial.eligibility) {
    const who = join([
      trial.eligibility.minimumAge && `from ${trial.eligibility.minimumAge}`,
      trial.eligibility.maximumAge && `to ${trial.eligibility.maximumAge}`,
      trial.eligibility.sex && `sex: ${trial.eligibility.sex}`,
      trial.eligibility.healthyVolunteers !== undefined && `healthy volunteers: ${trial.eligibility.healthyVolunteers ? 'yes' : 'no'}`,
    ]);
    section('Who can join', join([who, trial.eligibility.criteria], '\n\n'));
  }
  if (trial.siteCount) {
    const sites = trial.sites.map((site) => `- ${join([site.facility, site.city, site.state, site.country, site.status], ', ')}`).join('\n');
    const rest = trial.siteCount > trial.sites.length ? `\n- and ${trial.siteCount - trial.sites.length} more` : '';
    section(`Sites (${trial.siteCount}, in ${trial.countries.join(', ')})`, sites + rest);
  }
  section('Detailed description', clip(trial.description, 6000));
  return out.join('\n');
}

export function formatArxiv({ total, results }, { abstractChars = 700 } = {}) {
  if (!results.length) return 'No arXiv papers found.';
  const items = results.map((paper, index) => {
    const lines = [
      join([paper.title, `(${paper.published})`], ' '),
      join([clip(paper.authors, 160), paper.categories?.join(', '), paper.journal], ' · '),
    ];
    if (paper.abstract && abstractChars > 0) lines.push(clip(paper.abstract, abstractChars));
    lines.push(join([paper.url, `PDF: ${paper.pdf}`, paper.doi && `DOI ${paper.doi}`]));
    return `${index + 1}. ${lines.join('\n   ')}`;
  });
  return `${total.toLocaleString('en-US')} arXiv papers found. Showing ${results.length}.\n\n${items.join('\n\n')}`;
}
