import { GitHubClient } from './github-client.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const COLLECTOR_VERSION = 1;
export const PROFILES = ['well-architected', 'post-breach'];

// Audit log actions that indicate persistence, privilege escalation, or control tampering are maintained
// with the post-breach rubric so the daily mappings workflow can update them as data.
export const HIGH_RISK_AUDIT_ACTIONS = JSON.parse(readFileSync(new URL('../rubric/post-breach.json', import.meta.url), 'utf8')).highRiskAuditActions;

export const isHighRiskAction = (action, actions = HIGH_RISK_AUDIT_ACTIONS) => actions.some((prefix) => action === prefix || action?.startsWith(`${prefix}.`));

function auditPhrase({ start, end }) {
  return end ? `created:${start}..${end}` : `created:>=${start}`;
}

/** Read-only probes used only by the post-breach profile. Secret values, key material, and full webhook URLs are never stored. */
function collectPostBreach(client, o, incident, highRiskAuditActions) {
  const hostOf = (url) => {
    try { return new URL(url).hostname; } catch { return 'unparseable URL'; }
  };
  const httpsOf = (url) => {
    try { return new URL(url).protocol === 'https:'; } catch { return null; }
  };
  return {
    orgSecrets: probe(async () => {
      const { items, truncated } = await client.paginate(`/orgs/${o}/actions/secrets?per_page=100`, { max: 1000, pick: (d) => d.secrets });
      return { items: items.map((x) => ({ name: x.name, updated_at: x.updated_at })), truncated };
    }),
    credentialAuthorizations: probe(async () => {
      const { items, truncated } = await client.paginate(`/orgs/${o}/credential-authorizations?per_page=100`, { max: 5000 });
      return {
        items: items.map((c) => ({ login: c.login, type: c.credential_type, authorizedAt: c.credential_authorized_at, accessedAt: c.credential_accessed_at ?? null })),
        truncated,
      };
    }),
    webhooks: probe(async () => {
      const { items, truncated } = await client.paginate(`/orgs/${o}/hooks?per_page=100`, { max: 500 });
      return { items: items.map((h) => ({
        id: h.id, active: Boolean(h.active), host: hostOf(h.config?.url), https: httpsOf(h.config?.url), insecureSsl: String(h.config?.insecure_ssl ?? '0') === '1',
        events: h.events || [], createdAt: h.created_at, updatedAt: h.updated_at,
      })), truncated };
    }),
    appInstallations: probe(async () => {
      const { items, truncated } = await client.paginate(`/orgs/${o}/installations?per_page=100`, { max: 500, pick: (d) => d.installations });
      return { items: items.map((i) => ({
        app: i.app_slug, createdAt: i.created_at, updatedAt: i.updated_at, repositorySelection: i.repository_selection,
      })), truncated };
    }),
    auditLogEvents: incident?.start
      ? probe(async () => {
        const host = new URL(client.apiUrl).hostname;
        const cloud = host === 'api.github.com' || /^api\.[a-z0-9-]+\.ghe\.com$/.test(host);
        const availableFrom = cloud ? new Date(Date.now() - 180 * 86400000).toISOString() : null;
        const temporalCoverage = {
          retentionDays: cloud ? 180 : null,
          availableFrom,
          complete: cloud ? Date.parse(incident.start) >= Date.parse(availableFrom) : null,
        };
        const phrase = encodeURIComponent(auditPhrase(incident));
        const { items, truncated } = await client.paginate(`/orgs/${o}/audit-log?phrase=${phrase}&per_page=100`, { max: 1000 });
        const highRisk = {};
        for (const event of items) if (isHighRiskAction(event.action, highRiskAuditActions)) highRisk[event.action] = (highRisk[event.action] || 0) + 1;
        const eventHashes = items.map((event) => createHash('sha256').update(JSON.stringify(event, (_key, value) =>
          value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
            : value)).digest('hex')).sort();
        const eventsDigest = createHash('sha256').update(JSON.stringify(eventHashes)).digest('hex');
        return { window: { start: incident.start, end: incident.end || null }, scanned: items.length, truncated, highRisk, highRiskActions: [...highRiskAuditActions].sort(), eventsDigest, temporalCoverage };
      })
      : Promise.resolve({ ok: false, error: 'Incident start date not provided; audit log was not queried.' }),
  };
}

