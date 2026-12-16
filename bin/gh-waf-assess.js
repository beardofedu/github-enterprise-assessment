#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { collect, EnterpriseUnavailableError } from '../src/collector.js';
import { resolveToken } from '../src/github-client.js';
import { assess, loadRubric, resolveIncident, PROFILES } from '../src/engine.js';
import { render } from '../src/report.js';
import { createServer, loadAnswers } from '../src/server.js';
import { readPrimerCss } from '../src/web-assets.js';
import { checkForUpdates } from '../src/updates.js';
import { installLifecycle } from '../src/lifecycle.js';
import { compareAssessments, renderComparisonMarkdown } from '../src/comparison.js';

const DEMO_EVIDENCE = {
  'well-architected': fileURLToPath(new URL('../examples/sample-evidence.json', import.meta.url)),
  'post-breach': fileURLToPath(new URL('../examples/sample-evidence-post-breach.json', import.meta.url)),
};
let dashboard;
const lifecycle = installLifecycle({
  onShutdown: () => {
    dashboard?.closeAllConnections();
    dashboard?.close();
  },
});

const profileHelp = [
  ['--profile NAME', 'Select well-architected or post-breach. Defaults to well-architected, or to the profile in the evidence for assess and serve.'],
  ['--rubric FILE', 'Use a custom rubric JSON instead of the built-in rubric.'],
];
const vectorHelp = ['--incident-vectors IDS', 'Comma-separated post-breach entry points. List IDs with rubric --profile post-breach.'];
const evidenceHelp = [
  ['--evidence FILE', 'Read an evidence JSON file produced by collect or run.'],
  ['--answers FILE', 'Use this questionnaire answers file (default: answers.json).'],
];
const portHelp = ['--port PORT', 'Dashboard port (default: 4173). The server binds to 127.0.0.1 only.'];
const collectHelp = [
  ['--enterprise SLUG', 'Include enterprise-level checks and discover its organizations.'],
  ['--orgs ORGS', 'Limit collection to a comma-separated list of organizations. Without --enterprise or --orgs, collect organizations visible to the token.'],
  ['--use-token-orgs', 'Fall back to token-visible organizations if the enterprise is not accessible. Interactive sessions can confirm this fallback.'],
  ['--api-url URL', 'REST API base URL (default: GITHUB_API_URL or https://api.github.com). For GHES, use https://HOST/api/v3.'],
  ['--sample N', 'Active repositories per organization to deep-inspect (default: 25).'],
  ['--sample-strategy NAME', 'Select recent (default) or stratified by visibility with stable seeded selection.'],
  ['--sample-seed SEED', 'Seed for stratified selection (default: github-enterprise-assessment).'],
  ['--max-repos N', 'Maximum repositories inventoried per organization (default: 1000).'],
  ['--duration MINUTES', 'Spread API requests across at least this many minutes.'],
  ['--out FILE', 'Save the evidence JSON here (default: evidence.json).'],
  ...profileHelp,
  vectorHelp,
  ['--incident-start YYYY-MM-DD', 'Post-breach start date; bounds audit log and rotation checks.'],
  ['--incident-end YYYY-MM-DD', 'Post-breach end date, inclusive (default: present).'],
];
const reportOutHelp = ['--out FILE', 'Write the report to a file instead of standard output.'];
const collectionNotes = 'Authentication: uses GH_TOKEN, GITHUB_TOKEN, or `gh auth token` for read-only collection.\nFor post-breach reviews after containment, use --profile post-breach. Interactive sessions prompt for missing incident details.';

