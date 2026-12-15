import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assess, loadRubric } from '../src/engine.js';
import { compareAssessments, renderComparisonMarkdown } from '../src/comparison.js';

const rubric = loadRubric();
const report = (controls, context = { rubric: 'a', scope: 'a', sampling: 'a', availability: 'a' }) => ({
  meta: { comparisonContext: context }, overall: { score: 50 }, controls: controls.map(([id, status]) => ({ id, title: id, status })),
});

test('comparison distinguishes status transitions from missing evidence', () => {
  const before = report([['resolved', 'fail'], ['new', 'pass'], ['unchanged', 'partial'], ['changed', 'fail'], ['unverified', 'fail'], ['observed', 'unknown']]);
  const after = report([['resolved', 'pass'], ['new', 'partial'], ['unchanged', 'partial'], ['changed', 'partial'], ['unverified', 'unknown'], ['observed', 'fail']]);
  const result = compareAssessments(before, after);
  for (const key of ['resolved', 'new', 'unchanged', 'changed']) assert.deepEqual(result.transitions[key].map((item) => item.id), [key]);
  assert.deepEqual(result.transitions.unverified.map((item) => item.id), ['observed', 'unverified']);
  assert.deepEqual(result.warnings, []);
  assert.match(renderComparisonMarkdown(result), /not proof of remediation/);
});

test('comparison warns on incompatible or missing metadata', () => {
  const old = report([['one', 'fail']]);
  const current = report([['one', 'pass']], { rubric: 'b', scope: 'b', sampling: 'b', availability: 'b' });
  assert.equal(compareAssessments(old, current).warnings.length, 4);
  delete old.meta.comparisonContext;
  assert.equal(compareAssessments(old, current).warnings.filter((warning) => warning.includes('missing')).length, 4);
  assert.throws(() => compareAssessments({}, current), /assessment JSON report/);
});

test('assessment comparison context reflects sampling, scope, rubric, and availability', () => {
  const evidence = { meta: { sampleSize: 1, maxRepos: 10 }, orgs: { acme: {
    repos: { ok: true, data: { items: [{ name: 'one' }], truncated: false } },
    repoSample: { ok: true, data: [{ name: 'one' }] },
    settings: { ok: false, error: 'Access denied' },
  } } };
  const before = assess({ rubric, evidence });
  const changed = structuredClone(evidence);
  changed.meta.sampleSize = 2;
  changed.orgs.acme.repos.data.items.push({ name: 'two' });
  changed.orgs.acme.settings = { ok: true, data: {} };
  const after = assess({ rubric: { ...rubric, version: 'different' }, evidence: changed });
  assert.equal(compareAssessments(before, after).warnings.length, 4);
});

test('comparison warns when an unsampled repository enters or leaves the active scope', () => {
  const evidence = { orgs: { acme: {
    repos: { ok: true, data: { truncated: false, items: [
      { name: 'enabled', security_and_analysis: { secret_scanning_push_protection: { status: 'enabled' } } },
      { name: 'disabled', security_and_analysis: { secret_scanning_push_protection: { status: 'disabled' } } },
    ] } },
    repoSample: { ok: true, data: [{ name: 'enabled' }] },
  } } };
  const before = assess({ rubric, evidence });
  assert.equal(before.controls.find((control) => control.id === 'SEC-02').status, 'partial');
  for (const flag of ['archived', 'fork']) {
    const changed = structuredClone(evidence);
    changed.orgs.acme.repos.data.items[1][flag] = true;
    const after = assess({ rubric, evidence: changed });
    assert.equal(after.controls.find((control) => control.id === 'SEC-02').status, 'pass');
    assert.ok(compareAssessments(before, after).warnings.includes('Enterprise, discovery, inventory, or sampled repositories changed.'));
  }
  const reordered = structuredClone(evidence);
  reordered.orgs.acme.repos.data.items.reverse();
  assert.equal(before.meta.comparisonContext.scope, assess({ rubric, evidence: reordered }).meta.comparisonContext.scope);
});

