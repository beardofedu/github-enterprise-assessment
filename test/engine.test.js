import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assess, loadRubric, validateRubric, resolveIncident, PROFILES } from '../src/engine.js';
import { checks } from '../src/checks.js';
import { renderHtml, renderMarkdown } from '../src/report.js';

const rubric = loadRubric();
const sample = JSON.parse(readFileSync(new URL('../examples/sample-evidence.json', import.meta.url), 'utf8'));
const byId = (a, id) => a.controls.find((c) => c.id === id);

test('built-in rubric covers all five pillars and every automated control has a check', () => {
  assert.deepEqual(rubric.pillars.map((p) => p.id), ['governance', 'application-security', 'architecture', 'collaboration', 'productivity']);
  for (const p of rubric.pillars) assert.ok(rubric.controls.some((c) => c.pillar === p.id && c.type === 'manual'), `${p.id} has manual controls`);
  for (const p of rubric.pillars) assert.ok(rubric.controls.some((c) => c.pillar === p.id && c.type === 'automated'), `${p.id} has automated controls`);
});

test('validateRubric rejects automated controls without checks', () => {
  const bad = { ...rubric, controls: [...rubric.controls, { id: 'X-1', pillar: 'governance', type: 'automated', weight: 1, title: 'x' }] };
  assert.throws(() => validateRubric(bad), /no check implementation/);
});

test('sample evidence yields mixed statuses across organizations', () => {
  const a = assess({ rubric, evidence: sample });
  assert.equal(byId(a, 'GOV-01').status, 'pass');
  assert.equal(byId(a, 'GOV-03').status, 'fail');
  assert.equal(byId(a, 'GOV-05').status, 'partial');
  assert.match(byId(a, 'GOV-05').finding, /octo-retail \(base permission 'write'\)/);
  assert.equal(byId(a, 'GOV-07').status, 'partial');
  assert.equal(byId(a, 'SEC-09').status, 'partial');
  assert.equal(byId(a, 'PRD-02').status, 'pass');
  assert.equal(byId(a, 'GOV-11').status, 'unanswered');
});

test('unknown and unanswered controls are excluded from scores and listed as coverage gaps', () => {
  const evidence = { meta: {}, enterprise: null, orgs: {} };
  const a = assess({ rubric, evidence });
  assert.equal(a.overall.score, null);
  assert.equal(a.overall.coverage, 0);
  assert.equal(a.improvements.length, 0);
  assert.equal(a.coverageGaps.length, rubric.controls.length);
});

test('weighted scoring and manual answers', () => {
  const tiny = {
    ...rubric,
    controls: [
      { id: 'M-1', pillar: 'governance', area: 'x', title: 'a', type: 'manual', weight: 3, question: 'q', remediation: 'r' },
      { id: 'M-2', pillar: 'governance', area: 'x', title: 'b', type: 'manual', weight: 1, question: 'q', remediation: 'r' },
      { id: 'M-3', pillar: 'governance', area: 'x', title: 'c', type: 'manual', weight: 2, question: 'q', remediation: 'r' },
    ],
  };
  const a = assess({ rubric: tiny, evidence: { orgs: {} }, answers: { 'M-1': 'yes', 'M-2': { answer: 'partial', notes: 'n' }, 'M-3': 'na' } });
  assert.equal(a.overall.score, 87.5); // (3*1 + 1*0.5) / 4
  assert.equal(a.overall.maturity.name, 'Managed');
  assert.equal(byId(a, 'M-3').status, 'not_applicable');
  assert.equal(a.overall.applicableControls, 2);
  assert.deepEqual(a.improvements.map((i) => i.id), ['M-2']);
  assert.equal(byId(a, 'M-2').notes, 'n');
});

test('assessor answers can fill in automated controls the token could not evaluate', () => {
  const evidence = { orgs: {}, enterprise: null };
  const a = assess({ rubric, evidence, answers: { 'GOV-03': 'yes', 'GOV-01': 'no' } });
  assert.equal(byId(a, 'GOV-03').status, 'pass');
  assert.equal(byId(a, 'GOV-03').source, 'manual-override');
  assert.equal(byId(a, 'GOV-01').status, 'fail');
});

test('improvements are ranked by weight times gap', () => {
  const a = assess({ rubric, evidence: sample });
  for (let i = 1; i < a.improvements.length; i++) assert.ok(a.improvements[i - 1].priority >= a.improvements[i].priority);
  assert.equal(a.improvements[0].severity, 'High');
});

test('checks report unknown when an org endpoint was denied', () => {
  const ev = { orgs: { a: { settings: { ok: false, error: 'Must be an org owner', status: 403 } } } };
  const r = checks['GOV-05'](ev);
  assert.equal(r.status, 'unknown');
  assert.match(r.finding, /Must be an org owner/);
});