const commandHelp = {
  run: {
    summary: 'Collect evidence and start the local dashboard.',
    usage: ['[--enterprise SLUG] [--orgs ORGS] [options]'],
    example: '--enterprise my-enterprise',
    options: [...collectHelp, evidenceHelp[1], portHelp],
    notes: collectionNotes,
  },
  collect: {
    summary: 'Collect GitHub configuration evidence into a JSON file.',
    usage: ['[--enterprise SLUG] [--orgs ORGS] [options]'],
    example: '--enterprise my-enterprise --out evidence.json',
    options: collectHelp,
    notes: collectionNotes,
  },
  assess: {
    summary: 'Score saved evidence and generate an assessment report.',
    usage: ['--evidence FILE [options]'],
    example: '--evidence evidence.json --format json --out assessment.json',
    options: [...evidenceHelp, ...profileHelp, vectorHelp, ['--format md|json|html', 'Report format (default: md).'], reportOutHelp,
      ['--fail-under N', 'Exit with code 2 if the overall score is below N.']],
    notes: 'Use --incident-vectors to reprioritize saved post-breach findings. To change the incident dates, collect evidence again.',
  },
  compare: {
    summary: 'Compare two saved assessment JSON reports.',
    usage: ['--before FILE --after FILE [options]'],
    example: '--before old.json --after new.json',
    options: [['--before FILE', 'Earlier assessment JSON report.'], ['--after FILE', 'Later assessment JSON report.'],
      ['--format md|json', 'Comparison format (default: md).'], reportOutHelp],
  },
  serve: {
    summary: 'Open the local dashboard with saved or demo evidence.',
    usage: ['--evidence FILE [options]', '--demo [options]'],
    example: '--demo --skip-update-check',
    options: [...evidenceHelp, ...profileHelp, vectorHelp, portHelp,
      ['--demo', 'Use bundled fictional evidence and a profile-specific demo answers file by default.']],
    notes: 'Use --incident-vectors to reprioritize saved post-breach findings. To change the incident dates, collect evidence again.',
  },
  rubric: {
    summary: 'List rubric controls and any incident entry points.',
    usage: ['[--profile NAME] [--rubric FILE]'],
    example: '--profile post-breach',
    options: profileHelp,
  },
};

function showHelp(command) {
  if (command && !Object.hasOwn(commandHelp, command)) fail(`Unknown command '${command}'. See 'gh-waf-assess help'.`);
  if (!command) {
    process.stdout.write(`gh-waf-assess — assess a GitHub Enterprise against the GitHub Well-Architected Framework

Usage:
  gh-waf-assess <command> [options]
  gh-waf-assess help [command]
  gh-waf-assess [command] --help

Commands:
${Object.entries(commandHelp).map(([name, { summary }]) => `  ${name.padEnd(9)}${summary}`).join('\n')}
  help     Show general or command-specific help.

Use --help or -h for options and an example. Help works offline.
Pass --skip-update-check to skip the startup update check on other commands.
`);
    return;
  }
  const { summary, usage, example, options, notes } = commandHelp[command];
  process.stdout.write(`${summary}

Usage:
${usage.map((args) => `  gh-waf-assess ${command} ${args}`).join('\n')}

Options:
${[...options, ['--skip-update-check', 'Do not contact GitHub for application updates.'], ['-h, --help', 'Show this help.']]
    .map(([flag, description]) => `  ${flag}\n      ${description}`).join('\n')}

Example:
  gh-waf-assess ${command} ${example}
${notes ? `\n${notes}\n` : ''}`);
}

const options = {
  enterprise: { type: 'string' },
  orgs: { type: 'string' },
  'use-token-orgs': { type: 'boolean', default: false },
  'api-url': { type: 'string', default: process.env.GITHUB_API_URL || 'https://api.github.com' },
  sample: { type: 'string', default: '25' },
  'sample-strategy': { type: 'string', default: 'recent' },
  'sample-seed': { type: 'string', default: 'github-enterprise-assessment' },
  'max-repos': { type: 'string', default: '1000' },
  duration: { type: 'string' },
  evidence: { type: 'string' },
  answers: { type: 'string', default: 'answers.json' },
  before: { type: 'string' },
  after: { type: 'string' },
  rubric: { type: 'string' },
  profile: { type: 'string' },
  'incident-vectors': { type: 'string' },
  'incident-start': { type: 'string' },
  'incident-end': { type: 'string' },
  format: { type: 'string', default: 'md' },
  out: { type: 'string' },
  'fail-under': { type: 'string' },
  port: { type: 'string', default: '4173' },
  demo: { type: 'boolean', default: false },
  'skip-update-check': { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
};

const log = (msg) => process.stderr.write(`${msg}\n`);
const fail = (msg) => {
  log(`Error: ${msg}`);
  process.exit(1);
};
const positiveInt = (v, name) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) fail(`--${name} must be a non-negative integer`);
  return n;
};
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const writeOut = (path, content) => {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, content);
};

