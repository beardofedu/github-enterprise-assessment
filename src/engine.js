import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { checks as builtInChecks } from './checks.js';
import { accessRemediation, combinedAccessRemediation } from './permissions.js';
import { remediationScriptFor } from './remediation-scripts.js';

export const DEFAULT_RUBRIC_PATH = fileURLToPath(new URL('../rubric/well-architected.json', import.meta.url));
export const PROFILES = {
  'well-architected': DEFAULT_RUBRIC_PATH,
  'post-breach': fileURLToPath(new URL('../rubric/post-breach.json', import.meta.url)),
};
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CONFIRMATION_CONTEXT = /^[a-f0-9]{64}$/;
const ANSWERS = new Set(['yes', 'partial', 'no', 'na']);
const SEVERITY = { 3: 'High', 2: 'Medium', 1: 'Low' };
const CONFIRMATION_PROBES = {
  'PB-02': 'credentialAuthorizations',
  'PB-03': 'webhooks',
  'PB-04': 'appInstallations',
  'PB-06': 'auditLogEvents',
};
const fingerprint = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ENTERPRISE_PROBES = ['saml', 'oidc', 'twoFactor', 'ipAllowList', 'auditLogStreams'];
const ORG_PROBES = ['settings', 'rulesets', 'customProperties', 'owners', 'actionsPermissions', 'workflowPermissions', 'runnerGroups', 'selfHostedRunners', 'securityConfigurations', 'securityConfigurationDefaults', 'dependabotCriticalHigh', 'secretScanningOpen', 'communityFiles', 'copilot', 'repos', 'repoSample'];
const SAMPLE_PROBES = ['codeowners', 'workflows'];

function comparisonContext(rubric, evidence, controls, incident) {
  const orgs = Object.entries(evidence.orgs || {}).sort(([a], [b]) => a.localeCompare(b));
  const scopes = orgs.map(([name, org]) => ({
    name,
    inventory: org.repos?.ok ? org.repos.data.items.map((repo) => ({
      name: repo.name, archived: Boolean(repo.archived), fork: Boolean(repo.fork),
    })).sort((a, b) => a.name.localeCompare(b.name)) : null,
    truncated: org.repos?.ok ? Boolean(org.repos.data.truncated) : null,
    sample: org.repoSample?.ok ? org.repoSample.data.map((repo) => repo.name).sort() : null,
  }));
  const failures = [];
  function visit(value, path) {
    if (!value || typeof value !== 'object') return;
    if (value.ok === false) failures.push([path, value.status ?? null, value.error ?? null]);
    if (value.ok === true && value.data?.truncated) failures.push([path, 'truncated']);
    if (Array.isArray(value)) value.forEach((item, index) => visit(item, `${path}/${item?.name ?? index}`));
    else for (const key of Object.keys(value).sort()) visit(value[key], `${path}/${key}`);
  }
  visit(evidence.enterprise, 'enterprise');
  visit(evidence.orgs, 'orgs');
  function missingProbes(value, keys, path) {
    for (const key of keys) if (!value?.[key]) failures.push([`${path}/${key}`, 'not collected']);
  }
  if (evidence.enterprise) missingProbes(evidence.enterprise, ENTERPRISE_PROBES, 'enterprise');
  for (const [name, org] of orgs) {
    missingProbes(org, ORG_PROBES, `orgs/${name}`);
    if (org.repoSample?.ok) {
      for (const repo of org.repoSample.data) missingProbes(repo, SAMPLE_PROBES, `orgs/${name}/repoSample/data/${repo.name}`);
    }
  }
  for (const control of controls) {
    if ((control.source === 'automated' && control.status === 'unknown') || control.source === 'manual-override' || control.source === 'assessor-confirmed') {
      failures.push([`controls/${control.id}`, 'unknown']);
    }
    for (const item of control.details?.breakdown?.items || []) {
      if (item.status === 'unknown') failures.push([`controls/${control.id}/${item.name}`, 'unknown', item.note ?? null]);
    }
  }
  failures.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return {
    rubric: fingerprint(rubric),
    scope: fingerprint({ apiUrl: evidence.meta?.apiUrl ?? null, enterprise: evidence.meta?.enterprise ?? null, discovery: evidence.meta?.orgDiscovery ?? null, scopes }),
    sampling: fingerprint({ sampleSize: evidence.meta?.sampleSize ?? null, maxRepos: evidence.meta?.maxRepos ?? null, sampleStrategy: evidence.meta?.sampleStrategy ?? null, sampleSeed: evidence.meta?.sampleSeed ?? null }),
    availability: fingerprint(failures),
    ...(incident ? { incident: fingerprint({ vectors: incident.vectors.map((v) => v.id).sort(), start: incident.start, end: incident.end }) } : {}),
  };
}

