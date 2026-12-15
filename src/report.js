import { readFileSync } from 'node:fs';
import { readPrimerCss } from './web-assets.js';

const TEMPLATE_URL = new URL('./web/index.html', import.meta.url);
const PRIMER_LINK = '<link rel="stylesheet" href="/primer.css">';
const STATUS_ICON = { pass: '✅', partial: '🟡', fail: '❌', unknown: '❔', unanswered: '📝', not_applicable: '➖' };
const INCIDENT_MARK = '⚑';
const cell = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function renderJson(assessment) {
  return JSON.stringify(assessment, null, 2);
}

export function reportTitle(a) {
  const rubric = a.meta?.rubric;
  return !rubric?.title || rubric.id === 'github-well-architected' ? 'GitHub Well-Architected Enterprise Assessment' : rubric.title;
}

function incidentLines(incident) {
  const window = incident.start ? `${incident.start} to ${incident.end || 'present'}` : 'Not provided. Window-dependent checks (secret rotation, credential authorizations, audit log) are not assessed.';
  return [
    '## Incident context', '',
    '> This is a post-incident hardening review, not a forensic investigation. Confirm that incident response has contained active attacker access before relying on these results.', '',
    `- **Entry points:** ${incident.vectors.length ? incident.vectors.map((v) => v.name).join('; ') : 'Not specified; findings use default priority.'}`,
    `- **Incident window:** ${window}`,
    ...(incident.vectors.length ? [`- **Prioritization:** ${incident.relevantControls.length} controls related to these entry points are marked ${INCIDENT_MARK}, and their improvement priority is multiplied by ${incident.priorityMultiplier}.`] : []),
    '',
  ];
}

