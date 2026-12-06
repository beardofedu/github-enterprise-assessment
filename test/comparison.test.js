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
