import { test } from 'node:test';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { collect, EnterpriseUnavailableError, selectRepositorySample, HIGH_RISK_AUDIT_ACTIONS, isHighRiskAction } from '../src/collector.js';
import { GitHubClient, graphqlUrlFor } from '../src/github-client.js';
import { createServer } from '../src/server.js';
import { assess, loadRubric, PROFILES } from '../src/engine.js';
import { copyFileSync, cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function mockFetch(routes, calls = []) {
  return async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ method: init.method || 'GET', path: u.pathname + u.search, startedAt: Date.now() });
    let route;
    if (u.pathname === '/graphql') {
      const { query } = JSON.parse(init.body);
      route = routes.graphql(query);
    } else route = routes[u.pathname + u.search] ?? routes[u.pathname];
    if (!route) route = { status: 404, body: { message: 'Not Found' } };
    const status = route.status || 200;
    return {
      ok: status < 400,
      status,
      headers: { get: (h) => (h.toLowerCase() === 'link' ? route.link || null : null) },
      json: async () => route.body,
    };
  };
}

test('stratified repository sampling is reproducible and includes visibility categories', () => {
  const repos = [
    ...Array.from({ length: 10 }, (_, i) => ({ name: `private-${i}`, visibility: 'private' })),
    ...Array.from({ length: 4 }, (_, i) => ({ name: `public-${i}`, visibility: 'public' })),
    { name: 'archived', visibility: 'public', archived: true },
    { name: 'fork', visibility: 'private', fork: true },
  ];
  const options = { org: 'acme', sampleSize: 4, strategy: 'stratified', seed: 'one' };
  const sample = selectRepositorySample(repos, options);
  assert.deepEqual(selectRepositorySample([...repos].reverse(), options), sample);
  assert.deepEqual(sample.map((repo) => repo.visibility), ['private', 'public', 'private', 'public']);
  assert.notDeepEqual(selectRepositorySample(repos, { ...options, seed: 'two' }), sample);
  assert.deepEqual(selectRepositorySample(repos, { ...options, strategy: 'recent' }), repos.slice(0, 4));
  assert.deepEqual(selectRepositorySample(repos, { ...options, sampleSize: 0 }), []);
});

test('collection records the sample strategy and seed', async () => {
  const evidence = await collect({
    token: 't', apiUrl: 'https://api.test', orgs: ['acme'],
    sampleSize: 0, sampleStrategy: 'stratified', sampleSeed: 'seed',
    fetchImpl: mockFetch({ '/orgs/acme': { body: { public_repos: 0, total_private_repos: 0 } }, '/orgs/acme/repos': { body: [] } }),
  });
  assert.equal(evidence.meta.sampleStrategy, 'stratified');
  assert.equal(evidence.meta.sampleSeed, 'seed');
  await assert.rejects(collect({ sampleStrategy: 'invalid' }), /Unknown sample strategy/);
});

test('collector discovers orgs, paginates, and isolates denied endpoints', async () => {
  const calls = [];
  const logs = [];
  const routes = {
    graphql: (q) => {
      if (q.includes('organizations')) return { body: { data: { enterprise: { organizations: { nodes: [{ login: 'acme' }], pageInfo: { hasNextPage: false, endCursor: null } } } } } };
      if (q.includes('samlIdentityProvider')) return { body: { data: { enterprise: { ownerInfo: { samlIdentityProvider: { id: 'x' } } } } } };
      return { body: { errors: [{ message: 'Field not available' }] } };
    },
    '/orgs/acme': { body: { public_repos: 2, total_private_repos: 1, two_factor_requirement_enabled: true, default_repository_permission: 'read', members_can_create_public_repositories: false } },
    '/orgs/acme/repos': { body: [{ name: 'r1', archived: false, fork: false, pushed_at: new Date().toISOString(), description: 'd', visibility: 'private' }], link: '<https://api.test/orgs/acme/repos?page=2>; rel="next"' },
    '/orgs/acme/repos?page=2': { body: [{ name: 'r2', archived: true, fork: false, pushed_at: null, visibility: 'private' }] },
    '/orgs/acme/members': { status: 403, body: { message: 'Resource not accessible' } },
    '/repos/acme/r1/codeowners/errors': { body: { errors: [] } },
    '/repos/acme/r1/actions/workflows': { body: { total_count: 2 } },
  };
  const ev = await collect({ token: 't', apiUrl: 'https://api.test', enterprise: 'acme-ent', durationMinutes: 0.001, fetchImpl: mockFetch(routes, calls), log: (msg) => logs.push(msg) });

  assert.deepEqual(ev.meta.organizations, ['acme']);
  assert.deepEqual(ev.meta.footprint, {
    organizations: 1,
    repositories: 3,
    knownRepositories: 3,
    organizationsWithUnknownRepositoryCount: [],
  });
  assert.ok(ev.meta.estimatedRequestCount > ev.meta.requestCount);
  assert.ok(ev.meta.requestIntervalMs > 0);
  assert.ok(logs.some((msg) => /Pacing requests for approximately/.test(msg)));
  assert.ok(logs.some((msg) => /Footprint: 1 organization\(s\), 3 repositories/.test(msg)));
  assert.equal(calls.filter((call) => call.path === '/orgs/acme').length, 1, 'preflight metadata is reused during collection');
  assert.equal(ev.enterprise.saml.ok, true);
  assert.equal(ev.enterprise.saml.data, true);
  assert.equal(ev.enterprise.twoFactor.ok, false);
  const org = ev.orgs.acme;
  assert.equal(org.settings.ok, true);
  assert.equal(org.repos.data.items.length, 2);
  assert.equal(org.owners.ok, false);
  assert.equal(org.owners.status, 403);
  assert.deepEqual(org.repoSample.data, [{ name: 'r1', codeowners: { ok: true, data: true }, workflows: { ok: true, data: 2 } }]);
  assert.equal(org.communityFiles.data.securityPolicy, false);
  assert.ok(calls.every((c) => c.method === 'GET' || c.path === '/graphql'), 'only read operations are issued');
});

