import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assess, loadRubric } from '../src/engine.js';
import { remediationScriptFor } from '../src/remediation-scripts.js';

const skip = process.platform === 'win32' ? 'requires bash' : false;
const sample = JSON.parse(readFileSync(new URL('../examples/sample-evidence.json', import.meta.url), 'utf8'));
const control = (id, kind, items, status = 'fail') => ({ id, title: 'Test control', source: 'automated', status, details: { breakdown: { kind, items } } });

// A stand-in for `gh api` that logs requests and returns canned, already-filtered output.
const STUB = `#!/usr/bin/env bash
method=GET; path=""; input=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --method) method=$2; shift 2 ;;
    --hostname|-H|--jq) shift 2 ;;
    --input) input=1; shift 2 ;;
    /*) path=$1; shift ;;
    *) shift ;;
  esac
done
body=""; [[ $input -eq 1 ]] && body=$(cat)
echo "$method $path\${body:+ $body}" >> "$STUB_DIR/log"
key=$(printf '%s' "$method$path" | tr '/' '_')
[[ -f "$STUB_DIR/fail$key" ]] && { echo "gh: Server Error (HTTP 500)" >&2; exit 1; }
[[ -f "$STUB_DIR/404$key" ]] && { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
if [[ $method != GET ]]; then [[ -f "$STUB_DIR/after$key" ]] && cp "$STUB_DIR/after$key" "$STUB_DIR/get$(printf '%s' "GET$path" | tr '/' '_')"; exit 0; fi
file="$STUB_DIR/get$key"
[[ -f $file ]] || exit 1
cat "$file"
`;