/** Runs an API call and records success or failure without throwing, so one denied endpoint never aborts the run. */
export async function probe(fn) {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    return { ok: false, error: err.message, status: err.status ?? null };
  }
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

const enterpriseQuery = (field) => `query($slug: String!) { enterprise(slug: $slug) { ownerInfo { ${field} } } }`;

async function enterpriseField(client, slug, field, pick) {
  return probe(async () => {
    const data = await client.graphql(enterpriseQuery(field), { slug });
    if (!data.enterprise) throw new Error(`Enterprise '${slug}' not found or not accessible`);
    if (!data.enterprise.ownerInfo) throw new Error('Enterprise owner information is not accessible (enterprise owner required)');
    return pick(data.enterprise.ownerInfo);
  });
}

async function listEnterpriseOrgs(client, slug) {
  const logins = [];
  let after = null;
  do {
    const data = await client.graphql(
      `query($slug: String!, $after: String) { enterprise(slug: $slug) { organizations(first: 100, after: $after) { nodes { login } pageInfo { hasNextPage endCursor } } } }`,
      { slug, after },
    );
    if (!data.enterprise) throw new Error(`Enterprise '${slug}' not found or not accessible`);
    const conn = data.enterprise.organizations;
    logins.push(...conn.nodes.map((n) => n.login));
    after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (after);
  return logins;
}

export async function collectEnterprise(client, slug) {
  const [saml, oidc, twoFactor, ipAllowList, auditLogStreams] = await Promise.all([
    enterpriseField(client, slug, 'samlIdentityProvider { id }', (o) => Boolean(o.samlIdentityProvider)),
    enterpriseField(client, slug, 'oidcProvider { id }', (o) => Boolean(o.oidcProvider)),
    enterpriseField(client, slug, 'twoFactorRequiredSetting', (o) => o.twoFactorRequiredSetting),
    enterpriseField(client, slug, 'ipAllowListEnabledSetting', (o) => o.ipAllowListEnabledSetting),
    probe(async () => {
      const streams = await client.get(`/enterprises/${encodeURIComponent(slug)}/audit-log/streams`);
      return (streams || []).map((s) => ({ type: s.stream_type, enabled: s.enabled !== false }));
    }),
  ]);
  return { slug, saml, oidc, twoFactor, ipAllowList, auditLogStreams };
}

function slimRepo(r) {
  return {
    name: r.name,
    visibility: r.visibility,
    archived: Boolean(r.archived),
    fork: Boolean(r.fork),
    pushed_at: r.pushed_at,
    description: r.description || '',
    security_and_analysis: r.security_and_analysis || null,
  };
}

export function selectRepositorySample(repos, { org, sampleSize, strategy = 'recent', seed = 'github-enterprise-assessment' }) {
  const active = repos.filter((repo) => !repo.archived && !repo.fork);
  if (strategy === 'recent') return active.slice(0, sampleSize);
  if (strategy !== 'stratified') throw new Error(`Unknown sample strategy '${strategy}'`);
  const groups = new Map();
  for (const repo of active) {
    const category = repo.visibility || 'unknown';
    const group = groups.get(category) || [];
    const rank = createHash('sha256').update(JSON.stringify([seed, org, repo.name])).digest('hex');
    group.push({ repo, rank });
    groups.set(category, group);
  }
  const ordered = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([, group]) => group.sort((a, b) => a.rank.localeCompare(b.rank) || a.repo.name.localeCompare(b.repo.name)));
  const selected = [];
  for (let i = 0; selected.length < sampleSize && ordered.some((group) => i < group.length); i++) {
    for (const group of ordered) {
      if (group[i] && selected.length < sampleSize) selected.push(group[i].repo);
    }
  }
  return selected;
}

function organizationSettings(s) {
  return {
    two_factor_requirement_enabled: s?.two_factor_requirement_enabled ?? null,
    default_repository_permission: s?.default_repository_permission ?? null,
    members_can_create_public_repositories: s?.members_can_create_public_repositories ?? null,
    plan: s?.plan?.name ?? null,
  };
}