test('GitHub client spaces concurrent request starts when configured', async () => {
  const started = [];
  const client = new GitHubClient({
    token: 't',
    apiUrl: 'https://api.test',
    requestIntervalMs: 20,
    fetchImpl: async () => {
      started.push(Date.now());
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
    },
  });

  await Promise.all([client.get('/first'), client.get('/second')]);
  client.setRequestIntervalMs(30);
  await client.get('/third');

  assert.equal(started.length, 3);
  assert.ok(started[1] - started[0] >= 15);
  assert.ok(started[2] - started[1] >= 25);
});

test('GitHub client rejects non-query GraphQL documents before sending requests', async () => {
  const calls = [];
  const client = new GitHubClient({ token: 't', fetchImpl: async (...args) => { calls.push(args); } });
  for (const query of [
    'mutation { deleteRepository(input: { repositoryId: "example" }) { clientMutationId } }',
    '# query { viewer { login } }\nmutation Change { changeUserStatus(input: {}) { clientMutationId } }',
    'query Read { viewer { login } } mutation Write { changeUserStatus(input: {}) { clientMutationId } }',
    'subscription { viewer { login } }',
    'fragment UserFields on User { login }',
    'type Example { name: String }',
    'query {',
  ]) {
    await assert.rejects(client.graphql(query), /only GraphQL query operations|Syntax Error/);
  }
  assert.equal(calls.length, 0);
  assert.equal(client.requestCount, 0);
});

test('GitHub client permits query syntax, fragments, and mutation text in query data', async () => {
  const calls = [];
  const client = new GitHubClient({
    token: 't',
    fetchImpl: async (url, init) => {
      calls.push({ url, ...init });
      return { ok: true, json: async () => ({ data: { viewer: { login: 'example' } } }) };
    },
  });
  for (const query of [
    '{ viewer { login } }',
    '# mutation is not an operation here\nquery Read { viewer { ...Fields } } fragment Fields on User { login }',
    'query Search($term: String!) { search(query: $term, type: REPOSITORY, first: 1) { repositoryCount } }',
    '{ search(query: "mutation { deleteRepository }", type: REPOSITORY, first: 1) { repositoryCount } }',
  ]) {
    const variables = { term: 'mutation' };
    assert.deepEqual(await client.graphql(query, variables), { viewer: { login: 'example' } });
    const request = calls.at(-1);
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.deepEqual(JSON.parse(request.body), { query, variables });
  }
  assert.equal(calls.length, 4);
});

test('GitHub REST reads explicitly use GET and never follow redirects', async () => {
  const calls = [];
  const client = new GitHubClient({
    token: 't',
    fetchImpl: async (url, init) => {
      calls.push({ url, ...init });
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ login: 'example' }) };
    },
  });
  assert.deepEqual(await client.get('/user'), { login: 'example' });
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].redirect, 'error');
  assert.equal(calls[0].body, undefined);
});