function runScript(script, responses, args = [], env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'remediation-'));
  try {
    writeFileSync(join(dir, 'gh'), STUB);
    chmodSync(join(dir, 'gh'), 0o755);
    writeFileSync(join(dir, 'script.sh'), script);
    for (const [name, value] of Object.entries(responses)) writeFileSync(join(dir, name.replace(/\//g, '_')), value);
    const result = spawnSync('bash', [join(dir, 'script.sh'), ...args], {
      encoding: 'utf8',
      env: { PATH: `${dir}:${process.env.PATH}`, STUB_DIR: dir, ...env },
    });
    const log = existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8') : '';
    return { ...result, log };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('scripts are generated only for supported failing or partial controls and are valid bash', { skip }, () => {
  const a = assess({ rubric: loadRubric(), evidence: sample });
  const withScripts = a.controls.filter((c) => c.remediationScript).map((c) => c.id);
  assert.deepEqual(withScripts, ['GOV-05', 'GOV-06', 'GOV-07', 'GOV-08', 'SEC-01', 'SEC-02', 'SEC-03', 'SEC-04', 'SEC-05', 'SEC-08', 'SEC-09']);
  for (const c of a.controls.filter((c) => c.remediationScript)) {
    execFileSync('bash', ['-n'], { input: c.remediationScript.script });
    assert.match(c.remediationScript.script, /never runs this script/);
    assert.doesNotMatch(c.remediationScript.script, /```/);
  }
  assert.equal(a.controls.find((c) => c.id === 'GOV-04').remediationScript, null);
  assert.equal(remediationScriptFor(control('GOV-05', 'organization', [{ name: 'octo', status: 'pass' }])), null);
});

test('organization and repository names that could inject shell code are omitted', () => {
  const r = remediationScriptFor(control('SEC-01', 'repository', [
    { name: 'octo/app', status: 'fail' },
    { name: "octo/x'; touch /tmp/pwned; '", status: 'fail' },
    { name: 'octo/$(id)', status: 'fail' },
  ]));
  assert.match(r.script, /'octo\/app'/);
  assert.doesNotMatch(r.script, /pwned|\$\(id\)/);
  assert.match(r.script, /2 affected repositories with unexpected names were omitted/);
  assert.equal(remediationScriptFor(control('GOV-05', 'organization', [{ name: 'bad org', status: 'fail' }])), null);
});

test('GitHub Enterprise Server scripts target the server host and its token variable', () => {
  const r = remediationScriptFor(control('SEC-09', 'organization', [{ name: 'octo', status: 'fail' }]), { apiUrl: 'https://ghes.example.com/api/v3' });
  assert.equal(r.tokenVariable, 'GH_ENTERPRISE_TOKEN');
  assert.match(r.script, /HOST='ghes\.example\.com'/);
});

test('dry run reads current values without writing; --apply writes and verifies', { skip }, () => {
  const { script } = remediationScriptFor(control('GOV-05', 'organization', [{ name: 'octo', status: 'partial' }]));
  const responses = { 'getGET/orgs/octo': 'write\n', 'afterPATCH/orgs/octo': 'read\n' };

  const dry = runScript(script, responses);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(dry.log.trim(), 'GET /orgs/octo');
  assert.match(dry.stdout, /Current default_repository_permission: write/);
  assert.match(dry.stdout, /DRY RUN: PATCH \/orgs\/octo \{"default_repository_permission":"read"\}/);
  assert.match(dry.stdout, /Rollback: PATCH \/orgs\/octo \{"default_repository_permission":"write"\}/);

  const refused = runScript(script, responses, ['--apply']);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Set GH_TOKEN/);
  assert.equal(refused.log, '');

  const applied = runScript(script, responses, ['--apply'], { GH_TOKEN: 'test' });
  assert.equal(applied.status, 0, applied.stderr);
  assert.deepEqual(applied.log.trim().split('\n'), ['GET /orgs/octo', 'PATCH /orgs/octo {"default_repository_permission":"read"}', 'GET /orgs/octo']);
  assert.match(applied.stdout, /Verified default_repository_permission: read/);
});

test('ruleset templates refuse to apply while placeholders remain', { skip }, () => {
  const { script, template } = remediationScriptFor(control('GOV-08', 'organization', [{ name: 'octo', status: 'fail' }]));
  assert.equal(template, true);
  const result = runScript(script, { 'getGET/orgs/octo/rulesets': '' }, ['--apply'], { GH_TOKEN: 'test' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Replace the placeholder values/);
  assert.equal(result.log, '');
});

test('Dependabot script skips repositories whose current state cannot be read', { skip }, () => {
  const { script } = remediationScriptFor(control('SEC-03', 'repository', [{ name: 'octo/app', status: 'fail' }, { name: 'octo/web', status: 'fail' }]));
  const responses = {
    'getGET/repos/octo/app': '', 'failGET/repos/octo/app/vulnerability-alerts': '',
    'getGET/repos/octo/web': '', '404GET/repos/octo/web/vulnerability-alerts': '', '404GET/repos/octo/web/automated-security-fixes': '',
  };
  const dry = runScript(script, responses);
  assert.equal(dry.status, 1);
  assert.match(dry.stderr, /octo\/app \(read failed\)/);
  assert.doesNotMatch(dry.stdout, /DELETE \/repos\/octo\/app/);
  assert.match(dry.stdout, /Current Dependabot alerts: disabled; security updates enabled: false/);
  assert.match(dry.stdout, /DRY RUN: PUT \/repos\/octo\/web\/vulnerability-alerts/);
});

test('Actions allowlist failure restores the original permissions mode', { skip }, () => {
  const { script } = remediationScriptFor(control('SEC-08', 'organization', [{ name: 'octo', status: 'fail' }]));
  const result = runScript(script, { 'getGET/orgs/octo/actions/permissions': 'all all\n', 'failPUT/orgs/octo/actions/permissions/selected-actions': '' }, ['--apply'], { GH_TOKEN: 'test' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /octo \(selected actions\)/);
  const writes = result.log.trim().split('\n').filter((line) => line.startsWith('PUT'));
  assert.equal(writes.at(-1), 'PUT /orgs/octo/actions/permissions {"enabled_repositories":"all","allowed_actions":"all"}');
});

test('security configuration script refuses to reuse a same-named configuration with weaker settings', { skip }, () => {
  const { script } = remediationScriptFor(control('SEC-04', 'organization', [{ name: 'octo', status: 'fail' }]));
  const responses = {
    'getGET/orgs/octo/code-security/configurations': '7\tenabled/enabled/enabled/enabled/disabled\tAssessment baseline\n',
    'getGET/orgs/octo/code-security/configurations/defaults': '',
  };
  const result = runScript(script, responses, ['--apply'], { GH_TOKEN: 'test' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /exists without the required settings/);
  assert.doesNotMatch(result.log, /^(PUT|POST)/m);

  responses['getGET/orgs/octo/code-security/configurations'] = '7\tenabled/enabled/enabled/enabled/enabled\tAssessment baseline\n';
  const dry = runScript(script, responses);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Reusing existing configuration 7/);
  assert.match(dry.stdout, /DRY RUN: PUT \/orgs\/octo\/code-security\/configurations\/7\/defaults/);
});

test('scripts are not generated for API URLs with a custom port', () => {
  const c = control('SEC-09', 'organization', [{ name: 'octo', status: 'fail' }]);
  assert.equal(remediationScriptFor(c, { apiUrl: 'https://ghes.example.com:8443/api/v3' }), null);
});

test('security configuration attachment reports failed repository attachments', { skip }, () => {
  const { script } = remediationScriptFor(control('SEC-05', 'organization', [{ name: 'octo', status: 'fail' }]));
  const responses = {
    'getGET/orgs/octo/code-security/configurations': '7\tenabled/enabled/enabled/enabled/enabled\tAssessment baseline\n',
    'getGET/orgs/octo/code-security/configurations/defaults': 'all\t7\n',
    'getGET/orgs/octo/code-security/configurations/7/repositories': 'attached\tocto/app\nfailed\tocto/web\n',
  };
  const result = runScript(script.replace('ATTACH_SCOPE=""', 'ATTACH_SCOPE=all'), responses, ['--apply'], { GH_TOKEN: 'test' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /rollback above covers defaults only/);
  assert.match(result.stderr, /octo \(repository attachment failed\)/);
});
