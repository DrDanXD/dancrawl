import { InputError } from '../util.js';
import { compact, fetchJson } from './http.js';

// ClinicalTrials.gov, through its official API (version 2).
const base = () => process.env.DANCRAWL_CTGOV_URL || 'https://clinicaltrials.gov/api/v2';

const STATUSES = [
  'RECRUITING', 'NOT_YET_RECRUITING', 'ENROLLING_BY_INVITATION', 'ACTIVE_NOT_RECRUITING',
  'COMPLETED', 'SUSPENDED', 'TERMINATED', 'WITHDRAWN', 'UNKNOWN',
];
const PHASES = { 0: 'EARLY_PHASE1', 1: 'PHASE1', 2: 'PHASE2', 3: 'PHASE3', 4: 'PHASE4' };
const SORTS = { updated: 'LastUpdatePostDate:desc', started: 'StartDate:desc' };

const list = (value) => [value].flat().flatMap((entry) => String(entry ?? '').split(',')).map((entry) => entry.trim()).filter(Boolean);
const date = (struct) => (struct?.date ? `${struct.date}${struct.type === 'ESTIMATED' ? ' (estimated)' : ''}` : undefined);

function summary(study) {
  const p = study.protocolSection ?? {};
  const id = p.identificationModule ?? {};
  return compact({
    nctId: id.nctId,
    title: id.briefTitle,
    status: p.statusModule?.overallStatus,
    phases: p.designModule?.phases,
    studyType: p.designModule?.studyType,
    conditions: p.conditionsModule?.conditions,
    interventions: (p.armsInterventionsModule?.interventions ?? []).map((item) => `${item.type}: ${item.name}`),
    sponsor: p.sponsorCollaboratorsModule?.leadSponsor?.name,
    enrollment: p.designModule?.enrollmentInfo?.count,
    start: date(p.statusModule?.startDateStruct),
    primaryCompletion: date(p.statusModule?.primaryCompletionDateStruct),
    completion: date(p.statusModule?.completionDateStruct),
    lastUpdate: p.statusModule?.lastUpdatePostDateStruct?.date,
    hasResults: study.hasResults || undefined,
    url: id.nctId ? `https://clinicaltrials.gov/study/${id.nctId}` : undefined,
  });
}

/**
 * Search registered clinical trials.
 *
 * @param {object} options At least one of query, condition, intervention.
 * @param {string} [options.query]        Free text: sponsor, drug, outcome, anything.
 * @param {string} [options.condition]    Disease or condition, e.g. "Alzheimer Disease".
 * @param {string} [options.intervention] Drug, device or procedure, e.g. "rapamycin".
 * @param {string|string[]} [options.status] e.g. "RECRUITING", or several.
 * @param {string|number|Array} [options.phase] 1-4, 0 for early phase 1, or several.
 * @param {'relevance'|'updated'|'started'} [options.sort] Default relevance.
 * @param {number} [options.limit]        Default 10, at most 100.
 * @param {string} [options.pageToken]    From a previous answer, for the next page.
 * @param {number} [options.maxAge]
 * @returns {Promise<{total: number, nextPageToken?: string, results: object[]}>}
 */