function enterpriseAccessHelp(slug, apiUrl) {
  const host = apiUrl === 'https://api.github.com' ? 'github.com' : new URL(apiUrl).hostname.replace(/^api\./, '');
  return `
To assess the enterprise '${slug}', make sure the authenticated identity can read it:
  1. Confirm the slug: open https://${host}/enterprises/${slug} (the slug is the last part of the URL).
  2. Use an account that is an owner or member of the enterprise (\`gh auth status\` shows the active account;
     switch with \`gh auth switch\` or \`gh auth login\`).
  3. Grant enterprise scopes to the gh session:
       gh auth refresh -h ${host} -s read:enterprise,read:org,read:audit_log
     Or create a classic personal access token with read:enterprise, read:org, repo, security_events and
     read:audit_log, then set GH_TOKEN. GH_TOKEN/GITHUB_TOKEN take precedence over \`gh auth token\`.
  4. If the enterprise uses SAML SSO, authorize the token for SSO (Settings > Developer settings >
     Personal access tokens > Configure SSO), or re-run \`gh auth login\` and complete SSO.
  5. For GHE.com (data residency) or GitHub Enterprise Server, pass --api-url (for example
     https://api.SUBDOMAIN.ghe.com or https://HOST/api/v3) and authenticate with \`gh auth login -h HOST\`.
Then re-run the command. Alternatively, pass --orgs org-one,org-two to choose organizations explicitly,
or --use-token-orgs to assess the organizations visible to the token.
`;
}

async function confirm(question) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

function profileFor(values, evidence) {
  const profile = values.profile || evidence?.meta?.profile || 'well-architected';
  if (!Object.hasOwn(PROFILES, profile)) fail(`--profile must be one of: ${Object.keys(PROFILES).join(', ')}`);
  return profile;
}

function rubricFor(values, profile) {
  try {
    return loadRubric(values.rubric || PROFILES[profile]);
  } catch (err) {
    fail(err.message);
  }
}

const splitList = (value) => value.split(',').map((x) => x.trim()).filter(Boolean);

async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** Structured post-breach intake: flags first, then interactive prompts for anything missing. */
async function incidentIntake(values, rubric) {
  const incident = {
    vectors: values['incident-vectors'] ? splitList(values['incident-vectors']) : [],
    start: values['incident-start'] || null,
    end: values['incident-end'] || null,
  };
  const interactive = process.stdin.isTTY && process.stderr.isTTY;
  if (interactive && !values['incident-vectors']) {
    log('\nPost-breach intake. Which entry points were involved? (Leave blank if unknown.)');
    rubric.incidentVectors.forEach((v, i) => log(`  ${i + 1}. ${v.name} — ${v.description}`));
    const picks = splitList(await ask('Numbers, comma-separated: '));
    incident.vectors = picks.map((n) => rubric.incidentVectors[Number(n) - 1]?.id ?? fail(`Invalid entry point number '${n}'`));
  }
  if (interactive && !values['incident-start']) incident.start = (await ask('Incident start date (YYYY-MM-DD, blank if unknown): ')) || null;
  if (interactive && incident.start && !values['incident-end']) incident.end = (await ask('Incident end date (YYYY-MM-DD, blank if ongoing): ')) || null;
  try {
    const resolved = resolveIncident(rubric, incident);
    if (!resolved.start) log('Warning: no incident start date. Audit log, secret rotation, and credential checks will be reported as not assessed.');
    if (!resolved.vectors.length) log('No entry points selected; findings use default priority.');
  } catch (err) {
    fail(err.message);
  }
  return incident;
}