test('organization breakdown includes enabled, disabled, and unassessed organizations', () => {
  const evidence = { orgs: {
    enabled: { settings: { ok: true, data: { two_factor_requirement_enabled: true } } },
    disabled: { settings: { ok: true, data: { two_factor_requirement_enabled: false } } },
    unavailable: { settings: { ok: false, error: 'Access denied' } },
  } };
  const result = checks['GOV-02'](evidence);
  assert.match(result.finding, /^1 of 2 organizations meet/);
  assert.deepEqual(result.details.breakdown.labels, { pass: 'Enabled', fail: 'Disabled' });
  assert.deepEqual(result.details.breakdown.items, [
    { name: 'enabled', status: 'pass', note: undefined },
    { name: 'disabled', status: 'fail', note: undefined },
    { name: 'unavailable', status: 'unknown', note: 'Access denied' },
  ]);
});

test('repository breakdown distinguishes disabled settings from missing evidence', () => {
  const repo = (name, security_and_analysis, extra = {}) => ({ name, security_and_analysis, ...extra });
  const evidence = { orgs: {
    acme: { repos: { ok: true, data: { truncated: true, items: [
      repo('enabled', { secret_scanning_push_protection: { status: 'enabled' } }),
      repo('disabled', { secret_scanning_push_protection: { status: 'disabled' } }),
      repo('missing-feature', {}),
      repo('missing-settings', null),
      repo('archived', {}, { archived: true }),
      repo('fork', {}, { fork: true }),
    ] } } },
    unavailable: { repos: { ok: false, error: 'Access denied' } },
  } };
  const result = checks['SEC-02'](evidence);
  assert.match(result.finding, /^1 of 2 active repositories/);
  const breakdown = result.details.breakdown;
  assert.deepEqual(breakdown.items.map(({ name, status }) => ({ name, status })), [
    { name: 'acme/enabled', status: 'pass' },
    { name: 'acme/disabled', status: 'fail' },
    { name: 'acme/missing-feature', status: 'unknown' },
    { name: 'acme/missing-settings', status: 'unknown' },
  ]);
  assert.match(breakdown.items[2].note, /excluded from the score/);
  assert.match(breakdown.items[3].note, /excluded from the score/);
  assert.equal(breakdown.truncated, true);
  assert.deepEqual(breakdown.unavailable, ['unavailable']);
});

test('identity provider absence requires both SAML and OIDC evidence', () => {
  const evidence = { enterprise: { saml: { ok: true, data: false }, oidc: { ok: false, error: 'Access denied' } } };
  assert.equal(checks['GOV-01'](evidence).status, 'unknown');
  evidence.enterprise.oidc = { ok: true, data: false };
  assert.equal(checks['GOV-01'](evidence).status, 'fail');
  evidence.enterprise.oidc.data = true;
  assert.equal(checks['GOV-01'](evidence).status, 'pass');
});

test('missing repository feature statuses are excluded, not treated as disabled', () => {
  const evidence = { orgs: { acme: { repos: { ok: true, data: { items: [
    { name: 'enabled', security_and_analysis: { secret_scanning: { status: 'enabled' } } },
    { name: 'unknown', security_and_analysis: {} },
  ] } } } } };
  const result = checks['SEC-01'](evidence);
  assert.equal(result.status, 'pass');
  assert.match(result.finding, /^1 of 1 active repositories/);
  evidence.orgs.acme.repos.data.items.shift();
  assert.equal(checks['SEC-01'](evidence).status, 'unknown');
});

test('code scanning default cannot be assessed without default configuration evidence', () => {
  const org = { securityConfigurations: { ok: true, data: [{ code_scanning_default_setup: 'enabled' }] }, securityConfigurationDefaults: { ok: false, error: 'Access denied' } };
  const result = checks['SEC-04']({ orgs: { acme: org } });
  assert.equal(result.status, 'unknown');
  assert.match(result.finding, /Access denied/);
});

test('sampled repository breakdown marks denied and unsampled checks as unassessed', () => {
  const evidence = { orgs: { acme: {
    repos: { ok: true, data: { truncated: false, items: ['present', 'absent', 'denied', 'unsampled'].map((name) => ({ name })) } },
    repoSample: { ok: true, data: [
      { name: 'present', codeowners: { ok: true, data: true } },
      { name: 'absent', codeowners: { ok: true, data: false } },
      { name: 'denied', codeowners: { ok: false, error: 'Access denied' } },
    ] },
  } } };
  const result = checks['COL-01'](evidence);
  assert.match(result.finding, /^1 of 2 sampled active repositories/);
  assert.deepEqual(result.details.breakdown.items, [
    { name: 'acme/present', status: 'pass' },
    { name: 'acme/absent', status: 'fail' },
    { name: 'acme/denied', status: 'unknown', note: 'Access denied' },
    { name: 'acme/unsampled', status: 'unknown', note: 'Not included in the repository sample.' },
  ]);
  assert.equal(result.details.breakdown.sampled, true);
});