function estimateRequestCount(orgList, repositoryCounts, { enterprise, sampleSize, maxRepos, profile }) {
  const extraOrg = profile === 'post-breach' ? 5 : 0;
  const extraRepo = profile === 'post-breach' ? 1 : 0;
  const estimate = (enterprise ? 5 : 0) + (orgList.length ? Math.ceil(orgList.length / 100) : 0) + orgList.reduce((total, org) => {
    const knownCount = repositoryCounts[org];
    const boundedCount = Math.min(knownCount ?? maxRepos, maxRepos);
    const repoPages = Math.max(1, Math.ceil(boundedCount / 100));
    const sampledRepos = Math.min(sampleSize, boundedCount);
    return total + 16 + extraOrg + repoPages + (sampledRepos * (2 + extraRepo));
  }, 0);
  return Math.max(1, estimate);
}

export async function collectOrg(client, org, { sampleSize = 25, maxRepos = 1000, concurrency = 4, orgInfo, sampleStrategy = 'recent', sampleSeed = 'github-enterprise-assessment', profile = 'well-architected', incident = null, highRiskAuditActions = HIGH_RISK_AUDIT_ACTIONS } = {}) {
  const o = encodeURIComponent(org);
  const settings = orgInfo
    ? Promise.resolve(orgInfo.ok ? { ...orgInfo, data: organizationSettings(orgInfo.data) } : orgInfo)
    : probe(async () => organizationSettings(await client.get(`/orgs/${o}`)));
  const rulesets = probe(async () => {
    const { items } = await client.paginate(`/orgs/${o}/rulesets?per_page=100`, { max: 50 });
    return mapLimit(items, concurrency, async (rs) => {
      const d = await client.get(`/orgs/${o}/rulesets/${rs.id}`);
      return { name: d.name, target: d.target, enforcement: d.enforcement, conditions: d.conditions || {}, rules: (d.rules || []).map((r) => r.type) };
    });
  });
  const customProperties = probe(async () => (await client.get(`/orgs/${o}/properties/schema`)).map((p) => p.property_name));
  const owners = probe(async () => (await client.paginate(`/orgs/${o}/members?role=admin&per_page=100`, { max: 500 })).items.length);
  const actionsPermissions = probe(() => client.get(`/orgs/${o}/actions/permissions`));
  const workflowPermissions = probe(() => client.get(`/orgs/${o}/actions/permissions/workflow`));
  const runnerGroups = probe(async () => {
    const data = await client.get(`/orgs/${o}/actions/runner-groups?per_page=100`);
    return (data.runner_groups || []).map((g) => ({ name: g.name, visibility: g.visibility, allows_public_repositories: Boolean(g.allows_public_repositories) }));
  });
  const selfHostedRunners = probe(async () => (await client.get(`/orgs/${o}/actions/runners?per_page=1`)).total_count ?? 0);
  const securityConfigurations = probe(async () =>
    (await client.get(`/orgs/${o}/code-security/configurations?per_page=100`)).map((c) => ({
      id: c.id,
      name: c.name,
      secret_scanning: c.secret_scanning,
      secret_scanning_push_protection: c.secret_scanning_push_protection,
      dependabot_alerts: c.dependabot_alerts,
      dependabot_security_updates: c.dependabot_security_updates,
      code_scanning_default_setup: c.code_scanning_default_setup,
    })),
  );
  const securityConfigurationDefaults = probe(async () =>
    (await client.get(`/orgs/${o}/code-security/configurations/defaults`)).map((d) => ({ default_for_new_repos: d.default_for_new_repos, configuration_id: d.configuration?.id ?? null })),
  );
  const dependabotCriticalHigh = probe(async () => {
    const { items, truncated } = await client.paginate(`/orgs/${o}/dependabot/alerts?state=open&severity=critical,high&per_page=100`, { max: 1000 });
    return { count: items.length, truncated };
  });
  const secretScanningOpen = probe(async () => {
    const { items, truncated } = await client.paginate(`/orgs/${o}/secret-scanning/alerts?state=open&per_page=100`, { max: 1000 });
    return { count: items.length, truncated };
  });
  const communityFiles = probe(async () => {
    const exists = async (path) => {
      try {
        await client.get(`/repos/${o}/.github/contents/${path}`);
        return true;
      } catch (err) {
        if (err.status === 404) return false;
        throw err;
      }
    };
    const [security, contributing] = await Promise.all([exists('SECURITY.md'), exists('CONTRIBUTING.md')]);
    return { securityPolicy: security, contributing };
  });
  const copilot = probe(async () => {
    const b = await client.get(`/orgs/${o}/copilot/billing`);
    return { total: b.seat_breakdown?.total ?? 0, active: b.seat_breakdown?.active_this_cycle ?? 0 };
  });
  const repos = probe(async () => {
    const { items, truncated } = await client.paginate(`/orgs/${o}/repos?type=all&sort=pushed&per_page=100`, { max: maxRepos });
    return { items: items.map(slimRepo), truncated };
  });

  const postBreach = profile === 'post-breach' ? collectPostBreach(client, o, incident, highRiskAuditActions) : null;
  const result = {
    settings: await settings,
    rulesets: await rulesets,
    customProperties: await customProperties,
    owners: await owners,
    actionsPermissions: await actionsPermissions,
    workflowPermissions: await workflowPermissions,
    runnerGroups: await runnerGroups,
    selfHostedRunners: await selfHostedRunners,
    securityConfigurations: await securityConfigurations,
    securityConfigurationDefaults: await securityConfigurationDefaults,
    dependabotCriticalHigh: await dependabotCriticalHigh,
    secretScanningOpen: await secretScanningOpen,
    communityFiles: await communityFiles,
    copilot: await copilot,
    repos: await repos,
    repoSample: { ok: false, error: 'Repository list unavailable' },
  };
  if (postBreach) for (const [key, value] of Object.entries(postBreach)) result[key] = await value;

  if (result.repos.ok) {
    const active = selectRepositorySample(result.repos.data.items, { org, sampleSize, strategy: sampleStrategy, seed: sampleSeed });
    result.repoSample = await probe(async () =>
      mapLimit(active, concurrency, async (r) => {
        const rp = `/repos/${o}/${encodeURIComponent(r.name)}`;
        const codeowners = await probe(async () => {
          try {
            await client.get(`${rp}/codeowners/errors`);
            return true;
          } catch (err) {
            if (err.status === 404) return false;
            throw err;
          }
        });
        const workflows = await probe(async () => (await client.get(`${rp}/actions/workflows?per_page=1`)).total_count ?? 0);
        if (!postBreach) return { name: r.name, codeowners, workflows };
        const deployKeys = await probe(async () => {
          const { items, truncated } = await client.paginate(`${rp}/keys?per_page=100`, { max: 500 });
          return {
            items: items.map((k) => ({ readOnly: Boolean(k.read_only), createdAt: k.created_at, lastUsed: k.last_used ?? null })),
            truncated,
          };
        });
        return { name: r.name, codeowners, workflows, deployKeys };
      }),
    );
  }
  return result;
}