/** serve/assess can reprioritize with different vectors, but the window is fixed at collection time. */
function incidentOverride(values, evidence, rubric) {
  if (values['incident-start'] || values['incident-end']) fail('--incident-start and --incident-end apply when collecting; re-run collect to change the incident window');
  if (!values['incident-vectors']) return undefined;
  if (!rubric.incidentVectors) fail('--incident-vectors requires a rubric with incident vectors (use --profile post-breach)');
  const base = evidence.meta?.incident || { start: null, end: null };
  const incident = { ...base, vectors: splitList(values['incident-vectors']) };
  try {
    resolveIncident(rubric, incident);
  } catch (err) {
    fail(err.message);
  }
  return incident;
}

async function runCollect(values) {
  const token = resolveToken();
  if (!token) fail('No GitHub token found. Set GH_TOKEN/GITHUB_TOKEN or run `gh auth login`.');
  const orgs = values.orgs ? values.orgs.split(',').map((s) => s.trim()).filter(Boolean) : null;
  if (!values.enterprise && !orgs) log('No --enterprise or --orgs given; assessing all organizations visible to the token.');
  const opts = {
    token,
    apiUrl: values['api-url'],
    enterprise: values.enterprise,
    orgs,
    tokenOrgFallback: values['use-token-orgs'],
    sampleSize: positiveInt(values.sample, 'sample'),
    sampleStrategy: values['sample-strategy'],
    sampleSeed: values['sample-seed'],
    maxRepos: positiveInt(values['max-repos'], 'max-repos'),
    durationMinutes: values.duration == null ? null : positiveInt(values.duration, 'duration'),
    log,
  };
  if (!['recent', 'stratified'].includes(opts.sampleStrategy)) fail('--sample-strategy must be recent or stratified');
  if (!opts.sampleSeed) fail('--sample-seed must not be empty');
  if (opts.durationMinutes === 0) fail('--duration must be at least 1 minute');
  opts.profile = profileFor(values);
  if (opts.profile === 'post-breach') {
    const rubric = rubricFor(values, opts.profile);
    opts.incident = await incidentIntake(values, rubric);
    opts.highRiskAuditActions = rubric.highRiskAuditActions;
    log('Post-breach collection also reads Actions secret metadata, webhooks, app installations, SSO credential authorizations, deploy keys, and the audit log. Grant read:audit_log, admin:org_hook, and admin:org for full coverage. Secret values and key material are never read.');
  } else if (values['incident-vectors'] || values['incident-start'] || values['incident-end']) {
    fail('Incident options require --profile post-breach');
  }
  let evidence;
  try {
    evidence = await collect(opts);
  } catch (err) {
    if (!(err instanceof EnterpriseUnavailableError)) throw err;
    log(`Error: ${err.message}`);
    if (await confirm('Collect the organizations available to this token instead? [y/N] ')) {
      evidence = await collect({ ...opts, tokenOrgFallback: true });
    } else {
      log(enterpriseAccessHelp(err.enterprise, values['api-url']));
      process.exit(1);
    }
  }
  const out = values.out || 'evidence.json';
  writeOut(out, `${JSON.stringify(evidence, null, 2)}\n`);
  log(`Collected ${evidence.meta.organizations.length} organization(s) with ${evidence.meta.requestCount} API requests -> ${out}`);
  if (!evidence.meta.orgDiscovery.ok) log(`Warning: organization discovery failed: ${evidence.meta.orgDiscovery.error}`);
  return { evidence, path: out };
}

