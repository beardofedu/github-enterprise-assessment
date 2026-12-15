// Each check maps collected evidence to { status, finding, details }.
// status: pass | partial | fail | unknown | not_applicable

const STALE_DAYS = 365;
const SCORE = { pass: 1, partial: 0.5, fail: 0 };

// API error messages often end with their own period; avoid rendering "permission.." in findings.
const endSentence = (text) => text.replace(/([.!?])\.+$/, '$1');
const result = (status, finding, details = {}) => ({ status, finding: endSentence(finding), details });
const pct = (n) => `${Math.round(n * 100)}%`;
const listSome = (arr, n = 5) => (arr.length > n ? `${arr.slice(0, n).join(', ')} (+${arr.length - n} more)` : arr.join(', '));

function orgEntries(evidence) {
  return Object.entries(evidence.orgs || {});
}

/** Evaluates fn per organization and rolls the results into one enterprise-wide status. */
export function perOrg(evidence, key, fn, label, labels = {}) {
  const orgs = orgEntries(evidence);
  if (!orgs.length) return result('unknown', 'No organizations were collected.');
  const outcomes = [];
  const unknown = [];
  for (const [name, org] of orgs) {
    const probe = org[key];
    if (!probe?.ok) {
      unknown.push({ org: name, reason: probe?.error || 'not collected' });
      continue;
    }
    const r = fn(probe.data, name, org);
    if (r.status === 'unknown') unknown.push({ org: name, reason: r.note || 'not determinable' });
    else outcomes.push({ org: name, ...r });
  }
  const details = {
    orgs: outcomes,
    unknown,
    breakdown: {
      kind: 'organization',
      labels,
      items: [
        ...outcomes.map(({ org, status, note }) => ({ name: org, status, note })),
        ...unknown.map(({ org, reason }) => ({ name: org, status: 'unknown', note: reason })),
      ],
    },
  };
  const assessed = outcomes.filter((o) => o.status !== 'not_applicable');
  if (!assessed.length) {
    if (outcomes.length) return result('not_applicable', `Not applicable to the collected organizations (${outcomes.map((o) => o.note).filter(Boolean)[0] || 'no relevant configuration'}).`, details);
    return result('unknown', `Could not evaluate ${label}: ${unknown[0]?.reason || 'no data'}.`, details);
  }
  const avg = assessed.reduce((s, o) => s + SCORE[o.status], 0) / assessed.length;
  const status = avg === 1 ? 'pass' : avg === 0 ? 'fail' : 'partial';
  const passing = assessed.filter((o) => o.status === 'pass').length;
  const gaps = assessed.filter((o) => o.status !== 'pass').map((o) => (o.note ? `${o.org} (${o.note})` : o.org));
  let finding = `${passing} of ${assessed.length} organizations meet ${label}.`;
  if (gaps.length) finding += ` Gaps: ${listSome(gaps)}.`;
  if (unknown.length) finding += ` Not assessed: ${listSome(unknown.map((u) => u.org))}.`;
  return result(status, finding, { ...details, score: avg });
}

function inventory(data) {
  return Array.isArray(data) ? { items: data, truncated: false } : { items: data?.items || [], truncated: Boolean(data?.truncated) };
}

function postBreachPerOrg(evidence, key, fn, label, labels = {}) {
  const evaluated = perOrg(evidence, key, fn, label, labels);
  const truncated = Object.entries(evidence.orgs || {})
    .filter(([, org]) => org[key]?.ok && inventory(org[key].data).truncated)
    .map(([name]) => name);
  const retentionLimited = Object.entries(evidence.orgs || {})
    .filter(([, org]) => org[key]?.ok && org[key].data?.temporalCoverage && org[key].data.temporalCoverage.complete !== true)
    .map(([name]) => name);
  if (!truncated.length && !retentionLimited.length) return evaluated;
  const breakdown = evaluated.details.breakdown;
  const retentionNote = 'Audit log retention coverage is incomplete or unverified for the requested incident window; review retained audit log streaming data.';
  const items = breakdown.items.map((item) => {
    const limitations = [
      truncated.includes(item.name) ? 'Inventory truncated; not all items could be reviewed.' : '',
      retentionLimited.includes(item.name) ? retentionNote : '',
    ].filter(Boolean);
    return limitations.length ? { ...item, status: 'unknown', note: [item.note, ...limitations].filter(Boolean).join(' ') } : item;
  });
  const limitations = [
    truncated.length ? `The ${label} inventory was truncated for ${listSome(truncated)}; not all items could be reviewed.` : '',
    retentionLimited.length ? `${retentionNote} Affected organizations: ${listSome(retentionLimited)}.` : '',
  ].filter(Boolean).join(' ');
  return result('unknown', `${evaluated.finding} ${limitations}`, {
    ...evaluated.details, breakdown: { ...breakdown, items, truncated: Boolean(truncated.length) },
  });
}