export function loadRubric(path = DEFAULT_RUBRIC_PATH, checks = builtInChecks) {
  const rubric = JSON.parse(readFileSync(path, 'utf8'));
  validateRubric(rubric, checks);
  return rubric;
}

export function validateRubric(rubric, checks = builtInChecks) {
  const pillarIds = new Set(rubric.pillars.map((p) => p.id));
  const seen = new Set();
  for (const c of rubric.controls) {
    if (seen.has(c.id)) throw new Error(`Duplicate control id ${c.id}`);
    seen.add(c.id);
    if (!pillarIds.has(c.pillar)) throw new Error(`Control ${c.id} references unknown pillar '${c.pillar}'`);
    if (!(c.weight > 0)) throw new Error(`Control ${c.id} must have a positive weight`);
    if (c.type === 'automated' && !checks[c.id]) throw new Error(`Automated control ${c.id} has no check implementation`);
    if (c.type === 'manual' && !c.question) throw new Error(`Manual control ${c.id} needs a question`);
    if (!['automated', 'manual'].includes(c.type)) throw new Error(`Control ${c.id} has invalid type '${c.type}'`);
    if (c.confirmable && (c.type !== 'automated' || !c.question)) throw new Error(`Confirmable control ${c.id} must be automated and have a question`);
  }
  const actions = rubric.highRiskAuditActions;
  if (actions !== undefined && (!Array.isArray(actions) || actions.some((x) => typeof x !== 'string' || !/^[a-z_]+(\.[a-z_]+)+$/.test(x)) || new Set(actions).size !== actions.length)) {
    throw new Error('highRiskAuditActions must be a list of unique audit log action names such as hook.create');
  }
  const vectorIds = new Set();
  for (const v of rubric.incidentVectors || []) {
    if (!v.id || vectorIds.has(v.id)) throw new Error(`Incident vector '${v.id}' is missing or duplicated`);
    vectorIds.add(v.id);
    if (!v.name || !Array.isArray(v.controls) || !v.controls.length) throw new Error(`Incident vector ${v.id} needs a name and at least one control`);
    for (const id of v.controls) if (!seen.has(id)) throw new Error(`Incident vector ${v.id} references unknown control ${id}`);
    if (new Set(v.controls).size !== v.controls.length) throw new Error(`Incident vector ${v.id} lists a control more than once`);
  }
}

/** Validates incident intake against the rubric and returns a normalized context, or null when none was given. */
export function resolveIncident(rubric, incident) {
  if (!incident) return null;
  const { vectors = [], start = null, end = null } = incident;
  const known = new Map((rubric.incidentVectors || []).map((v) => [v.id, v]));
  for (const id of vectors) if (!known.has(id)) throw new Error(`Unknown incident vector '${id}'. Known vectors: ${[...known.keys()].join(', ') || 'none'}`);
  for (const [name, value] of [['start', start], ['end', end]]) {
    const parsed = value == null ? NaN : Date.parse(value);
    if (value != null && (!DATE.test(value) || Number.isNaN(parsed) || new Date(parsed).toISOString().slice(0, 10) !== value)) {
      throw new Error(`Incident ${name} date must use YYYY-MM-DD`);
    }
  }
  if (start && end && end < start) throw new Error('Incident end date must not be before the start date');
  const selected = [...new Set(vectors)].map((id) => known.get(id));
  return {
    vectors: selected.map(({ id, name }) => ({ id, name })),
    start,
    end,
    relevantControls: [...new Set(selected.flatMap((v) => v.controls))].sort(),
  };
}

export function normalizeAnswer(raw) {
  if (raw == null) return null;
  const obj = typeof raw === 'string' ? { answer: raw } : raw;
  const answer = String(obj.answer || '').toLowerCase();
  if (!ANSWERS.has(answer)) return null;
  return {
    answer,
    notes: obj.notes || '',
    ...(typeof obj.confirmationContext === 'string' && CONFIRMATION_CONTEXT.test(obj.confirmationContext)
      ? { confirmationContext: obj.confirmationContext }
      : {}),
  };
}