test('comparison warns when successful evidence loses evaluated repository coverage', () => {
  const evidence = { orgs: { acme: {
    repos: { ok: true, data: { truncated: false, items: [
      { name: 'enabled', security_and_analysis: { secret_scanning_push_protection: { status: 'enabled' } } },
      { name: 'disabled', security_and_analysis: { secret_scanning_push_protection: { status: 'disabled' } } },
    ] } },
    repoSample: { ok: true, data: [] },
  } } };
  const before = assess({ rubric, evidence });
  const changed = structuredClone(evidence);
  changed.orgs.acme.repos.data.items[1].security_and_analysis = null;
  const after = assess({ rubric, evidence: changed });
  assert.equal(before.controls.find((control) => control.id === 'SEC-02').status, 'partial');
  assert.equal(after.controls.find((control) => control.id === 'SEC-02').status, 'pass');
  assert.ok(compareAssessments(before, after).warnings.includes('Unavailable evidence or access failures changed.'));

  const missingFeature = structuredClone(evidence);
  missingFeature.orgs.acme.repos.data.items[1].security_and_analysis = {};
  const featureReport = assess({ rubric, evidence: missingFeature });
  assert.ok(compareAssessments(before, featureReport).warnings.includes('Unavailable evidence or access failures changed.'));
  assert.ok(compareAssessments(featureReport, after).warnings.includes('Unavailable evidence or access failures changed.'));

  const remediated = structuredClone(evidence);
  remediated.orgs.acme.repos.data.items[1].security_and_analysis.secret_scanning_push_protection.status = 'enabled';
  assert.equal(before.meta.comparisonContext.availability, assess({ rubric, evidence: remediated }).meta.comparisonContext.availability);
});

test('comparison detects missing organization and sampled repository probes', () => {
  const evidence = { orgs: { acme: {
    copilot: { ok: true, data: { total: 1, active: 1 } },
    repoSample: { ok: true, data: [{ name: 'one', codeowners: { ok: true, data: true }, workflows: { ok: true, data: 1 } }] },
  } } };
  const before = assess({ rubric, evidence });
  for (const remove of [
    (org) => { delete org.copilot; },
    (org) => { delete org.repoSample.data[0].workflows; },
  ]) {
    const changed = structuredClone(evidence);
    remove(changed.orgs.acme);
    assert.ok(compareAssessments(before, assess({ rubric, evidence: changed })).warnings.includes('Unavailable evidence or access failures changed.'));
  }
});

test('comparison warns when successful alert results become truncated', () => {
  for (const [probe, id] of [['dependabotCriticalHigh', 'SEC-06'], ['secretScanningOpen', 'SEC-07']]) {
    const evidence = { orgs: { acme: { [probe]: { ok: true, data: { count: 1000, truncated: false } } } } };
    const before = assess({ rubric, evidence });
    const changed = structuredClone(evidence);
    changed.orgs.acme[probe].data.truncated = true;
    const after = assess({ rubric, evidence: changed });
    assert.match(before.controls.find((control) => control.id === id).finding, /1000 open/);
    assert.match(after.controls.find((control) => control.id === id).finding, /1000\+ open/);
    assert.ok(compareAssessments(before, after).warnings.includes('Unavailable evidence or access failures changed.'));
    assert.ok(compareAssessments(after, before).warnings.includes('Unavailable evidence or access failures changed.'));
    for (const key of ['rubric', 'scope', 'sampling']) {
      assert.equal(before.meta.comparisonContext[key], after.meta.comparisonContext[key]);
    }
    const countChanged = structuredClone(evidence);
    countChanged.orgs.acme[probe].data.count = 999;
    assert.equal(before.meta.comparisonContext.availability, assess({ rubric, evidence: countChanged }).meta.comparisonContext.availability);
  }
});

test('comparison warns when post-breach incident context changes', () => {
  const base = { rubric: 'a', scope: 'a', sampling: 'a', availability: 'a' };
  const before = report([['one', 'fail']], { ...base, incident: 'x' });
  assert.deepEqual(compareAssessments(before, report([['one', 'pass']], { ...base, incident: 'x' })).warnings, []);
  assert.deepEqual(compareAssessments(before, report([['one', 'pass']], { ...base, incident: 'y' })).warnings, ['Post-breach incident entry points or window changed.']);
  assert.deepEqual(compareAssessments(before, report([['one', 'pass']], base)).warnings, ['Cannot verify incident: comparison metadata is missing.']);
});