function activeRepos(evidence) {
  const repos = [];
  const unavailable = [];
  let truncated = false;
  for (const [name, org] of orgEntries(evidence)) {
    if (!org.repos?.ok) {
      unavailable.push(name);
      continue;
    }
    truncated ||= org.repos.data.truncated;
    for (const r of org.repos.data.items) if (!r.archived && !r.fork) repos.push({ org: name, ...r });
  }
  return { repos, unavailable, truncated };
}

function sampledRepos(evidence) {
  const out = [];
  for (const [name, org] of orgEntries(evidence)) if (org.repoSample?.ok) for (const r of org.repoSample.data) out.push({ org: name, ...r });
  return out;
}

export function coverage(ratio, { pass, partial }) {
  return ratio >= pass ? 'pass' : ratio >= partial ? 'partial' : 'fail';
}

function repoCoverage(evidence, predicate, { label, pass = 0.9, partial = 0.5, requireSecurity = false, labels = {} }) {
  const { repos, unavailable, truncated } = activeRepos(evidence);
  const items = repos.map((repo) => {
    const name = `${repo.org}/${repo.name}`;
    if (requireSecurity && !repo.security_and_analysis) return { name, status: 'unknown', note: 'Security settings were not returned; excluded from the score.' };
    const matches = predicate(repo);
    if (matches == null) return { name, status: 'unknown', note: 'Feature status was not returned; excluded from the score.' };
    return { name, status: matches ? 'pass' : 'fail' };
  });
  const details = { unavailable, breakdown: { kind: 'repository', labels, items, unavailable, truncated } };
  const scoped = items.filter((item) => item.status !== 'unknown');
  if (!scoped.length) {
    const why = !repos.length ? 'no active repositories were collected'
      : requireSecurity && repos.every((repo) => !repo.security_and_analysis)
        ? 'repository security settings were not returned (the token needs admin access to repositories)'
        : 'repository feature statuses were not returned';
    return result('unknown', `Could not evaluate ${label}: ${why}.`, details);
  }
  const matching = items.filter((item) => item.status === 'pass').length;
  const ratio = matching / scoped.length;
  let finding = `${matching} of ${scoped.length} active repositories (${pct(ratio)}) ${label}.`;
  if (truncated) finding += ' Repository inventory was truncated by --max-repos.';
  return result(coverage(ratio, { pass, partial }), finding, { ...details, matching, total: scoped.length, ratio });
}

function sampleCoverage(evidence, field, predicate, { label, pass, partial, incompleteBlocksPass = false }) {
  const { repos, unavailable, truncated } = activeRepos(evidence);
  const sampled = sampledRepos(evidence);
  const key = (repo) => `${repo.org}/${repo.name}`;
  const samples = new Map(sampled.map((repo) => [key(repo), repo]));
  const inventory = new Map(repos.map((repo) => [key(repo), repo]));
  for (const repo of sampled) if (!inventory.has(key(repo))) inventory.set(key(repo), repo);
  const items = [...inventory].map(([name, repo]) => {
    const sample = samples.get(name);
    if (!sample) {
      const sampleProbe = evidence.orgs?.[repo.org]?.repoSample;
      const note = sampleProbe?.ok ? 'Not included in the repository sample.' : `Repository sample unavailable: ${sampleProbe?.error || 'not collected'}`;
      return { name, status: 'unknown', note };
    }
    if (!sample[field]?.ok) return { name, status: 'unknown', note: sample[field]?.error || 'Check was not collected.' };
    const matches = predicate(sample[field].data);
    if (matches == null) return { name, status: 'unknown', note: 'Inventory was truncated; not all items could be reviewed.' };
    return { name, status: matches ? 'pass' : 'fail' };
  });
  const details = { breakdown: { kind: 'repository', items, unavailable, truncated, sampled: true } };
  const sampledItems = items.filter((item) => samples.has(item.name));
  const assessed = sampledItems.filter((item) => item.status !== 'unknown');
  if (!assessed.length) return result('unknown', `Could not evaluate ${label}: no repository sample was collected.`, details);
  if (incompleteBlocksPass && sampledItems.some((item) => item.status === 'unknown')) {
    return result('unknown', `Could not evaluate ${label}: one or more sampled repository inventories are incomplete.`, details);
  }
  const matching = assessed.filter((item) => item.status === 'pass').length;
  const ratio = matching / assessed.length;
  return result(coverage(ratio, { pass, partial }), `${matching} of ${assessed.length} sampled active repositories (${pct(ratio)}) ${label}.`, { ...details, matching, total: assessed.length, ratio });
}