export function maturityFor(score, rubric) {
  if (score == null) return null;
  const levels = [...rubric.scoring.maturityLevels].sort((a, b) => b.min - a.min);
  return levels.find((l) => score >= l.min) || levels[levels.length - 1];
}

function weightedScore(controls) {
  const scored = controls.filter((c) => c.score != null);
  const weight = scored.reduce((s, c) => s + c.weight, 0);
  if (!weight) return null;
  return Math.round((scored.reduce((s, c) => s + c.score * c.weight, 0) / weight) * 1000) / 10;
}

function evidenceCoverage(evaluated, evidence) {
  const breakdown = evaluated.details?.breakdown;
  if (!breakdown || evaluated.source !== 'automated') return null;
  const applicable = breakdown.items.filter((item) => item.status !== 'not_applicable');
  const assessed = applicable.filter((item) => item.status !== 'unknown').length;
  return {
    kind: breakdown.kind,
    assessed,
    knownTotal: applicable.length,
    percentage: applicable.length ? Math.round(assessed / applicable.length * 100) : null,
    sampled: Boolean(breakdown.sampled),
    truncated: Boolean(breakdown.truncated),
    unavailable: breakdown.unavailable || [],
    organizationInventoryUnavailable: evidence.meta?.orgDiscovery?.ok === false,
  };
}

function confirmationEvidence(control, evidence) {
  const orgs = Object.entries(evidence.orgs || {}).sort(([a], [b]) => a.localeCompare(b));
  if (control.id === 'PB-05') {
    return orgs.map(([name, org]) => [name, org.repoSample?.ok
      ? org.repoSample.data.map((repo) => [repo.name, repo.deployKeys ?? null])
      : org.repoSample ?? null]);
  }
  const probe = CONFIRMATION_PROBES[control.id];
  return probe ? orgs.map(([name, org]) => [name, org[probe] ?? null]) : evidence;
}

function evaluateControl(control, evidence, answers, rubric, checks) {
  const answer = normalizeAnswer(answers[control.id]);
  const fromAnswer = (source) => {
    if (answer.answer === 'na') return { status: 'not_applicable', score: null, finding: 'Marked not applicable by the assessor.', source };
    const status = answer.answer === 'yes' ? 'pass' : answer.answer === 'no' ? 'fail' : 'partial';
    return { status, score: rubric.scoring.answerScores[answer.answer], finding: `Assessor answered '${answer.answer}'.`, source };
  };

  if (control.type === 'manual') {
    if (!answer) return { status: 'unanswered', score: null, finding: 'Awaiting assessor answer.', source: 'manual' };
    return fromAnswer('manual');
  }

  let r;
  try {
    r = checks[control.id](evidence, { rubric });
  } catch (err) {
    r = { status: 'unknown', finding: `Check failed: ${err.message}`, details: {} };
  }
  const confirmationContext = control.confirmable
    ? fingerprint({
      status: r.status,
      finding: r.finding,
      details: r.details ?? {},
      scope: { apiUrl: evidence.meta?.apiUrl ?? null, enterprise: evidence.meta?.enterprise ?? null, sample: Boolean(evidence.meta?.sample) },
      incident: evidence.meta?.incident ?? null,
      evidence: confirmationEvidence(control, evidence),
      question: control.question ?? null,
    })
    : null;
  const confirmationMatches = control.confirmable && answer?.confirmationContext === confirmationContext;
  // Assessors can supply an answer for an automated control the token could not evaluate.
  if (r.status === 'unknown' && answer && (!control.confirmable || confirmationMatches)) {
    return { ...fromAnswer('manual-override'), details: r.details, automatedFinding: r.finding, ...(control.confirmable ? { confirmationContext } : {}) };
  }
  // Confirmable controls flag items for human review; an assessor answer records the review outcome.
  if (control.confirmable && answer && confirmationMatches && (r.status === 'partial' || r.status === 'fail')) {
    return { ...fromAnswer('assessor-confirmed'), details: r.details, automatedFinding: r.finding, automatedStatus: r.status, confirmationContext };
  }
  const score = r.status in rubric.scoring.statusScores ? rubric.scoring.statusScores[r.status] : null;
  return { status: r.status, score, finding: r.finding, details: r.details, source: 'automated', ...(control.confirmable ? { confirmationContext } : {}) };
}