test('GitHub client recalculates request spacing after an event-loop stall', async () => {
  const started = [];
  const client = new GitHubClient({
    token: 't',
    apiUrl: 'https://api.test',
    requestIntervalMs: 20,
    fetchImpl: async () => {
      started.push(Date.now());
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) };
    },
  });

  const requests = ['/first', '/second', '/third'].map((path) => client.get(path));
  await new Promise((resolve) => setImmediate(resolve));
  const stallUntil = Date.now() + 75;
  while (Date.now() < stallUntil) {}
  await Promise.all(requests);

  assert.equal(started.length, 3);
  assert.ok(started[1] - started[0] >= 15);
  assert.ok(started[2] - started[1] >= 15);
});

test('sample request estimate respects the repository cap', async () => {
  const ev = await collect({
    token: 't',
    apiUrl: 'https://api.test',
    orgs: ['acme'],
    sampleSize: 1000,
    maxRepos: 1,
    fetchImpl: mockFetch({
      '/orgs/acme': { body: { public_repos: 1000, total_private_repos: 0 } },
      '/orgs/acme/repos': { body: [{ name: 'r1', archived: false, fork: false }] },
    }),
  });

  assert.equal(ev.meta.estimatedRequestCount, 20);
});

test('collector stops when the enterprise is unavailable unless token-org fallback is allowed', async () => {
  const calls = [];
  const routes = {
    graphql: () => ({ body: { data: { enterprise: null } } }),
    '/user/orgs': { body: [{ login: 'mine' }], link: '<https://api.test/user/orgs?page=2>; rel="next"' },
    '/user/orgs?page=2': { body: [{ login: 'mine-2' }] },
  };
  await assert.rejects(
    collect({ token: 't', apiUrl: 'https://api.test', enterprise: 'nope', fetchImpl: mockFetch(routes) }),
    (err) => err instanceof EnterpriseUnavailableError && err.enterprise === 'nope' && /not found or not accessible/.test(err.message),
  );
  const ev = await collect({
    token: 't',
    apiUrl: 'https://api.test',
    enterprise: 'nope',
    tokenOrgFallback: true,
    sampleSize: 0,
    durationMinutes: 0.001,
    fetchImpl: mockFetch(routes, calls),
  });
  assert.deepEqual(ev.meta.organizations, ['mine', 'mine-2']);
  assert.equal(ev.meta.orgDiscovery.ok, false);
  assert.ok(calls[1].startedAt - calls[0].startedAt >= 900, 'enterprise discovery is paced before fallback');
  assert.ok(calls[2].startedAt - calls[1].startedAt >= 900, 'fallback pagination is paced');
});

test('enterprise discovery pagination is paced before the footprint is known', async () => {
  const calls = [];
  let discoveryPage = 0;
  const ev = await collect({
    token: 't',
    apiUrl: 'https://api.test',
    enterprise: 'acme-ent',
    sampleSize: 0,
    durationMinutes: 0.001,
    fetchImpl: mockFetch({
      graphql: (query) => {
        if (!query.includes('organizations')) return { body: { errors: [{ message: 'Unavailable' }] } };
        discoveryPage++;
        return { body: { data: { enterprise: { organizations: {
          nodes: [{ login: discoveryPage === 1 ? 'acme' : 'acme-2' }],
          pageInfo: { hasNextPage: discoveryPage === 1, endCursor: 'next' },
        } } } } };
      },
      '/orgs/acme': { body: { public_repos: 0, total_private_repos: 0 } },
    }, calls),
  });

  assert.deepEqual(ev.meta.organizations, ['acme', 'acme-2']);
  assert.ok(calls[1].startedAt - calls[0].startedAt >= 900);
});

test('graphql URL is derived for GHES and github.com', () => {
  assert.equal(graphqlUrlFor('https://ghe.example.com/api/v3'), 'https://ghe.example.com/api/graphql');
  assert.equal(graphqlUrlFor('https://api.github.com'), 'https://api.github.com/graphql');
});