function serve(values, evidence, { collected = false } = {}) {
  const rubric = rubricFor(values, profileFor(values, evidence));
  const incident = collected ? undefined : incidentOverride(values, evidence, rubric);
  const port = positiveInt(values.port, 'port');
  const answersPath = values.answers;
  let server;
  try {
    server = createServer({ rubric, evidence, answersPath, port, incident });
  } catch (err) {
    fail(err.message);
  }
  dashboard = server;
  server.on('error', (err) => fail(err.message));
  server.listen(port, '127.0.0.1', () => {
    log(`Dashboard: http://127.0.0.1:${port}  (answers saved to ${answersPath}; Ctrl+C to stop)`);
  });
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs({ options, allowPositionals: true });
  } catch (err) {
    fail(err.message);
  }
  const { values, positionals } = parsed;
  const [command, topic, ...rest] = positionals;
  if (command === 'help') {
    if (rest.length) fail('Usage: gh-waf-assess help [command]');
    showHelp(topic);
    return;
  }
  if (values.help || !command) {
    showHelp(command);
    return;
  }
  if (!Object.hasOwn(commandHelp, command)) {
    fail(`Unknown command '${command}'. Run with --help.`);
  }
  if (!values['skip-update-check'] && await checkForUpdates({
    log, confirm, signal: lifecycle.signal,
  })) return;

  switch (command) {
    case 'compare': {
      if (!values.before || !values.after) fail('--before and --after assessment JSON reports are required');
      if (!['md', 'json'].includes(values.format)) fail('--format for compare must be md or json');
      const comparison = compareAssessments(readJson(values.before), readJson(values.after));
      const output = values.format === 'json' ? JSON.stringify(comparison, null, 2) : renderComparisonMarkdown(comparison);
      if (values.out) writeOut(values.out, `${output}\n`);
      else process.stdout.write(`${output}\n`);
      break;
    }
    case 'collect':
      await runCollect(values);
      break;
    case 'assess': {
      if (!values.evidence) fail('--evidence is required');
      const evidence = readJson(values.evidence);
      const rubric = rubricFor(values, profileFor(values, evidence));
      const assessment = assess({ rubric, evidence, answers: loadAnswers(values.answers), incident: incidentOverride(values, evidence, rubric) });
      const output = render(assessment, values.format);
      if (values.out) {
        writeOut(values.out, output);
        log(`Wrote ${values.format} report to ${values.out}`);
      } else process.stdout.write(`${output}\n`);
      log(`Overall score: ${assessment.overall.score ?? 'n/a'} (${assessment.overall.maturity?.name ?? 'insufficient data'}), ${assessment.improvements.length} improvement areas, ${assessment.overall.coverage}% coverage`);
      if (values['fail-under'] != null && (assessment.overall.score ?? 0) < Number(values['fail-under'])) process.exit(2);
      break;
    }
    case 'serve': {
      const path = values.demo ? DEMO_EVIDENCE[profileFor(values)] : values.evidence;
      if (!path) fail('--evidence is required (or use --demo)');
      if (values.demo && values.answers === options.answers.default) values.answers = profileFor(values) === 'post-breach' ? 'answers.post-breach-demo.json' : 'answers.demo.json';
      serve(values, readJson(path));
      break;
    }
    case 'run': {
      readPrimerCss();
      const { evidence } = await runCollect(values);
      serve(values, evidence, { collected: true });
      break;
    }
    case 'rubric': {
      const rubric = rubricFor(values, profileFor(values));
      for (const p of rubric.pillars) {
        process.stdout.write(`\n${p.name} (${p.url})\n`);
        for (const c of rubric.controls.filter((x) => x.pillar === p.id)) process.stdout.write(`  ${c.id}  [${c.type.padEnd(9)} w${c.weight}]  ${c.title}\n`);
      }
      if (rubric.incidentVectors?.length) {
        process.stdout.write('\nIncident entry points (--incident-vectors)\n');
        for (const v of rubric.incidentVectors) process.stdout.write(`  ${v.id.padEnd(24)} ${v.name}\n    Prioritizes: ${v.controls.join(', ')}\n`);
      }
      break;
    }
    default:
      fail(`Unknown command '${command}'. Run with --help.`);
  }
}

main().catch((err) => fail(err.message));