export function assess({ rubric, evidence, answers = {}, checks = builtInChecks, incident }) {
  // Evidence collected for the post-breach profile can still be assessed with a rubric that has no incident vectors.
  const collectedIncident = rubric.incidentVectors ? evidence.meta?.incident : null;
  const incidentInput = incident === undefined ? collectedIncident
    : incident === null ? null : { ...collectedIncident, ...incident };
  if (incidentInput && ['start', 'end'].some((key) => (incidentInput[key] ?? null) !== (collectedIncident?.[key] ?? null))) {
    throw new Error('Incident window is fixed at collection time; recollect to change it');
  }
  const incidentContext = resolveIncident(rubric, incidentInput);
  const relevant = new Set(incidentContext?.relevantControls || []);
  const multiplier = rubric.incidentPriorityMultiplier || 2;
  const controls = rubric.controls.map((control) => {
    const evaluated = evaluateControl(control, evidence, answers, rubric, checks);
    const notes = normalizeAnswer(answers[control.id])?.notes || '';
    const assessed = { ...control, ...evaluated, evidenceCoverage: evidenceCoverage(evaluated, evidence), notes, severity: SEVERITY[control.weight] || 'Low', ...(incidentContext ? { incidentRelevant: relevant.has(control.id) } : {}) };
    return { ...assessed, remediationScript: remediationScriptFor(assessed, { apiUrl: evidence.meta?.apiUrl, generatedAt: evidence.meta?.generatedAt }) };
  });

  const pillars = rubric.pillars.map((p) => {
    const pcs = controls.filter((c) => c.pillar === p.id);
    const score = weightedScore(pcs);
    const counts = {};
    for (const c of pcs) counts[c.status] = (counts[c.status] || 0) + 1;
    const applicable = pcs.filter((c) => c.status !== 'not_applicable');
    const assessed = applicable.filter((c) => c.score != null);
    return {
      ...p,
      score,
      maturity: maturityFor(score, rubric),
      counts,
      controlCount: pcs.length,
      coverage: applicable.length ? Math.round((assessed.length / applicable.length) * 100) : 100,
    };
  });

  const overallScore = weightedScore(controls);
  const applicable = controls.filter((c) => c.status !== 'not_applicable');
  const assessed = applicable.filter((c) => c.score != null);

  const improvements = controls
    .filter((c) => c.score != null && c.score < 1)
    .map((c) => ({ id: c.id, pillar: c.pillar, area: c.area, title: c.title, status: c.status, severity: c.severity, priority: Math.round(c.weight * (1 - c.score) * (c.incidentRelevant ? multiplier : 1) * 100) / 100, ...(incidentContext ? { incidentRelevant: c.incidentRelevant } : {}), finding: c.finding, remediation: c.remediation, benefits: c.benefits, considerations: c.considerations, references: c.references }))
    .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));

  const coverageGaps = controls
    .filter((c) => c.status === 'unknown' || c.status === 'unanswered')
    .map((c) => ({ id: c.id, pillar: c.pillar, title: c.title, status: c.status, finding: c.finding, question: c.question || null, access: c.status === 'unknown' ? accessRemediation(c.finding, evidence.meta?.apiUrl) : null }));

  return {
    meta: {
      rubric: { id: rubric.id, version: rubric.version, title: rubric.title, source: rubric.source },
      assessedAt: new Date().toISOString(),
      sampleStrategy: evidence.meta?.sampleStrategy || null,
      sampleSeed: evidence.meta?.sampleSeed || null,
      evidenceGeneratedAt: evidence.meta?.generatedAt || null,
      enterprise: evidence.meta?.enterprise || null,
      organizations: evidence.meta?.organizations || Object.keys(evidence.orgs || {}),
      organizationInventoryUnavailable: evidence.meta?.orgDiscovery?.ok === false,
      apiUrl: evidence.meta?.apiUrl || null,
      comparisonContext: comparisonContext(rubric, evidence, controls, incidentContext),
      ...(evidence.meta?.profile ? { profile: evidence.meta.profile } : {}),
      ...(incidentContext ? { incident: { ...incidentContext, priorityMultiplier: multiplier } } : {}),
    },
    overall: {
      score: overallScore,
      maturity: maturityFor(overallScore, rubric),
      coverage: applicable.length ? Math.round((assessed.length / applicable.length) * 100) : 100,
      assessedControls: assessed.length,
      applicableControls: applicable.length,
    },
    pillars,
    controls,
    improvements,
    coverageGaps,
    coverageAccess: combinedAccessRemediation(coverageGaps, evidence.meta?.apiUrl),
  };
}