test('entity evidence coverage distinguishes assessed controls from partial scope', () => {
  const evidence = { orgs: {
    enabled: { settings: { ok: true, data: { default_repository_permission: 'read' } } },
    unavailable: { settings: { ok: false, error: 'Access denied' } },
  } };
  const assessment = assess({ rubric, evidence });
  const control = byId(assessment, 'GOV-05');
  assert.equal(control.status, 'pass');
  assert.deepEqual(control.evidenceCoverage, {
    kind: 'organization', assessed: 1, knownTotal: 2, percentage: 50,
    sampled: false, truncated: false, unavailable: [], organizationInventoryUnavailable: false,
  });
  assert.match(renderMarkdown(assessment), /Evidence: 1\/2 known applicable organizations assessed/);
  assert.equal(byId(assessment, 'GOV-11').evidenceCoverage, null);
});

test('failed organization discovery flags organization and repository coverage without changing counts', () => {
  const evidence = { meta: { enterprise: 'example', orgDiscovery: { ok: false, source: 'enterprise', error: 'Access denied' } }, orgs: {
    acme: {
      settings: { ok: true, data: { default_repository_permission: 'read' } },
      repos: { ok: true, data: { truncated: false, items: [{ name: 'one', security_and_analysis: { secret_scanning_push_protection: { status: 'enabled' } } }] } },
    },
  } };
  const assessment = assess({ rubric, evidence });
  for (const id of ['GOV-05', 'SEC-02']) {
    const coverage = byId(assessment, id).evidenceCoverage;
    assert.equal(coverage.assessed, 1);
    assert.equal(coverage.knownTotal, 1);
    assert.equal(coverage.percentage, 100);
    assert.equal(coverage.organizationInventoryUnavailable, true);
    const row = renderMarkdown(assessment).split('\n').find((line) => line.startsWith(`| ${id} `));
    assert.match(row, /organization inventory unavailable/);
  }
  assert.equal(assessment.meta.organizationInventoryUnavailable, true);
  assert.match(renderMarkdown(assessment), /\*\*Organization inventory unavailable:\*\*/);
  assert.equal(byId(assessment, 'GOV-11').evidenceCoverage, null);
  const empty = assess({ rubric, evidence: { ...evidence, orgs: {} } });
  assert.match(renderMarkdown(empty), /\*\*Organization inventory unavailable:\*\*/);
  for (const orgDiscovery of [undefined, { ok: true, source: 'enterprise' }, { ok: true, source: 'cli' }]) {
    const known = assess({ rubric, evidence: { ...evidence, meta: { orgDiscovery } } });
    assert.equal(known.meta.organizationInventoryUnavailable, false);
    assert.equal(byId(known, 'GOV-05').evidenceCoverage.organizationInventoryUnavailable, false);
    assert.doesNotMatch(renderMarkdown(known), /organization inventory unavailable/i);
  }
});

test('entity evidence coverage flags unknown repository inventory and sampling', () => {
  const evidence = { orgs: {
    acme: { repos: { ok: true, data: { truncated: true, items: [{ name: 'one' }, { name: 'two' }] } }, repoSample: { ok: true, data: [{ name: 'one', codeowners: { ok: true, data: true } }] } },
    denied: { repos: { ok: false, error: 'Access denied' } },
  } };
  const c = byId(assess({ rubric, evidence }), 'COL-01').evidenceCoverage;
  assert.equal(c.assessed, 1);
  assert.equal(c.knownTotal, 2);
  assert.equal(c.percentage, 50);
  assert.equal(c.sampled, true);
  assert.equal(c.truncated, true);
  assert.deepEqual(c.unavailable, ['denied']);
});

test('ARC-01 is not applicable without self-hosted runners', () => {
  const r = checks['ARC-01']({ orgs: { a: { selfHostedRunners: { ok: true, data: 0 } } } });
  assert.equal(r.status, 'not_applicable');
});

test('GOV-02 falls back to organization settings when the enterprise policy is not set', () => {
  const ev = { enterprise: { twoFactor: { ok: true, data: 'NO_POLICY' }, oidc: { ok: true, data: false } }, orgs: { a: { settings: { ok: true, data: { two_factor_requirement_enabled: true } } } } };
  assert.equal(checks['GOV-02'](ev).status, 'pass');
});