test('dashboard and HTML reports explain missing Primer before starting', () => {
  const dir = mkdtempSync(join(tmpdir(), 'waf-no-primer-'));
  try {
    for (const name of ['src', 'bin', 'rubric', 'examples']) {
      cpSync(new URL(`../${name}`, import.meta.url), join(dir, name), { recursive: true });
    }
    copyFileSync(new URL('../package.json', import.meta.url), join(dir, 'package.json'));
    const options = {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, PATH: '', GH_TOKEN: '', GITHUB_TOKEN: '' },
      timeout: 5000,
    };
    for (const args of [
      ['serve', '--demo'],
      ['run', '--enterprise', 'example'],
      ['assess', '--evidence', 'examples/sample-evidence.json', '--format', 'html'],
    ]) {
      const result = spawnSync(process.execPath, ['bin/gh-waf-assess.js', ...args], options);
      assert.ifError(result.error);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Primer CSS is missing.*npm ci/);
    }
    const markdown = spawnSync(process.execPath, ['bin/gh-waf-assess.js', 'assess', '--evidence', 'examples/sample-evidence.json', '--format', 'md'], options);
    assert.ifError(markdown.error);
    assert.equal(markdown.status, 0, markdown.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dashboard server persists answers and rejects foreign hosts and non-JSON posts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'waf-'));
  const answersPath = join(dir, 'answers.json');
  const rubric = loadRubric();
  const server = createServer({ rubric, evidence: { orgs: {} }, answersPath, port: 0 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  // Recreate with the real port so the Host allow list matches.
  server.close();
  const real = createServer({ rubric, evidence: { orgs: {} }, answersPath, port });
  await new Promise((r) => real.listen(port, '127.0.0.1', r));
  const base = `http://127.0.0.1:${port}`;
  try {
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    const stylesheet = await fetch(`${base}/primer.css`);
    assert.equal(stylesheet.status, 200);
    assert.match(stylesheet.headers.get('content-type'), /text\/css/);
    assert.match(await stylesheet.text(), /\.UnderlineNav/);
    const guide = await fetch(`${base}/implementation-guide`);
    assert.equal(guide.status, 200);
    assert.match(guide.headers.get('content-type'), /text\/html/);
    const guideHtml = await guide.text();
    assert.match(guideHtml, /Assessment dashboard/);
    assert.match(guideHtml, /dashboard actions are read-only with respect to GitHub settings/);
    assert.match(guideHtml, /href="\/official-updates"/);
    const updates = await fetch(`${base}/official-updates`);
    assert.equal(updates.status, 200);
    assert.match(updates.headers.get('content-type'), /text\/html/);
    assert.match(await updates.text(), /Official GitHub updates/);

    const post = await fetch(`${base}/api/answers`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'GOV-11', answer: 'yes', notes: 'quarterly' }) });
    assert.equal(post.status, 200);
    const assessment = await post.json();
    assert.equal(assessment.controls.find((c) => c.id === 'GOV-11').status, 'pass');
    assert.deepEqual(JSON.parse(readFileSync(answersPath, 'utf8'))['GOV-11'], { answer: 'yes', notes: 'quarterly' });

    const bad = await fetch(`${base}/api/answers`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'GOV-11', answer: 'maybe' }) });
    assert.equal(bad.status, 400);
    const form = await fetch(`${base}/api/answers`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
    assert.equal(form.status, 415);
    const rebindStatus = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/api/assessment', headers: { Host: 'evil.example' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject);
    });

    assert.equal(rebindStatus, 403);
  } finally {
    real.close();
  }
});