/** Raised when an enterprise slug is given but its organizations cannot be listed with the current token. */
export class EnterpriseUnavailableError extends Error {
  constructor(enterprise, cause) {
    super(`Enterprise '${enterprise}' is not available to the authenticated token: ${cause}`);
    this.name = 'EnterpriseUnavailableError';
    this.enterprise = enterprise;
    this.detail = cause;
  }
}

export async function collect({ token, apiUrl, enterprise, orgs, tokenOrgFallback = false, sampleSize = 25, sampleStrategy = 'recent', sampleSeed = 'github-enterprise-assessment', maxRepos = 1000, durationMinutes = null, profile = 'well-architected', incident = null, highRiskAuditActions = HIGH_RISK_AUDIT_ACTIONS, log = () => {}, fetchImpl } = {}) {
  if (!['recent', 'stratified'].includes(sampleStrategy)) throw new Error(`Unknown sample strategy '${sampleStrategy}'`);
  if (!PROFILES.includes(profile)) throw new Error(`Unknown profile '${profile}'`);
  const client = new GitHubClient({ token, apiUrl, fetchImpl });
  if (durationMinutes) client.setRequestIntervalMs(1000);
  let orgList = orgs?.length ? orgs : null;
  let orgDiscovery = { ok: true, source: 'cli' };

  if (!orgList && enterprise) {
    log(`Discovering organizations in enterprise '${enterprise}'...`);
    const found = await probe(() => listEnterpriseOrgs(client, enterprise));
    if (found.ok) {
      orgList = found.data;
      orgDiscovery = { ok: true, source: 'enterprise' };
    } else if (!tokenOrgFallback) {
      throw new EnterpriseUnavailableError(enterprise, found.error);
    } else {
      orgDiscovery = { ok: false, source: 'enterprise', error: found.error };
    }
  }
  if (!orgList) {
    log('Falling back to organizations visible to the token...');
    const mine = await probe(async () => (await client.paginate('/user/orgs?per_page=100', { max: 1000 })).items.map((x) => x.login));
    orgList = mine.ok ? mine.data : [];
    if (!orgDiscovery.error) orgDiscovery = { ok: mine.ok, source: 'user', error: mine.error };
  }

  const repositoryCounts = Object.fromEntries(orgList.map((org) => [org, null]));
  if (durationMinutes) {
    const preliminaryEstimate = estimateRequestCount(orgList, repositoryCounts, { enterprise, sampleSize, maxRepos, profile });
    client.setRequestIntervalMs(Math.ceil(durationMinutes * 60_000 / preliminaryEstimate));
  }
  const orgInfo = {};
  for (const org of orgList) {
    log(`Checking repository footprint for '${org}'...`);
    orgInfo[org] = await probe(() => client.get(`/orgs/${encodeURIComponent(org)}`));
  }
  for (const org of orgList) {
    const data = orgInfo[org].ok ? orgInfo[org].data : null;
    repositoryCounts[org] = data && Number.isInteger(data.public_repos) && Number.isInteger(data.total_private_repos)
      ? data.public_repos + data.total_private_repos
      : null;
  }
  const unknownRepositoryCounts = Object.entries(repositoryCounts).filter(([, count]) => count === null).map(([org]) => org);
  const knownRepositoryCount = Object.values(repositoryCounts).reduce((total, count) => total + (count ?? 0), 0);
  const estimatedRequestCount = estimateRequestCount(orgList, repositoryCounts, { enterprise, sampleSize, maxRepos, profile });
  log(`Footprint: ${orgList.length} organization(s), ${unknownRepositoryCounts.length ? `${knownRepositoryCount} known repositories (${unknownRepositoryCounts.length} organization count(s) unavailable)` : `${knownRepositoryCount} repositories`}.`);
  log(`Estimated minimum API requests: ${estimatedRequestCount}. To spread requests at about one per second, rerun with --duration ${Math.max(1, Math.ceil(estimatedRequestCount / 60))} (minutes).`);
  const requestIntervalMs = durationMinutes
    ? Math.ceil(durationMinutes * 60_000 / estimatedRequestCount)
    : 0;
  client.setRequestIntervalMs(requestIntervalMs);
  if (requestIntervalMs) log(`Pacing requests for approximately ${durationMinutes} minute(s).`);

  const enterpriseEvidence = enterprise ? (log('Collecting enterprise settings...'), await collectEnterprise(client, enterprise)) : null;

  const orgEvidence = {};
  for (const org of orgList) {
    log(`Collecting organization '${org}'...`);
    orgEvidence[org] = await collectOrg(client, org, { sampleSize, sampleStrategy, sampleSeed, maxRepos, orgInfo: orgInfo[org], profile, incident, highRiskAuditActions });
  }

  return {
    meta: {
      collectorVersion: COLLECTOR_VERSION,
      generatedAt: new Date().toISOString(),
      apiUrl: client.apiUrl,
      enterprise: enterprise || null,
      organizations: orgList,
      orgDiscovery,
      footprint: {
        organizations: orgList.length,
        repositories: unknownRepositoryCounts.length ? null : knownRepositoryCount,
        knownRepositories: knownRepositoryCount,
        organizationsWithUnknownRepositoryCount: unknownRepositoryCounts,
      },
      estimatedRequestCount,
      requestIntervalMs,
      sampleSize,
      sampleStrategy,
      sampleSeed: sampleStrategy === 'stratified' ? sampleSeed : null,
      maxRepos,
      requestCount: client.requestCount,
      ...(profile === 'post-breach' ? { profile, incident: incident || { vectors: [], start: null, end: null } } : {}),
    },
    enterprise: enterpriseEvidence,
    orgs: orgEvidence,
  };
}