test('reports render and HTML embedding escapes script-breaking content', () => {
  const a = assess({ rubric, evidence: sample, answers: { 'GOV-11': { answer: 'no', notes: '</script><script>alert(1)</script>' } } });
  const md = renderMarkdown(a);
  assert.match(md, /## Prioritized improvement areas/);
  const html = renderHtml(a);
  assert.ok(html.includes('window.__ASSESSMENT__'));
  assert.ok(!html.includes('</script><script>alert(1)'));
  assert.ok(html.includes('.UnderlineNav'));
  assert.ok(!html.includes('<link rel="stylesheet" href="/primer.css">'));
});

test('Markdown table cells escape backslashes before pipe delimiters', () => {
  const a = assess({ rubric, evidence: sample });
  a.controls[0].finding = String.raw`first\|second|third`;
  const md = renderMarkdown(a);
  const escapedCell = String.raw`first\\\|second\|third`;
  assert.ok(md.includes(`| ${escapedCell} |`));
});

test('Markdown reports explain sampled control limitations and inventory truncation', () => {
  const evidence = { meta: { sampleStrategy: 'stratified', sampleSeed: 'seed' }, orgs: { acme: {
    repos: { ok: true, data: { truncated: false, items: [{ name: 'one' }, { name: 'two' }] } },
    repoSample: { ok: true, data: [{ name: 'one', codeowners: { ok: true, data: true } }] },
  } } };
  const markdown = renderMarkdown(assess({ rubric, evidence }));
  assert.match(markdown, /Repository sample strategy:\*\* stratified \(seed: seed\)/);
  assert.match(markdown, /Sampling limitation:\*\* Controls .*COL-01.*use sampled repositories/);
  assert.match(markdown, /sample may not represent the entire enterprise/);
  assert.doesNotMatch(markdown, /\*\*Inventory truncation:\*\*/);

  evidence.orgs.acme.repos.data.truncated = true;
  const truncated = renderMarkdown(assess({ rubric, evidence }));
  assert.match(truncated, /Inventory truncation:\*\* Repository inventory was truncated by --max-repos/);
  assert.match(truncated, /collected inventory and may be biased/);

  const noSampleControls = { ...rubric, controls: rubric.controls.filter((control) => control.type === 'manual') };
  const noSample = renderMarkdown(assess({ rubric: noSampleControls, evidence }));
  assert.doesNotMatch(noSample, /Sampling limitation:|Inventory truncation:/);
});

test('access-denied coverage gaps avoid double periods and include a gh auth refresh command', () => {
  const error = 'GET /orgs/acme/actions/runners?per_page=1 -> 403: You must be an org admin or have the runners and runner groups fine-grained permission.';
  const evidence = { meta: { apiUrl: 'https://api.acme.ghe.com' }, enterprise: null, orgs: { acme: { selfHostedRunners: { ok: false, error, status: 403 } } } };
  const a = assess({ rubric, evidence });
  const gap = a.coverageGaps.find((g) => g.id === 'ARC-01');
  assert.equal(gap.finding, `Could not evaluate scoped self-hosted runner groups: ${error}`);
  assert.deepEqual(gap.access, {
    scopes: ['admin:org'],
    command: 'gh auth refresh -h acme.ghe.com -s admin:org',
    requiresOwner: true,
    requiresRepositoryAdmin: false,
    requiresSecurityManager: false,
  });
  assert.match(a.coverageAccess.command, /^gh auth refresh -h acme\.ghe\.com -s .*admin:org/);
  assert.match(renderMarkdown(a), /```sh\ngh auth refresh -h acme\.ghe\.com -s /);
});

test('repository-security access gaps identify repository administrator prerequisites', () => {
  const error = 'repository security settings were not returned (the token needs admin access to repositories)';
  const evidence = { meta: { apiUrl: 'https://api.github.com' }, orgs: { acme: {
    repos: { ok: true, data: { truncated: false, items: [{ name: 'private-repo' }] } },
    repoSecurity: { ok: false, error, status: 403 },
  } } };
  const a = assess({ rubric, evidence });
  const gap = a.coverageGaps.find((item) => item.id === 'SEC-01');
  assert.equal(gap.access.requiresRepositoryAdmin, true);
  assert.equal(gap.access.requiresOwner, false);
  assert.equal(gap.access.requiresSecurityManager, false);
  assert.match(renderMarkdown(a), /must also have repository administrator access/);
});

test('improvement areas explain why to implement each recommendation and when it may not fit', () => {
  for (const c of rubric.controls) assert.ok(c.benefits && c.considerations, `${c.id} has benefits and considerations`);
  assert.match(byId({ controls: rubric.controls }, 'GOV-02').considerations, /personal accounts.*IdP MFA does not replace GitHub 2FA/i);
  assert.match(byId({ controls: rubric.controls }, 'GOV-02').considerations, /members.*retain their organization membership and seats but lose access; outside collaborators are removed/i);
  assert.match(byId({ controls: rubric.controls }, 'GOV-04').considerations, /prevents Codespaces use.*adding Codespaces IP addresses does not preserve access/i);
  const a = assess({ rubric, evidence: sample });
  const gov03 = a.improvements.find((c) => c.id === 'GOV-03');
  assert.equal(gov03.benefits, byId(a, 'GOV-03').benefits);
  const md = renderMarkdown(a);
  assert.ok(md.includes(`- **Why implement it:** ${gov03.benefits}`));
  assert.ok(md.includes(`- **Considerations / when it may not fit:** ${gov03.considerations}`));
});

const postBreach = loadRubric(PROFILES['post-breach']);
const breachSample = JSON.parse(readFileSync(new URL('../examples/sample-evidence-post-breach.json', import.meta.url), 'utf8'));
const breachEvidence = (selectedRubric = postBreach) => {
  const evidence = structuredClone(breachSample);
  for (const org of Object.values(evidence.orgs)) {
    org.auditLogEvents.data.highRiskActions = [...selectedRubric.highRiskAuditActions].sort();
    org.auditLogEvents.data.highRisk = Object.fromEntries(
      Object.entries(org.auditLogEvents.data.highRisk).filter(([action]) =>
        selectedRubric.highRiskAuditActions.some((prefix) => action === prefix || action.startsWith(`${prefix}.`))),
    );
  }
  return evidence;
};

test('post-breach rubric validates incident vector mappings', () => {
  assert.deepEqual(postBreach.pillars.map((p) => p.id), ['contain', 'harden', 'detect']);
  const bad = structuredClone(postBreach);
  bad.incidentVectors[0].controls.push('NOPE-1');
  assert.throws(() => validateRubric(bad), /references unknown control NOPE-1/);
  const dup = structuredClone(postBreach);
  dup.incidentVectors.push({ ...dup.incidentVectors[0] });
  assert.throws(() => validateRubric(dup), /missing or duplicated/);
});

test('incident entry points boost related improvements and are recorded in the report', () => {
  // Derive expectations from the mappings so the daily mappings workflow can update them without test changes.
  const mapped = (ids) => new Set(postBreach.incidentVectors.filter((v) => ids.includes(v.id)).flatMap((v) => v.controls));
  const base = (i) => Math.round(postBreach.controls.find((c) => c.id === i.id).weight * (1 - byId(a, i.id).score) * 100) / 100;
  const evidence = breachEvidence();
  const a = assess({ rubric: postBreach, evidence });
  const relevant = mapped(evidence.meta.incident.vectors);
  assert.deepEqual(a.meta.incident.vectors.map((v) => v.id), evidence.meta.incident.vectors);
  assert.deepEqual(a.meta.incident.relevantControls, [...relevant].sort());
  for (const item of a.improvements) {
    assert.equal(item.incidentRelevant, relevant.has(item.id));
    assert.equal(item.priority, Math.round(base(item) * (relevant.has(item.id) ? postBreach.incidentPriorityMultiplier : 1) * 100) / 100);
  }
  assert.ok(a.improvements.some((i) => i.incidentRelevant) && a.improvements.some((i) => !i.incidentRelevant));

  const other = postBreach.incidentVectors.find((v) => !evidence.meta.incident.vectors.includes(v.id)).id;
  const reprioritized = assess({ rubric: postBreach, evidence, incident: { ...evidence.meta.incident, vectors: [other] } });
  assert.deepEqual(reprioritized.meta.incident.relevantControls, [...mapped([other])].sort());
  assert.notEqual(reprioritized.meta.comparisonContext.incident, a.meta.comparisonContext.incident);
  assert.equal(assess({ rubric: postBreach, evidence, incident: { vectors: [] } }).improvements.every((i) => i.priority === base(i)), true);

  const md = renderMarkdown(a);
  assert.match(md, /^# GitHub Enterprise post-breach hardening review/);
  assert.match(md, /## Incident context/);
  assert.match(md, /not a forensic investigation/);
  assert.match(md, /\*\*Incident window:\*\* 2026-10-06 to 2026-10-20/);
  assert.ok(md.includes(`${a.improvements.find((i) => i.incidentRelevant).id} ⚑`));
});

test('incident intake rejects unknown vectors and invalid windows', () => {
  assert.throws(() => resolveIncident(postBreach, { vectors: ['aliens'] }), /Unknown incident vector 'aliens'/);
  assert.throws(() => resolveIncident(postBreach, { vectors: [], start: '10/06/2026' }), /YYYY-MM-DD/);
  assert.throws(() => resolveIncident(postBreach, { vectors: [], start: '2026-02-31' }), /YYYY-MM-DD/);
  assert.throws(() => resolveIncident(postBreach, { vectors: [], end: '2026-02-31' }), /YYYY-MM-DD/);
  assert.throws(() => resolveIncident(postBreach, { vectors: [], start: '2026-10-20', end: '2026-10-06' }), /before the start/);
  assert.equal(resolveIncident(postBreach, null), null);
  // Post-breach evidence remains assessable with the Well-Architected rubric.
  assert.equal(assess({ rubric, evidence: breachEvidence() }).meta.incident, undefined);
});

test('post-breach checks do not pass when evidence lists were truncated', () => {
  const truncated = breachEvidence();
  truncated.orgs['octo-retail'].auditLogEvents.data.truncated = true;
  truncated.orgs['octo-platform'].credentialAuthorizations.data = { items: [], truncated: true };
  const a = assess({ rubric: postBreach, evidence: truncated });
  assert.match(byId(a, 'PB-06').finding, /Not assessed: octo-retail/);
  assert.equal(byId(a, 'PB-02').status, 'unknown');
  for (const org of Object.values(truncated.orgs)) {
    org.orgSecrets.data.items = org.orgSecrets.data.items.map((secret) => ({ ...secret, updated_at: '2026-10-21T00:00:00Z' }));
    org.orgSecrets.data.truncated = false;
  }
  truncated.orgs['octo-platform'].orgSecrets.data = { items: [], truncated: true };
  assert.equal(byId(assess({ rubric: postBreach, evidence: truncated }), 'PB-01').status, 'unknown');
  for (const org of Object.values(truncated.orgs)) {
    org.orgSecrets.data = { items: [{ name: 'ROTATED_SECRET', updated_at: '2026-10-21T00:00:00Z' }], truncated: false };
  }
  truncated.orgs['octo-platform'].orgSecrets.data = {
    items: [{ name: 'STALE_SECRET', updated_at: '2026-10-05T00:00:00Z' }],
    truncated: true,
  };
  const knownFailure = byId(assess({ rubric: postBreach, evidence: truncated }), 'PB-01');
  assert.equal(knownFailure.status, 'partial');
  assert.match(knownFailure.finding, /STALE_SECRET/);
  assert.throws(() => validateRubric({ ...postBreach, highRiskAuditActions: ['hook.create', 'hook.create'] }), /highRiskAuditActions/);
});

test('truncated post-breach organization inventories prevent aggregate passes', () => {
  const credentials = breachEvidence();
  for (const org of Object.values(credentials.orgs)) {
    org.credentialAuthorizations.data = { items: [], truncated: false };
  }
  credentials.orgs['octo-platform'].credentialAuthorizations.data.truncated = true;
  assert.equal(byId(assess({ rubric: postBreach, evidence: credentials }), 'PB-02').status, 'unknown');

  const audit = breachEvidence();
  for (const org of Object.values(audit.orgs)) {
    org.auditLogEvents.data.highRisk = {};
    org.auditLogEvents.data.truncated = false;
  }
  audit.orgs['octo-platform'].auditLogEvents.data.truncated = true;
  assert.equal(byId(assess({ rubric: postBreach, evidence: audit }), 'PB-06').status, 'unknown');
});

test('truncated organization inventories retain findings but are unassessed in coverage', () => {
  const evidence = breachEvidence();
  const org = evidence.orgs['octo-platform'];
  org.credentialAuthorizations.data.truncated = true;
  org.auditLogEvents.data.truncated = true;
  for (const id of ['PB-02', 'PB-06']) {
    const control = byId(assess({ rubric: postBreach, evidence }), id);
    const item = control.details.breakdown.items.find((entry) => entry.name === 'octo-platform');
    assert.equal(item.status, 'unknown');
    assert.match(item.note, id === 'PB-02' ? /credential\(s\) authorized/ : /high-risk events/);
    assert.match(item.note, /truncated/);
    assert.equal(control.evidenceCoverage.truncated, true);
    assert.ok(control.evidenceCoverage.assessed < control.evidenceCoverage.knownTotal);
  }
});

test('audit retention gaps remain unassessed across organizations and preserve observed events', () => {
  const evidence = breachEvidence();
  for (const org of Object.values(evidence.orgs)) {
    org.auditLogEvents = { ok: true, data: { highRisk: {}, highRiskActions: [...postBreach.highRiskAuditActions], truncated: false, temporalCoverage: { complete: true } } };
  }
  const limited = evidence.orgs['octo-platform'].auditLogEvents.data;
  limited.temporalCoverage.complete = false;
  const sampleAction = postBreach.highRiskAuditActions[0];
  for (const highRisk of [{}, ...(sampleAction ? [{ [sampleAction]: 1 }] : [])]) {
    limited.highRisk = highRisk;
    const control = byId(assess({ rubric: postBreach, evidence }), 'PB-06');
    assert.equal(control.status, 'unknown');
    assert.equal(control.evidenceCoverage.assessed, 1);
    assert.equal(control.evidenceCoverage.knownTotal, 2);
    const entry = control.details.breakdown.items.find((item) => item.name === 'octo-platform');
    assert.equal(entry.status, 'unknown');
    assert.match(entry.note, /retention/);
    if (sampleAction && highRisk[sampleAction]) assert.ok(entry.note.includes(`${sampleAction} ×1`));
  }
});

test('post-breach webhook, installation, and deploy-key truncation remains unassessed', () => {
  const truncated = breachEvidence();
  for (const org of Object.values(truncated.orgs)) {
    org.webhooks.data = { items: org.webhooks.data, truncated: true };
    org.appInstallations.data = { items: org.appInstallations.data, truncated: true };
    for (const repo of org.repoSample.data) repo.deployKeys.data = { items: repo.deployKeys.data, truncated: true };
  }
  const assessment = assess({ rubric: postBreach, evidence: truncated });
  assert.equal(byId(assessment, 'PB-03').status, 'unknown');
  assert.equal(byId(assessment, 'PB-04').status, 'unknown');
  assert.equal(byId(assessment, 'PB-05').status, 'unknown');
});

test('window-dependent post-breach checks evaluate the incident window', () => {
  const evidence = breachEvidence();
  const a = assess({ rubric: postBreach, evidence });
  assert.match(byId(a, 'PB-01').finding, /octo-platform \(1 of 3 not rotated: SLACK_WEBHOOK_URL\)/);
  assert.match(byId(a, 'PB-01').finding, /octo-retail \(2 of 2 not rotated/);
  assert.match(byId(a, 'PB-02').finding, /authorized during the incident window by build-bot/);
  assert.match(byId(a, 'PB-03').finding, /skip TLS verification \(collector\.attacker\.example\)/);
  const auditCounts = {};
  for (const org of Object.values(evidence.orgs)) {
    for (const [action, count] of Object.entries(org.auditLogEvents.data.highRisk)) {
      auditCounts[action] = (auditCounts[action] || 0) + count;
    }
  }
  const [topAuditAction, topAuditCount] = Object.entries(auditCounts)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))[0] || [];
  if (topAuditAction) assert.ok(byId(a, 'PB-06').finding.includes(`${topAuditAction} ×${topAuditCount}`));
  else assert.equal(byId(a, 'PB-06').status, 'pass');
  assert.equal(byId(a, 'PB-05').status, 'partial');
  assert.equal(byId(a, 'PB-07').status, 'partial');

  const noWindow = structuredClone(evidence);
  noWindow.meta.incident = { vectors: [], start: null, end: null };
  const b = assess({ rubric: postBreach, evidence: noWindow });
  assert.equal(byId(b, 'PB-01').status, 'unknown');
  assert.equal(byId(b, 'PB-02').status, 'unknown');
  assert.match(byId(b, 'PB-04').finding, /review all 2 installation/);
  assert.match(byId(b, 'PB-05').finding, /incident start date not provided/);
  assert.match(byId(postBreach, 'PB-03').question, /all remaining organization webhooks.*TLS certificate validation/i);
  const preexistingInsecure = structuredClone(evidence);
  for (const org of Object.values(preexistingInsecure.orgs)) {
    for (const hook of org.webhooks.data) {
      if (hook.insecureSsl) {
        hook.createdAt = '2020-01-01T00:00:00Z';
        hook.updatedAt = '2020-01-01T00:00:00Z';
      }
    }
  }
  const preexistingResult = byId(assess({ rubric: postBreach, evidence: preexistingInsecure }), 'PB-03');
  assert.notEqual(preexistingResult.status, 'pass');
  assert.match(preexistingResult.finding, /skip TLS verification/);

  const nonHttps = structuredClone(evidence);
  const hook = nonHttps.orgs['octo-retail'].webhooks.data[0];
  hook.https = false;
  hook.insecureSsl = false;
  hook.createdAt = '2020-01-01T00:00:00Z';
  hook.updatedAt = '2020-01-01T00:00:00Z';
  const nonHttpsResult = byId(assess({ rubric: postBreach, evidence: nonHttps }), 'PB-03');
  assert.equal(nonHttpsResult.status, 'fail');
  assert.match(nonHttpsResult.finding, /use non-HTTPS URLs/);

  const unknownScheme = structuredClone(evidence);
  for (const org of Object.values(unknownScheme.orgs)) {
    for (const remaining of org.webhooks.data) {
      remaining.https = true;
      remaining.insecureSsl = false;
      remaining.createdAt = '2020-01-01T00:00:00Z';
      remaining.updatedAt = '2020-01-01T00:00:00Z';
    }
  }
  delete unknownScheme.orgs['octo-retail'].webhooks.data[0].https;
  const unknownSchemeResult = byId(assess({ rubric: postBreach, evidence: unknownScheme }), 'PB-03');
  assert.equal(unknownSchemeResult.status, 'unknown');
});

test('assessor answers confirm flagged review findings but cannot override passing checks', () => {
  const evidence = breachEvidence();
  const original = assess({ rubric: postBreach, evidence });
  const confirmationContext = byId(original, 'PB-04').confirmationContext;
  const answers = { 'PB-04': { answer: 'yes', notes: 'repo-sync-helper approved in CHG-123', confirmationContext }, 'PB-07': 'yes' };
  const a = assess({ rubric: postBreach, evidence, answers });
  const pb04 = byId(a, 'PB-04');
  assert.equal(pb04.status, 'pass');
  assert.equal(pb04.source, 'assessor-confirmed');
  assert.equal(pb04.automatedStatus, 'partial');
  assert.match(pb04.automatedFinding, /repo-sync-helper/);
  assert.match(renderMarkdown(a), /Automated finding: .*repo-sync-helper/);
  assert.equal(byId(a, 'PB-07').source, 'automated', 'non-confirmable controls ignore answers when evidence exists');
  const changedEvidence = structuredClone(evidence);
  changedEvidence.orgs['octo-platform'].appInstallations.data.push({
    app: 'new-malicious-app', createdAt: '2026-10-10T00:00:00Z', updatedAt: '2026-10-10T00:00:00Z',
  });
  const changed = byId(assess({ rubric: postBreach, evidence: changedEvidence, answers }), 'PB-04');
  assert.equal(changed.status, 'partial');
  assert.equal(changed.source, 'automated');
  assert.match(changed.finding, /new-malicious-app/);
  assert.notEqual(changed.confirmationContext, confirmationContext);
  const sameFindingChanged = structuredClone(evidence);
  sameFindingChanged.orgs['octo-platform'].appInstallations.data
    .find((installation) => installation.app === 'repo-sync-helper').updatedAt = '2026-10-15T00:00:00Z';
  const sameFinding = byId(assess({ rubric: postBreach, evidence: sameFindingChanged, answers }), 'PB-04');
  assert.equal(sameFinding.finding, pb04.automatedFinding);
  assert.equal(sameFinding.source, 'automated');
  assert.notEqual(sameFinding.confirmationContext, confirmationContext);
  assert.equal(byId(assess({ rubric: postBreach, evidence, answers: { 'PB-04': 'yes' } }), 'PB-04').source, 'automated');
  const clean = structuredClone(evidence);
  clean.orgs['octo-retail'].webhooks.data = [];
  clean.orgs['octo-platform'].webhooks.data = clean.orgs['octo-platform'].webhooks.data.slice(0, 1);
  assert.equal(byId(assess({ rubric: postBreach, evidence: clean, answers: { 'PB-03': 'no' } }), 'PB-03').source, 'automated');
});

test('PB-06 requires evidence counted with the selected rubric high-risk audit actions', () => {
  const clean = breachEvidence();
  for (const org of Object.values(clean.orgs)) org.auditLogEvents.data.highRisk = {};
  assert.equal(byId(assess({ rubric: postBreach, evidence: clean }), 'PB-06').status, 'pass');

  const changed = { ...postBreach, highRiskAuditActions: [...postBreach.highRiskAuditActions, 'test.synthetic_action'] };
  const staleEvidence = breachEvidence(postBreach);
  for (const org of Object.values(staleEvidence.orgs)) org.auditLogEvents.data.highRisk = {};
  const afterChange = byId(assess({ rubric: changed, evidence: staleEvidence }), 'PB-06');
  assert.equal(afterChange.status, 'unknown');
  assert.match(afterChange.finding, /changed since collection/);

  const { highRiskAuditActions, ...custom } = postBreach;
  assert.match(byId(assess({ rubric: custom, evidence: clean }), 'PB-06').finding, /does not define highRiskAuditActions/);

  const legacy = structuredClone(clean);
  for (const org of Object.values(legacy.orgs)) delete org.auditLogEvents.data.highRiskActions;
  assert.match(byId(assess({ rubric: postBreach, evidence: legacy }), 'PB-06').finding, /does not record which high-risk audit actions/);
});