test('dashboard binds incident confirmations to the current finding context', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'waf-confirmation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const answersPath = join(dir, 'answers.json');
  writeFileSync(answersPath, JSON.stringify({ 'PB-04': 'yes' }));
  const rubric = loadRubric(PROFILES['post-breach']);
  const fixture = new URL('../examples/sample-evidence-post-breach.json', import.meta.url);
  const evidence = JSON.parse(readFileSync(fixture, 'utf8'));
  const start = async (currentEvidence) => {
    const portProbe = http.createServer();
    await new Promise((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
    const { port } = portProbe.address();
    await new Promise((resolve) => portProbe.close(resolve));
    const server = createServer({ rubric, evidence: currentEvidence, answersPath, port });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return { server, request: (path, init) => fetch(`http://127.0.0.1:${port}${path}`, init) };
  };
  const first = await start(evidence);
  const initial = await (await first.request('/api/assessment')).json();
  const control = initial.controls.find((item) => item.id === 'PB-04');
  assert.equal(control.source, 'automated');
  assert.match(await (await first.request('/')).text(), /data-confirmation-context=/);

  const response = await first.request('/api/answers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'PB-04', answer: 'yes', notes: 'Reviewed', confirmationContext: control.confirmationContext }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).controls.find((item) => item.id === 'PB-04').source, 'assessor-confirmed');
  assert.equal(JSON.parse(readFileSync(answersPath, 'utf8'))['PB-04'].confirmationContext, control.confirmationContext);

  const changedEvidence = structuredClone(evidence);
  changedEvidence.orgs['octo-platform'].appInstallations.data.push({
    app: 'new-malicious-app', createdAt: '2026-10-10T00:00:00Z', updatedAt: '2026-10-10T00:00:00Z',
  });
  const restarted = await start(changedEvidence);
  const changed = await (await restarted.request('/api/assessment')).json();
  const changedControl = changed.controls.find((item) => item.id === 'PB-04');
  assert.equal(changedControl.status, 'partial');
  assert.equal(changedControl.source, 'automated');
  assert.match(changedControl.finding, /new-malicious-app/);
});

test('sample evidence cannot trigger GitHub setting writes', async (t) => {
  const rubric = loadRubric();
  const evidence = { meta: { sample: true, organizations: ['acme'] }, orgs: {} };
  const portProbe = http.createServer();
  await new Promise((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
  const { port } = portProbe.address();
  await new Promise((resolve) => portProbe.close(resolve));
  const server = createServer({ rubric, evidence, port });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${port}/api/implement`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ controlId: 'GOV-05', organization: 'acme', token: 'test-token', confirmed: true }),
  });
  assert.equal(response.status, 404);
});

test('dashboard imports answers atomically, preserves other answers, and reloads them on startup', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'waf-import-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const answersPath = join(dir, 'answers.json');
  writeFileSync(answersPath, JSON.stringify({ 'GOV-11': 'no', 'ARC-03': 'partial' }));
  const rubric = loadRubric();
  const start = async () => {
    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    const server = createServer({ rubric, evidence: { orgs: {} }, answersPath, port });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return (path, body, type = 'application/json') => fetch(`http://127.0.0.1:${port}${path}`, {
      headers: { 'Content-Type': type },
      ...(body === undefined ? {} : { method: 'POST', body }),
    });
  };
  const request = await start();
  const initial = await (await request('/api/assessment')).json();
  assert.equal(initial.controls.find((c) => c.id === 'GOV-11').status, 'fail');

  const response = await request('/api/answers/import', JSON.stringify({
    'GOV-11': { answer: 'yes', notes: 'Quarterly review' },
    'GOV-12': 'na',
    'GOV-03': 'partial',
  }));
  assert.equal(response.status, 200);
  const assessment = await response.json();
  assert.equal(assessment.controls.find((c) => c.id === 'GOV-11').status, 'pass');
  assert.equal(assessment.controls.find((c) => c.id === 'GOV-11').notes, 'Quarterly review');
  assert.equal(assessment.controls.find((c) => c.id === 'GOV-12').status, 'not_applicable');
  assert.equal(assessment.controls.find((c) => c.id === 'GOV-03').source, 'manual-override');
  assert.equal(assessment.controls.find((c) => c.id === 'ARC-03').status, 'partial');
  const saved = readFileSync(answersPath, 'utf8');
  assert.deepEqual(JSON.parse(saved)['GOV-11'], { answer: 'yes', notes: 'Quarterly review' });

  for (const body of [
    '{',
    'null',
    '[]',
    '{}',
    JSON.stringify({ 'GOV-11': 'no', 'INVALID': 'yes' }),
    JSON.stringify({ 'GOV-11': 'maybe' }),
    JSON.stringify({ 'GOV-11': null }),
    JSON.stringify({ 'GOV-11': { answer: { toString: 'yes' } } }),
    JSON.stringify({ 'GOV-11': { answer: 'yes', notes: {} } }),
    JSON.stringify({ 'GOV-11': { answer: 'yes', notes: false } }),
    JSON.stringify({ 'GOV-11': { answer: 'yes', notes: 'x'.repeat(4001) } }),
    JSON.stringify({ controls: [] }),
  ]) {
    assert.equal((await request('/api/answers/import', body)).status, 400, body);
    assert.equal(readFileSync(answersPath, 'utf8'), saved);
  }
  assert.equal((await request('/api/answers/import', '{}', 'text/plain')).status, 415);
  const unchanged = await (await request('/api/assessment')).json();
  assert.equal(unchanged.controls.find((c) => c.id === 'GOV-11').status, 'pass');
  const restarted = await start();
  const reloaded = await (await restarted('/api/assessment')).json();
  assert.equal(reloaded.controls.find((c) => c.id === 'GOV-11').notes, 'Quarterly review');
  assert.equal(reloaded.controls.find((c) => c.id === 'ARC-03').status, 'partial');

  mkdirSync(`${answersPath}.tmp`);
  assert.equal((await request('/api/answers/import', '{"GOV-11":"no"}')).status, 500);
  assert.equal(readFileSync(answersPath, 'utf8'), saved);
  const afterSaveError = await (await request('/api/assessment')).json();
  assert.equal(afterSaveError.controls.find((c) => c.id === 'GOV-11').status, 'pass');
});

test('post-breach profile collects incident evidence without secret values, key material, or webhook URLs', async () => {
  const calls = [];
  const auditEvents = [{ action: 'hook.create' }, { action: 'repo.create' }, { action: 'org.update_member' }, { action: 'hook.create' }];
  const expectedHighRisk = {};
  for (const event of auditEvents) {
    if (isHighRiskAction(event.action)) expectedHighRisk[event.action] = (expectedHighRisk[event.action] || 0) + 1;
  }
  const routes = {
    '/orgs/acme': { body: { public_repos: 0, total_private_repos: 1 } },
    '/orgs/acme/repos': { body: [{ name: 'r1', archived: false, fork: false, visibility: 'private' }] },
    '/orgs/acme/actions/secrets': { body: { total_count: 1, secrets: [{ name: 'NPM_TOKEN', updated_at: '2026-10-21T00:00:00Z', value: 'never-returned' }] } },
    '/orgs/acme/credential-authorizations': { body: [{ login: 'mona', credential_type: 'personal access token', credential_authorized_at: '2026-10-09T00:00:00Z', token_last_eight: 'abcd1234' }] },
    '/orgs/acme/hooks': { body: [{ id: 1, active: true, config: { url: 'http://evil.example/hook?token=s3cret', insecure_ssl: '1' }, events: ['*'], created_at: '2026-10-10T00:00:00Z', updated_at: '2026-10-10T00:00:00Z' }] },
    '/orgs/acme/installations': { body: { total_count: 1, installations: [{ app_slug: 'helper', created_at: '2026-10-11T00:00:00Z', updated_at: '2026-10-11T00:00:00Z', repository_selection: 'all' }] } },
    '/orgs/acme/audit-log': { body: auditEvents },
    '/repos/acme/r1/keys': { body: [{ id: 9, key: 'ssh-ed25519 AAAA', read_only: false, created_at: '2026-10-12T00:00:00Z' }] },
  };
  const incident = { vectors: ['leaked-credential'], start: '2026-10-06', end: '2026-10-20' };
  const ev = await collect({ token: 't', apiUrl: 'https://api.test', orgs: ['acme'], sampleSize: 1, profile: 'post-breach', incident, fetchImpl: mockFetch(routes, calls) });
  const org = ev.orgs.acme;
  assert.equal(ev.meta.profile, 'post-breach');
  assert.deepEqual(ev.meta.incident, incident);
  assert.deepEqual(org.orgSecrets.data.items, [{ name: 'NPM_TOKEN', updated_at: '2026-10-21T00:00:00Z' }]);
  assert.deepEqual(org.credentialAuthorizations.data, { items: [{ login: 'mona', type: 'personal access token', authorizedAt: '2026-10-09T00:00:00Z', accessedAt: null }], truncated: false });
  assert.equal(org.webhooks.data.items[0].host, 'evil.example');
  assert.equal(org.webhooks.data.items[0].https, false);
  assert.equal(org.webhooks.data.items[0].insecureSsl, true);
  assert.deepEqual(org.appInstallations.data.items[0].app, 'helper');
  assert.deepEqual(org.auditLogEvents.data.highRisk, expectedHighRisk);
  assert.deepEqual(org.auditLogEvents.data.highRiskActions, [...HIGH_RISK_AUDIT_ACTIONS].sort());
  assert.deepEqual(org.repoSample.data[0].deployKeys.data, {
    items: [{ readOnly: false, createdAt: '2026-10-12T00:00:00Z', lastUsed: null }],
    truncated: false,
  });
  const serialized = JSON.stringify(ev);
  for (const sensitive of ['never-returned', 's3cret', 'abcd1234', 'ssh-ed25519']) assert.ok(!serialized.includes(sensitive), `${sensitive} must not be stored`);
  assert.ok(calls.some((c) => c.path === `/orgs/acme/audit-log?phrase=${encodeURIComponent('created:2026-10-06..2026-10-20')}&per_page=100`));
  assert.ok(calls.every((c) => c.method === 'GET'));

  const defaultCalls = [];
  const plain = await collect({ token: 't', apiUrl: 'https://api.test', orgs: ['acme'], sampleSize: 1, fetchImpl: mockFetch(routes, defaultCalls) });
  assert.equal(plain.meta.profile, undefined);
  assert.equal(plain.orgs.acme.webhooks, undefined);
  assert.ok(!defaultCalls.some((c) => /hooks|audit-log|keys|installations|credential|secrets/.test(c.path)));
  await assert.rejects(collect({ profile: 'nope' }), /Unknown profile/);
});

test('post-breach webhook, installation, and deploy-key collectors preserve pagination truncation', async () => {
  const many = (mapper) => Array.from({ length: 500 }, (_, index) => mapper(index));
  const next = '<https://api.test/next?page=2>; rel="next"';
  const hooks = many((id) => ({ id, config: { url: `https://hooks.example/${id}` } }));
  const installations = many((id) => ({ app_slug: `app-${id}` }));
  const keys = many((id) => ({ id, read_only: true }));
  const routes = {
    '/orgs/acme': { body: { public_repos: 0, total_private_repos: 1 } },
    '/orgs/acme/repos': { body: [{ name: 'r1', archived: false, fork: false, visibility: 'private' }] },
    '/orgs/acme/hooks': { body: hooks, link: next },
    '/orgs/acme/installations': { body: { installations }, link: next },
    '/repos/acme/r1/keys': { body: keys, link: next },
  };
  const evidence = await collect({
    token: 't',
    apiUrl: 'https://api.test',
    orgs: ['acme'],
    profile: 'post-breach',
    incident: { vectors: [], start: '2026-10-06', end: null },
    sampleSize: 1,
    fetchImpl: mockFetch(routes),
  });
  const org = evidence.orgs.acme;
  assert.equal(org.webhooks.data.items.length, 500);
  assert.equal(org.webhooks.data.truncated, true);
  assert.equal(org.appInstallations.data.items.length, 500);
  assert.equal(org.appInstallations.data.truncated, true);
  assert.equal(org.repoSample.data[0].deployKeys.data.items.length, 500);
  assert.equal(org.repoSample.data[0].deployKeys.data.truncated, true);
});

test('audit confirmation changes when equally counted events are replaced', async () => {
  const auditAction = 'test.synthetic_action';
  const events = Array.from({ length: 1000 }, (_, id) => ({ action: auditAction, id, privateDetail: 'never-store-this', extra: { first: 1, second: 2 } }));
  const rubric = { ...loadRubric(PROFILES['post-breach']), highRiskAuditActions: [auditAction] };
  const collectEvents = async (items) => {
    const routes = {
      '/orgs/acme': { body: { public_repos: 0, total_private_repos: 0 } },
      '/orgs/acme/repos': { body: [] },
      '/orgs/acme/audit-log': { body: items, link: '<https://api.test/next?page=2>; rel="next"' },
    };
    return collect({
      token: 't', apiUrl: 'https://api.test', orgs: ['acme'], profile: 'post-breach',
      incident: { vectors: [], start: '2026-10-06', end: null }, highRiskAuditActions: rubric.highRiskAuditActions, fetchImpl: mockFetch(routes),
    });
  };
  const first = await collectEvents(events);
  const reordered = await collectEvents([...events].reverse().map(({ action, id, privateDetail }) => ({
    extra: { second: 2, first: 1 }, privateDetail, id, action,
  })));
  const changed = await collectEvents([{ ...events[0], id: 1000 }, ...events.slice(1)]);
  const originalAudit = first.orgs.acme.auditLogEvents.data;
  assert.equal(originalAudit.truncated, true);
  assert.equal(originalAudit.eventsDigest, reordered.orgs.acme.auditLogEvents.data.eventsDigest);
  assert.notEqual(originalAudit.eventsDigest, changed.orgs.acme.auditLogEvents.data.eventsDigest);
  assert.deepEqual(originalAudit.highRisk, changed.orgs.acme.auditLogEvents.data.highRisk);
  assert.ok(!JSON.stringify(first).includes('never-store-this'));

  const control = (evidence, answers = {}) => assess({ rubric, evidence, answers }).controls.find((c) => c.id === 'PB-06');
  const confirmationContext = control(first).confirmationContext;
  const answers = { 'PB-06': { answer: 'yes', confirmationContext } };
  assert.equal(control(first, answers).status, 'pass');
  assert.notEqual(control(changed, answers).status, 'pass');
  assert.notEqual(control(changed).confirmationContext, confirmationContext);
});

test('Cloud audit retention coverage prevents passes for unavailable incident windows', async (t) => {
  const now = Date.parse('2026-12-15T00:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const boundary = new Date(now - 180 * 86400000).toISOString();
  const start = boundary.slice(0, 10);
  const before = new Date(Date.parse(boundary) - 86400000).toISOString().slice(0, 10);
  const rubric = loadRubric(PROFILES['post-breach']);
  const collectWindow = (apiUrl, incident, events = []) => collect({
    token: 't', apiUrl, orgs: ['acme'], profile: 'post-breach', incident,
    fetchImpl: mockFetch({
      [`${new URL(apiUrl).pathname.replace(/\/$/, '')}/orgs/acme`]: { body: { public_repos: 0, total_private_repos: 0 } },
      [`${new URL(apiUrl).pathname.replace(/\/$/, '')}/orgs/acme/repos`]: { body: [] },
      [`${new URL(apiUrl).pathname.replace(/\/$/, '')}/orgs/acme/audit-log`]: { body: events },
    }),
  });
  for (const apiUrl of ['https://api.github.com', 'https://api.example.ghe.com']) {
    for (const end of [before, start, null]) {
      const evidence = await collectWindow(apiUrl, { vectors: [], start: before, end });
      assert.deepEqual(evidence.orgs.acme.auditLogEvents.data.temporalCoverage, {
        retentionDays: 180, availableFrom: boundary, complete: false,
      });
      assert.equal(evidence.orgs.acme.auditLogEvents.data.truncated, false);
      const control = assess({ rubric, evidence }).controls.find((c) => c.id === 'PB-06');
      assert.equal(control.status, 'unknown');
      assert.equal(control.evidenceCoverage.assessed, 0);
      assert.match(control.finding, /retained audit log streaming data/);
    }
    const covered = await collectWindow(apiUrl, { vectors: [], start, end: null });
    assert.equal(covered.orgs.acme.auditLogEvents.data.temporalCoverage.complete, true);
    assert.equal(assess({ rubric, evidence: covered }).controls.find((c) => c.id === 'PB-06').status, 'pass');
  }
  const server = await collectWindow('https://github.example/api/v3', { vectors: [], start: before, end: null });
  assert.deepEqual(server.orgs.acme.auditLogEvents.data.temporalCoverage, {
    retentionDays: null, availableFrom: null, complete: null,
  });
  assert.equal(assess({ rubric, evidence: server }).controls.find((c) => c.id === 'PB-06').status, 'unknown');
});

test('run starts the dashboard after collecting incident-window evidence', async (t) => {
  const api = http.createServer((req, res) => {
    if (req.url.startsWith('/orgs/acme/audit-log')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ action: 'hook.create' }, { action: 'org.update_member' }]));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not Found' }));
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => api.close(resolve)));
  const apiPort = api.address().port;

  const portProbe = http.createServer();
  await new Promise((resolve) => portProbe.listen(0, '127.0.0.1', resolve));
  const dashboardPort = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(resolve));

  const dir = mkdtempSync(join(tmpdir(), 'waf-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rubric = { ...loadRubric(PROFILES['post-breach']), highRiskAuditActions: ['org.update_member'] };
  const rubricPath = join(dir, 'custom-rubric.json');
  writeFileSync(rubricPath, JSON.stringify(rubric));
  const child = spawn(process.execPath, [
    'bin/gh-waf-assess.js', 'run',
    '--skip-update-check',
    '--profile', 'post-breach',
    '--rubric', rubricPath,
    '--orgs', 'acme',
    '--incident-start', '2026-10-06',
    '--incident-end', '2026-10-20',
    '--api-url', `http://127.0.0.1:${apiPort}`,
    '--port', String(dashboardPort),
    '--out', join(dir, 'evidence.json'),
    '--answers', join(dir, 'answers.json'),
  ], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, GH_TOKEN: 'test-token', GITHUB_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    const timeout = setTimeout(() => child.kill('SIGKILL'), 2_000);
    await exited;
    clearTimeout(timeout);
  });

  let output = '';
  child.stdout.setEncoding('utf8').on('data', (text) => { output += text; });
  child.stderr.setEncoding('utf8').on('data', (text) => { output += text; });
  const dashboardStarted = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Dashboard did not start. Output:\n${output}`)), 10_000);
    const check = () => {
      if (output.includes(`Dashboard: http://127.0.0.1:${dashboardPort}`)) {
        clearTimeout(timeout);
        resolve(true);
      } else if (child.exitCode !== null) {
        clearTimeout(timeout);
        reject(new Error(`run exited before starting dashboard (${child.exitCode}). Output:\n${output}`));
      }
    };
    child.stdout.on('data', check);
    child.stderr.on('data', check);
    child.on('exit', check);
  });
  assert.equal(dashboardStarted, true);
  const evidence = JSON.parse(readFileSync(join(dir, 'evidence.json'), 'utf8'));
  assert.deepEqual(evidence.meta.incident, {
    vectors: [],
    start: '2026-10-06',
    end: '2026-10-20',
  });
  assert.deepEqual(evidence.orgs.acme.auditLogEvents.data.highRisk, { 'org.update_member': 1 });
  assert.deepEqual(evidence.orgs.acme.auditLogEvents.data.highRiskActions, ['org.update_member']);
  const auditControl = assess({ rubric, evidence }).controls.find((control) => control.id === 'PB-06');
  assert.match(auditControl.finding, /org.update_member ×1/);
});