export async function searchTrials(options = {}) {
  const { query, condition, intervention, status, phase, sort = 'relevance', limit = 10, pageToken, maxAge } = options;
  if (![query, condition, intervention].some((value) => String(value ?? '').trim())) {
    throw new InputError('Give a query, a condition or an intervention');
  }
  if (sort !== 'relevance' && !SORTS[sort]) throw new InputError('sort must be relevance, updated or started');

  const url = new URL(`${base()}/studies`);
  if (query) url.searchParams.set('query.term', query);
  if (condition) url.searchParams.set('query.cond', condition);
  if (intervention) url.searchParams.set('query.intr', intervention);

  const statuses = list(status).map((entry) => entry.toUpperCase().replace(/[\s-]+/g, '_'));
  const unknown = statuses.find((entry) => !STATUSES.includes(entry));
  if (unknown) throw new InputError(`Unknown status "${unknown}". Use: ${STATUSES.join(', ')}`);
  if (statuses.length) url.searchParams.set('filter.overallStatus', statuses.join(','));

  const phases = list(phase).map((entry) => {
    const key = entry.toUpperCase().replace(/[\s-]+/g, '_').replace(/^PHASE_?/, '');
    const name = PHASES[key] || (key === 'EARLY_1' || key === 'EARLY_PHASE1' ? 'EARLY_PHASE1' : null);
    if (!name) throw new InputError(`Unknown phase "${entry}". Use 1, 2, 3, 4, or 0 for early phase 1`);
    return name;
  });
  if (phases.length) url.searchParams.set('filter.advanced', `AREA[Phase](${phases.join(' OR ')})`);

  if (SORTS[sort]) url.searchParams.set('sort', SORTS[sort]);
  url.searchParams.set('pageSize', String(Math.min(Math.max(Number(limit) || 10, 1), 100)));
  url.searchParams.set('countTotal', 'true');
  if (pageToken) url.searchParams.set('pageToken', pageToken);

  const data = await fetchJson(url.href, { maxAge });
  return compact({
    total: data.totalCount ?? 0,
    nextPageToken: data.nextPageToken,
    results: (data.studies ?? []).map(summary),
  });
}

/**
 * Everything on record for one trial: design, who can join, arms, outcomes, sites.
 * @param {string} reference NCT number, or a link containing one.
 */
export async function getTrial(reference, { maxAge } = {}) {
  const nctId = /NCT\d{8}/i.exec(String(reference ?? ''))?.[0].toUpperCase();
  if (!nctId) throw new InputError('Give an NCT number such as NCT04629495');

  let study;
  try {
    study = await fetchJson(`${base()}/studies/${nctId}`, { maxAge });
  } catch (error) {
    if (error.status === 404) throw new InputError(`No trial found with the number ${nctId}`);
    throw error;
  }
  const p = study.protocolSection ?? {};
  const design = p.designModule?.designInfo ?? {};
  const eligibility = p.eligibilityModule ?? {};
  const sites = p.contactsLocationsModule?.locations ?? [];
  const outcome = (item) => compact({ measure: item.measure, timeFrame: item.timeFrame, description: item.description });

  return compact({
    ...summary(study),
    officialTitle: p.identificationModule?.officialTitle,
    collaborators: (p.sponsorCollaboratorsModule?.collaborators ?? []).map((item) => item.name),
    summary: p.descriptionModule?.briefSummary,
    description: p.descriptionModule?.detailedDescription,
    design: compact({
      allocation: design.allocation,
      model: design.interventionModel,
      masking: design.maskingInfo?.masking,
      purpose: design.primaryPurpose,
    }),
    arms: (p.armsInterventionsModule?.armGroups ?? []).map((arm) =>
      compact({ label: arm.label, type: arm.type, description: arm.description, interventions: arm.interventionNames }),
    ),
    interventionDetails: (p.armsInterventionsModule?.interventions ?? []).map((item) =>
      compact({ type: item.type, name: item.name, description: item.description, otherNames: item.otherNames }),
    ),
    primaryOutcomes: (p.outcomesModule?.primaryOutcomes ?? []).map(outcome),
    secondaryOutcomes: (p.outcomesModule?.secondaryOutcomes ?? []).map(outcome),
    eligibility: compact({
      criteria: eligibility.eligibilityCriteria,
      minimumAge: eligibility.minimumAge,
      maximumAge: eligibility.maximumAge,
      sex: eligibility.sex,
      healthyVolunteers: eligibility.healthyVolunteers,
    }),
    siteCount: sites.length || undefined,
    countries: [...new Set(sites.map((site) => site.country).filter(Boolean))],
    sites: sites.slice(0, 15).map((site) => compact({ facility: site.facility, city: site.city, state: site.state, country: site.country, status: site.status })),
  });
}