function securityEnabled(repo, field) {
  const status = repo.security_and_analysis?.[field]?.status;
  return status === 'enabled' ? true : status === 'disabled' ? false : null;
}

function enterpriseProbe(evidence, key, fn, label) {
  if (!evidence.enterprise) return result('unknown', `Enterprise-level ${label} requires running with --enterprise.`);
  const p = evidence.enterprise[key];
  if (!p?.ok) return result('unknown', `Could not read ${label}: ${p?.error || 'not collected'}.`);
  return fn(p.data);
}

function targetsDefaultBranch(rs) {
  const include = rs.conditions?.ref_name?.include || [];
  return rs.target === 'branch' && include.some((r) => r === '~DEFAULT_BRANCH' || r === '~ALL');
}

function rulesetStatus(rulesets, ruleTypes, filter = () => true) {
  const relevant = rulesets.filter((rs) => filter(rs) && rs.rules.some((t) => ruleTypes.includes(t)));
  if (relevant.some((rs) => rs.enforcement === 'active')) return { status: 'pass' };
  if (relevant.some((rs) => rs.enforcement === 'evaluate')) return { status: 'partial', note: 'evaluate mode only' };
  return { status: 'fail', note: 'no matching ruleset' };
}

const DAY_MS = 86400000;

/** Incident window from post-breach intake; end dates are inclusive. */
function incidentWindow(evidence) {
  const { start, end } = evidence.meta?.incident || {};
  if (!start) return null;
  return { start: Date.parse(start), end: end ? Date.parse(end) + DAY_MS : Infinity, label: `${start} to ${end || 'present'}` };
}

const inWindow = (window, timestamp) => {
  const t = Date.parse(timestamp);
  return Number.isFinite(t) && t >= window.start && t < window.end;
};

const NO_START = 'incident start date not provided';

