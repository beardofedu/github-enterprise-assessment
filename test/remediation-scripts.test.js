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