export function renderMarkdown(a) {
  const pillarName = (id) => a.pillars.find((p) => p.id === id)?.name || id;
  const mark = (c) => (c.incidentRelevant ? ` ${INCIDENT_MARK}` : '');
  const lines = [];
  lines.push(`# ${reportTitle(a)}`, '');
  if (a.meta.enterprise) lines.push(`- **Enterprise:** ${a.meta.enterprise}`);
  lines.push(`- **Organizations:** ${a.meta.organizations.length ? a.meta.organizations.join(', ') : 'none'}`);
  if (a.meta.evidenceGeneratedAt) lines.push(`- **Evidence collected:** ${a.meta.evidenceGeneratedAt}`);
  if (a.meta.sampleStrategy) lines.push(`- **Repository sample strategy:** ${a.meta.sampleStrategy}${a.meta.sampleSeed ? ` (seed: ${a.meta.sampleSeed})` : ''}`);
  if (a.controls.some((c) => c.details?.breakdown?.sampled)) {
    lines.push('- **Sampling limitations:** Deep inspection is limited to sampled active repositories from the collected inventory; the sample may not represent the entire enterprise.');
    if (a.controls.some((c) => c.details?.breakdown?.sampled && c.details.breakdown.truncated)) lines.push('- **Repository inventory:** Truncated by --max-repos; selection was limited to the collected inventory.');
  }
  lines.push(`- **Rubric:** [${a.meta.rubric.title} v${a.meta.rubric.version}](${a.meta.rubric.source})`, '');
  if (a.meta.incident) lines.push(...incidentLines(a.meta.incident));

  lines.push('## Summary', '');
  const o = a.overall;
  lines.push(`**Overall score: ${o.score ?? 'n/a'} / 100** — ${o.maturity ? `Level ${o.maturity.level} (${o.maturity.name})` : 'insufficient data'}. ${o.assessedControls} of ${o.applicableControls} applicable controls assessed (${o.coverage}% coverage).`, '');
  lines.push('Control coverage is not entity-level evidence coverage. Individual controls show known assessed organizations or repositories; unavailable or truncated inventories may make the true scope larger.', '');
  if (a.meta.organizationInventoryUnavailable) lines.push('**Organization inventory unavailable:** Discovery failed, so the collected organizations and their repositories may not represent the full scope.', '');
  const sampledControls = a.controls.filter((c) => c.details?.breakdown?.sampled);
  if (sampledControls.length) {
    lines.push(`**Sampling limitation:** Controls ${sampledControls.map((c) => c.id).join(', ')} use sampled repositories when assessed automatically. The sample may not represent the entire enterprise.`, '');
    if (sampledControls.some((c) => c.details.breakdown.truncated)) {
      lines.push('**Inventory truncation:** Repository inventory was truncated by --max-repos. Selection is limited to the collected inventory and may be biased; increase the limit and recollect to include the rest.', '');
    }
  }
  lines.push('| Pillar | Score | Maturity | Pass | Partial | Fail | Not assessed |', '|---|---|---|---|---|---|---|');
  for (const p of a.pillars) {
    const c = p.counts;
    lines.push(`| [${p.name}](${p.url}) | ${p.score ?? 'n/a'} | ${p.maturity?.name ?? 'n/a'} | ${c.pass || 0} | ${c.partial || 0} | ${c.fail || 0} | ${(c.unknown || 0) + (c.unanswered || 0)} |`);
  }
  lines.push('');

  lines.push('## Prioritized improvement areas', '');
  if (!a.improvements.length) lines.push('_No improvement areas identified among assessed controls._', '');
  a.improvements.forEach((c, i) => {
    lines.push(`### ${i + 1}. ${c.id} — ${c.title}${mark(c)}`, '');
    lines.push(`- **Pillar / area:** ${pillarName(c.pillar)} / ${c.area}`);
    lines.push(`- **Status:** ${STATUS_ICON[c.status]} ${c.status} · **Severity:** ${c.severity} · **Priority:** ${c.priority}`);
    if (c.incidentRelevant) lines.push(`- **Incident relevance:** ${INCIDENT_MARK} Related to a selected entry point`);
    lines.push(`- **Finding:** ${c.finding}`);
    lines.push(`- **Recommendation:** ${c.remediation}`);
    if (c.benefits) lines.push(`- **Why implement it:** ${c.benefits}`);
    if (c.considerations) lines.push(`- **Considerations / when it may not fit:** ${c.considerations}`);
    if (c.references?.length) lines.push(`- **Guidance:** ${c.references.map((r) => `<${r}>`).join(', ')}`);
    lines.push('');
  });

  if (a.coverageGaps.length) {
    lines.push('## Coverage gaps', '', 'These controls are excluded from scores until evidence or an assessor answer is provided.', '');
    lines.push('| Control | Pillar | Status | Reason |', '|---|---|---|---|');
    for (const g of a.coverageGaps) lines.push(`| ${g.id} ${cell(g.title)} | ${pillarName(g.pillar)} | ${g.status} | ${cell(g.question || g.finding)} |`);
    lines.push('');
    if (a.coverageAccess) {
      lines.push('To fill the permission-related gaps, add the missing scopes to the GitHub CLI token and re-run collection:', '', '```sh', a.coverageAccess.command, '```', '');
      if (a.coverageAccess.requiresRepositoryAdmin) lines.push('The authenticated account must also have repository administrator access.', '');
      if (a.coverageAccess.requiresOwner) lines.push('The authenticated account must also be an organization owner (or have the matching fine-grained permission).', '');
      if (a.coverageAccess.requiresSecurityManager) lines.push('The authenticated account must also have the security manager role.', '');
    }
  }

  lines.push('## All controls', '', '| Control | Pillar | Source | Status | Finding |', '|---|---|---|---|---|');
  for (const c of a.controls) {
    const e = c.evidenceCoverage;
    const scope = e ? ` _Evidence: ${e.assessed}/${e.knownTotal} known applicable ${e.kind === 'repository' ? 'repositories' : 'organizations'} assessed${e.sampled ? '; sampled' : ''}${e.truncated ? '; inventory truncated' : ''}${e.unavailable.length ? '; some inventories unavailable' : ''}${e.organizationInventoryUnavailable ? '; organization inventory unavailable' : ''}._` : '';
    const automated = c.source === 'assessor-confirmed' ? ` _Automated finding: ${cell(c.automatedFinding)}_` : '';
    lines.push(`| ${c.id}${mark(c)} ${cell(c.title)} | ${pillarName(c.pillar)} | ${c.source} | ${STATUS_ICON[c.status]} ${c.status} | ${cell(c.finding)}${automated}${scope}${c.notes ? ` _Notes: ${cell(c.notes)}_` : ''} |`);
  }
  lines.push('');
  return lines.join('\n');
}

/** Self-contained HTML report: the dashboard template with the assessment embedded (read-only). */
export function renderHtml(assessment, primerCss = readPrimerCss()) {
  const template = readFileSync(TEMPLATE_URL, 'utf8');
  if (!template.includes(PRIMER_LINK)) throw new Error('Dashboard template is missing its Primer stylesheet link.');
  const css = primerCss.replace(/<\/style/gi, '<\\/style');
  const json = JSON.stringify(assessment).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return template
    .replace('<script>', () => `<script>window.__ASSESSMENT__ = ${json};</script>\n<script>`)
    .replace(PRIMER_LINK, () => `<style>\n${css}\n</style>`);
}

export function render(assessment, format) {
  if (format === 'json') return renderJson(assessment);
  if (format === 'md' || format === 'markdown') return renderMarkdown(assessment);
  if (format === 'html') return renderHtml(assessment);
  throw new Error(`Unknown format '${format}' (use md, json, or html)`);
}