export const checks = {
  'GOV-01': (ev) => {
    if (!ev.enterprise) return result('unknown', 'Identity provider configuration requires running with --enterprise.');
    const { saml, oidc } = ev.enterprise;
    if (saml?.ok && saml.data) return result('pass', 'SAML single sign-on is configured for the enterprise.');
    if (oidc?.ok && oidc.data) return result('pass', 'OIDC (Enterprise Managed Users) identity provider is configured.');
    if (saml?.ok && oidc?.ok) return result('fail', 'No enterprise SAML or OIDC identity provider is configured.');
    return result('unknown', `Could not read identity provider configuration: ${[!saml?.ok && (saml?.error || 'SAML not collected'), !oidc?.ok && (oidc?.error || 'OIDC not collected')].filter(Boolean).join('; ')}.`);
  },
  'GOV-02': (ev) => {
    const e = ev.enterprise;
    if (e?.twoFactor?.ok && e.twoFactor.data === 'ENABLED') return result('pass', 'The enterprise requires two-factor authentication for all organizations.');
    if (e?.oidc?.ok && e.oidc.data) return result('pass', 'Authentication (including MFA) is delegated to the OIDC identity provider.');
    return perOrg(ev, 'settings', (s) => (s.two_factor_requirement_enabled == null ? { status: 'unknown', note: 'requires org owner' } : { status: s.two_factor_requirement_enabled ? 'pass' : 'fail' }), 'the two-factor authentication requirement', { pass: 'Enabled', fail: 'Disabled' });
  },
  'GOV-03': (ev) =>
    enterpriseProbe(ev, 'auditLogStreams', (streams) => {
      const enabled = streams.filter((s) => s.enabled);
      return enabled.length ? result('pass', `Audit log streaming is enabled (${enabled.map((s) => s.type).join(', ')}).`) : result('fail', 'No enabled audit log stream is configured.');
    }, 'audit log streaming'),
  'GOV-04': (ev) => enterpriseProbe(ev, 'ipAllowList', (v) => (v === 'ENABLED' ? result('pass', 'The enterprise IP allow list is enabled.') : result('fail', 'The enterprise IP allow list is not enabled.')), 'the IP allow list setting'),
  'GOV-05': (ev) =>
    perOrg(ev, 'settings', (s) => {
      const p = s.default_repository_permission;
      if (!p) return { status: 'unknown', note: 'requires org owner' };
      if (p === 'none' || p === 'read') return { status: 'pass' };
      return { status: p === 'write' ? 'partial' : 'fail', note: `base permission '${p}'` };
    }, 'a least-privilege base repository permission'),
  'GOV-06': (ev) =>
    perOrg(ev, 'settings', (s) => {
      const v = s.members_can_create_public_repositories;
      if (v == null) return { status: 'unknown', note: 'requires org owner' };
      return v ? { status: 'fail', note: 'members can create public repos' } : { status: 'pass' };
    }, 'the public repository creation restriction'),
  'GOV-07': (ev) => perOrg(ev, 'rulesets', (rs) => rulesetStatus(rs, ['pull_request'], targetsDefaultBranch), 'default-branch pull request rulesets'),
  'GOV-08': (ev) => perOrg(ev, 'rulesets', (rs) => rulesetStatus(rs, ['required_status_checks', 'workflows'], (r) => r.target === 'branch'), 'required status check rulesets'),
  'GOV-09': (ev) => perOrg(ev, 'customProperties', (props) => (props.length ? { status: 'pass' } : { status: 'fail', note: 'no custom properties' }), 'custom property definitions'),
  'GOV-10': (ev) =>
    perOrg(ev, 'owners', (n) => {
      if (n <= 5) return { status: 'pass' };
      return { status: n <= 10 ? 'partial' : 'fail', note: `${n} owners` };
    }, 'an owner count of five or fewer'),
  'SEC-01': (ev) => repoCoverage(ev, (r) => securityEnabled(r, 'secret_scanning'), { label: 'have secret scanning enabled', requireSecurity: true, labels: { pass: 'Enabled', fail: 'Disabled' } }),
  'SEC-02': (ev) => repoCoverage(ev, (r) => securityEnabled(r, 'secret_scanning_push_protection'), { label: 'have push protection enabled', requireSecurity: true, labels: { pass: 'Enabled', fail: 'Disabled' } }),
  'SEC-03': (ev) => repoCoverage(ev, (r) => securityEnabled(r, 'dependabot_security_updates'), { label: 'have Dependabot security updates enabled', requireSecurity: true, labels: { pass: 'Enabled', fail: 'Disabled' } }),
  'SEC-04': (ev) =>
    perOrg(ev, 'securityConfigurations', (configs, _name, org) => {
      const withCodeScanning = configs.filter((c) => c.code_scanning_default_setup === 'enabled');
      if (!withCodeScanning.length) return { status: 'fail', note: 'no configuration enables code scanning' };
      if (!org.securityConfigurationDefaults?.ok) return { status: 'unknown', note: org.securityConfigurationDefaults?.error || 'security configuration defaults unavailable' };
      const defaults = org.securityConfigurationDefaults.data;
      const isDefault = defaults.some((d) => d.default_for_new_repos !== 'none' && withCodeScanning.some((c) => c.id === d.configuration_id));
      return isDefault ? { status: 'pass' } : { status: 'partial', note: 'code scanning configuration is not a default' };
    }, 'code scanning in a code security configuration'),
  'SEC-05': (ev) =>
    perOrg(ev, 'securityConfigurationDefaults', (defaults) => {
      const scopes = defaults.map((d) => d.default_for_new_repos).filter((s) => s && s !== 'none');
      if (scopes.includes('all')) return { status: 'pass' };
      if (scopes.length) return { status: 'partial', note: `default only for ${scopes.join('/')}` };
      return { status: 'fail', note: 'no default configuration' };
    }, 'a default code security configuration for new repositories'),
  'SEC-06': (ev) =>
    perOrg(ev, 'dependabotCriticalHigh', ({ count, truncated }, _name, org) => {
      const repoCount = org.repos?.ok ? org.repos.data.items.filter((r) => !r.archived).length : null;
      const label = `${count}${truncated ? '+' : ''} open critical/high`;
      if (count === 0) return { status: 'pass' };
      if (repoCount == null) return { status: count < 50 ? 'partial' : 'fail', note: label };
      const ratio = count / Math.max(1, repoCount);
      return { status: ratio <= 0.1 ? 'pass' : ratio <= 1 ? 'partial' : 'fail', note: label };
    }, 'a managed critical/high Dependabot alert backlog'),
  'SEC-07': (ev) =>
    perOrg(ev, 'secretScanningOpen', ({ count, truncated }) => {
      if (count === 0) return { status: 'pass' };
      return { status: count <= 5 ? 'partial' : 'fail', note: `${count}${truncated ? '+' : ''} open secret alerts` };
    }, 'zero open secret scanning alerts'),
  'SEC-08': (ev) =>
    perOrg(ev, 'actionsPermissions', (p) => {
      if (p.enabled_repositories === 'none') return { status: 'not_applicable', note: 'Actions disabled' };
      if (p.allowed_actions === 'all') return { status: 'fail', note: 'all actions allowed' };
      return { status: 'pass' };
    }, 'restricted allowed actions'),
  'SEC-09': (ev) =>
    perOrg(ev, 'workflowPermissions', (p) => {
      if (p.default_workflow_permissions === 'write') return { status: 'fail', note: 'write by default' };
      if (p.can_approve_pull_request_reviews) return { status: 'partial', note: 'Actions can approve PRs' };
      return { status: 'pass' };
    }, 'read-only default workflow permissions'),
  'SEC-10': (ev) => perOrg(ev, 'communityFiles', (f) => (f.securityPolicy ? { status: 'pass' } : { status: 'fail', note: 'no .github/SECURITY.md' }), 'a default security policy'),
  'ARC-01': (ev) =>
    perOrg(ev, 'selfHostedRunners', (count, _name, org) => {
      if (count === 0) return { status: 'not_applicable', note: 'no self-hosted runners' };
      if (!org.runnerGroups?.ok) return { status: 'unknown', note: 'runner groups unavailable' };
      const groups = org.runnerGroups.data;
      if (groups.some((g) => g.allows_public_repositories)) return { status: 'fail', note: 'runner group allows public repos' };
      if (groups.every((g) => g.visibility === 'all')) return { status: 'partial', note: 'runner groups open to all repos' };
      return { status: 'pass' };
    }, 'scoped self-hosted runner groups'),
  'ARC-02': (ev) => {
    const cutoff = Date.now() - STALE_DAYS * 86400000;
    return repoCoverage(ev, (repo) => !repo.pushed_at || Date.parse(repo.pushed_at) >= cutoff, { label: `were pushed to within ${STALE_DAYS} days (others should be archived)`, pass: 0.9, partial: 0.75 });
  },
  'PB-01': (ev) => {
    const window = incidentWindow(ev);
    const evaluated = perOrg(ev, 'orgSecrets', ({ items, truncated }) => {
      if (!window) return { status: 'unknown', note: NO_START };
      if (truncated && !items.some((s) => !(Date.parse(s.updated_at) >= window.start))) {
        return { status: 'unknown', note: 'secret inventory was truncated; not all secrets were reviewed' };
      }
      if (!items.length) return { status: 'not_applicable', note: 'no organization secrets' };
      const stale = items.filter((s) => !(Date.parse(s.updated_at) >= window.start)).map((s) => s.name);
      if (!stale.length) return { status: 'pass' };
      const note = `${stale.length}${truncated ? '+' : ''} of ${items.length} not rotated: ${listSome(stale, 3)}`;
      return { status: stale.length === items.length ? 'fail' : 'partial', note };
    }, 'organization secret rotation since the incident started', { pass: 'All rotated', fail: 'Not rotated' });
    const truncated = Object.values(ev.orgs || {}).some((org) => org.orgSecrets?.ok && inventory(org.orgSecrets.data).truncated);
    if (truncated && evaluated.status === 'pass') {
      return result('unknown', `${evaluated.finding} The secret inventory was truncated; not all secrets could be reviewed.`, evaluated.details);
    }
    return evaluated;
  },
  'PB-02': (ev) => {
    const window = incidentWindow(ev);
    return postBreachPerOrg(ev, 'credentialAuthorizations', ({ items, truncated }) => {
      if (!window) return { status: 'unknown', note: NO_START };
      const recent = items.filter((c) => inWindow(window, c.authorizedAt));
      if (!recent.length) return truncated ? { status: 'unknown', note: 'credential list was truncated; not all authorizations were reviewed' } : { status: 'pass' };
      const who = [...new Set(recent.map((c) => c.login))];
      return { status: 'partial', note: `${recent.length} credential(s) authorized during the incident window by ${listSome(who, 3)}` };
    }, 'no unreviewed SSO credential authorizations from the incident window', { pass: 'None to review', partial: 'Review required' });
  },
  'PB-03': (ev) => {
    const window = incidentWindow(ev);
    const evaluated = postBreachPerOrg(ev, 'webhooks', (data) => {
      const { items: hooks } = inventory(data);
      const insecure = hooks.filter((h) => h.insecureSsl);
      const nonHttps = hooks.filter((h) => h.https === false);
      if (insecure.length || nonHttps.length) {
        const findings = [];
        if (insecure.length) findings.push(`${insecure.length} webhook(s) skip TLS verification (${listSome(insecure.map((h) => h.host), 3)})`);
        if (nonHttps.length) findings.push(`${nonHttps.length} webhook(s) use non-HTTPS URLs (${listSome(nonHttps.map((h) => h.host), 3)})`);
        return { status: 'fail', note: findings.join('; ') };
      }
      if (hooks.some((h) => h.https == null)) return { status: 'unknown', note: 'could not verify the URL scheme for every webhook' };
      if (inventory(data).truncated) return { status: 'unknown', note: 'webhook inventory was truncated; not all hooks were reviewed' };
      if (!hooks.length) return { status: 'pass' };
      if (!window) return { status: 'partial', note: `${NO_START}; review all ${hooks.length} webhook(s)` };
      const changed = hooks.filter((h) => inWindow(window, h.createdAt) || inWindow(window, h.updatedAt));
      if (!changed.length) return { status: 'pass' };
      return { status: 'partial', note: `${changed.length} webhook(s) created or changed during the incident window (${listSome(changed.map((h) => h.host), 3)})` };
    }, 'verified organization webhooks with TLS verification');
    const unknownScheme = Object.entries(ev.orgs || {})
      .filter(([, org]) => org.webhooks?.ok && inventory(org.webhooks.data).items.some((hook) => hook.https == null))
      .map(([name]) => name);
    if (evaluated.status === 'pass' && unknownScheme.length) {
      return result('unknown', `${evaluated.finding} HTTPS status could not be verified for ${listSome(unknownScheme)}.`, evaluated.details);
    }
    return evaluated;
  },
  'PB-04': (ev) => {
    const window = incidentWindow(ev);
    return postBreachPerOrg(ev, 'appInstallations', (data) => {
      const { items: installs, truncated } = inventory(data);
      if (truncated) return { status: 'unknown', note: 'app installation inventory was truncated; not all installations were reviewed' };
      if (!installs.length) return { status: 'pass' };
      if (!window) return { status: 'partial', note: `${NO_START}; review all ${installs.length} installation(s)` };
      const changed = installs.filter((i) => inWindow(window, i.createdAt) || inWindow(window, i.updatedAt));
      if (!changed.length) return { status: 'pass' };
      return { status: 'partial', note: `${changed.length} app installation(s) created or changed during the incident window (${listSome(changed.map((i) => i.app), 3)})` };
    }, 'no unreviewed GitHub App installation changes from the incident window');
  },
  'PB-05': (ev) => {
    const window = incidentWindow(ev);
    const suspicious = (key) => !key.readOnly && (!window || inWindow(window, key.createdAt));
    return sampleCoverage(ev, 'deployKeys', (data) => {
      const { items: keys, truncated } = inventory(data);
      return truncated ? null : !keys.some(suspicious);
    }, {
      label: window ? 'have no write-enabled deploy keys added during the incident window' : 'have no write-enabled deploy keys (incident start date not provided)',
      pass: 1,
      partial: 0.9,
      incompleteBlocksPass: true,
    });
  },
  'PB-06': (ev, { rubric } = {}) => {
    const expected = Array.isArray(rubric?.highRiskAuditActions) ? JSON.stringify([...rubric.highRiskAuditActions].sort()) : null;
    return postBreachPerOrg(ev, 'auditLogEvents', ({ highRisk, highRiskActions, truncated, temporalCoverage }) => {
      // Counts are classified at collection time, so they are only meaningful for the action list that produced them.
      if (!expected) return { status: 'unknown', note: 'the selected rubric does not define highRiskAuditActions' };
      if (!Array.isArray(highRiskActions)) return { status: 'unknown', note: 'evidence does not record which high-risk audit actions were counted; recollect' };
      if (JSON.stringify([...highRiskActions].sort()) !== expected) return { status: 'unknown', note: 'high-risk audit actions changed since collection; recollect' };
      const entries = Object.entries(highRisk).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      const total = entries.reduce((sum, [, n]) => sum + n, 0);
      if (!total) {
        if (temporalCoverage && temporalCoverage.complete !== true) return { status: 'unknown', note: 'audit log retention coverage is incomplete or unverified; review retained audit log streaming data' };
        return truncated ? { status: 'unknown', note: 'the incident window exceeded the 1,000-event scan limit; use audit log streaming or a shorter window' } : { status: 'pass' };
      }
      return { status: 'partial', note: `${total}${truncated ? '+' : ''} high-risk events: ${listSome(entries.map(([action, n]) => `${action} ×${n}`), 4)}` };
    }, 'no unreviewed high-risk audit log events in the incident window', { pass: 'None to review', partial: 'Review required' });
  },
  'PB-07': (ev) =>
    perOrg(ev, 'actionsPermissions', (p) => {
      if (p.enabled_repositories === 'none') return { status: 'not_applicable', note: 'Actions disabled' };
      if (p.sha_pinning_required === true) return { status: 'pass' };
      if (p.sha_pinning_required === false) return { status: 'fail', note: 'SHA pinning not required' };
      return { status: 'unknown', note: 'SHA pinning setting was not returned by this GitHub version' };
    }, 'required full-length commit SHA pinning for actions', { pass: 'Required', fail: 'Not required' }),
  'COL-01': (ev) => sampleCoverage(ev, 'codeowners', (has) => has, { label: 'have a CODEOWNERS file', pass: 0.8, partial: 0.4 }),
  'COL-02': (ev) => repoCoverage(ev, (r) => r.description.trim().length > 0, { label: 'have a description', pass: 0.8, partial: 0.5 }),
  'COL-03': (ev) => perOrg(ev, 'communityFiles', (f) => (f.contributing ? { status: 'pass' } : { status: 'fail', note: 'no .github/CONTRIBUTING.md' }), 'default contributing guidelines'),
  'PRD-01': (ev) => sampleCoverage(ev, 'workflows', (n) => n > 0, { label: 'have GitHub Actions workflows', pass: 0.7, partial: 0.4 }),
  'PRD-02': (ev) => {
    let total = 0;
    let active = 0;
    let assessed = 0;
    const errors = [];
    for (const [name, org] of orgEntries(ev)) {
      if (org.copilot?.ok) {
        assessed++;
        total += org.copilot.data.total;
        active += org.copilot.data.active;
      } else errors.push(`${name}: ${org.copilot?.error || 'not collected'}`);
    }
    if (!assessed) return result('unknown', `Could not read Copilot seat data: ${errors[0] || 'no organizations'}.`);
    if (!total) return result('fail', 'No Copilot seats are assigned in the assessed organizations.', { total, active });
    const ratio = active / total;
    return result(coverage(ratio, { pass: 0.7, partial: 0.4 }), `${active} of ${total} assigned Copilot seats (${pct(ratio)}) were active this billing cycle.`, { total, active, ratio });
  },
};
