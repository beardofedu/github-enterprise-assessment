const IMPROVEMENT = new Set(['fail', 'partial']);
const KNOWN = new Set(['pass', 'fail', 'partial']);
const CONTEXT = {
  rubric: 'Rubric content changed.',
  scope: 'Enterprise, discovery, inventory, or sampled repositories changed.',
  sampling: 'Sampling or inventory limits changed.',
  availability: 'Unavailable evidence or access failures changed.',
  incident: 'Post-breach incident entry points or window changed.',
};
// Optional context keys are compared only when at least one report records them.
const OPTIONAL_CONTEXT = new Set(['incident']);

function validate(report, label) {
  if (!report || typeof report !== 'object' || !report.meta || !Array.isArray(report.controls) || !report.overall) {
    throw new Error(`${label} must be an assessment JSON report`);
  }
  const ids = new Set();
  for (const control of report.controls) {
    if (!control || typeof control.id !== 'string' || typeof control.status !== 'string' || ids.has(control.id)) {
      throw new Error(`${label} has invalid or duplicate controls`);
    }
    ids.add(control.id);
  }
}

export function compareAssessments(before, after) {
  validate(before, 'Before');
  validate(after, 'After');
  const warnings = [];
  for (const [key, message] of Object.entries(CONTEXT)) {
    const oldValue = before.meta.comparisonContext?.[key];
    const newValue = after.meta.comparisonContext?.[key];
    if (OPTIONAL_CONTEXT.has(key) && !oldValue && !newValue) continue;
    if (!oldValue || !newValue) warnings.push(`Cannot verify ${key}: comparison metadata is missing.`);
    else if (oldValue !== newValue) warnings.push(message);
  }
  const oldControls = new Map(before.controls.map((control) => [control.id, control]));
  const newControls = new Map(after.controls.map((control) => [control.id, control]));
  if ([...oldControls].some(([id, control]) => newControls.has(id) && control.source !== newControls.get(id).source)) {
    warnings.push('The evidence source changed for one or more controls.');
  }
  const transitions = { resolved: [], new: [], unchanged: [], changed: [], unverified: [] };
  for (const id of [...new Set([...oldControls.keys(), ...newControls.keys()])].sort()) {
    const oldControl = oldControls.get(id);
    const newControl = newControls.get(id);
    const oldStatus = oldControl?.status ?? null;
    const newStatus = newControl?.status ?? null;
    const item = { id, title: newControl?.title || oldControl?.title || id, before: oldStatus, after: newStatus };
    if (!KNOWN.has(oldStatus) || !KNOWN.has(newStatus)) transitions.unverified.push(item);
    else if (IMPROVEMENT.has(oldStatus) && newStatus === 'pass') transitions.resolved.push(item);
    else if (oldStatus === 'pass' && IMPROVEMENT.has(newStatus)) transitions.new.push(item);
    else if (oldStatus === newStatus && IMPROVEMENT.has(newStatus)) transitions.unchanged.push(item);
    else if (oldStatus !== newStatus) transitions.changed.push(item);
  }
  return { before: { assessedAt: before.meta.assessedAt ?? null, score: before.overall.score ?? null }, after: { assessedAt: after.meta.assessedAt ?? null, score: after.overall.score ?? null }, warnings, transitions };
}

export function renderComparisonMarkdown(comparison) {
  const clean = (value) => String(value ?? 'not present').replace(/[\r\n]+/g, ' ');
  const lines = ['# Assessment comparison', '', 'Status transitions are observations, not proof of remediation. Matching metadata cannot establish identical permissions or evidence. Review scope and evidence before drawing conclusions.', ''];
  lines.push(`- Before: ${clean(comparison.before.assessedAt)}; score ${clean(comparison.before.score)}`);
  lines.push(`- After: ${clean(comparison.after.assessedAt)}; score ${clean(comparison.after.score)}`, '');
  if (comparison.warnings.length) lines.push('## Comparability warnings', '', ...comparison.warnings.map((warning) => `- ${warning}`), '');
  for (const [category, items] of Object.entries(comparison.transitions)) {
    lines.push(`## ${category[0].toUpperCase()}${category.slice(1)} (${items.length})`, '');
    if (!items.length) lines.push('_None._');
    else for (const item of items) lines.push(`- ${clean(item.id)} ${clean(item.title)}: ${clean(item.before)} → ${clean(item.after)}`);
    lines.push('');
  }
  return lines.join('\n');
}
