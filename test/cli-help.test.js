import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const cli = fileURLToPath(new URL('../bin/gh-waf-assess.js', import.meta.url));
const blockNetwork = `data:text/javascript,${encodeURIComponent(`
  globalThis.fetch = () => {
    console.error('Unexpected network request from help');
    process.exit(91);
  };
`)}`;
const run = (...args) => spawnSync(process.execPath, ['--import', blockNetwork, cli, ...args], { encoding: 'utf8', timeout: 5000 });

test('general help lists all commands without running an assessment', () => {
  const { status, stderr, stdout } = run();
  assert.equal(status, 0, stderr);
  assert.equal(stderr, '');
  assert.match(stdout, /gh-waf-assess help \[command\]/);
  for (const command of ['run', 'collect', 'assess', 'compare', 'serve', 'rubric']) {
    assert.match(stdout, new RegExp(`^  ${command} +\\S`, 'm'));
  }
  for (const flag of ['help', '--help', '-h']) assert.equal(run(flag).stdout, stdout);
});

test('command help shows relevant options and examples without requiring input files or credentials', () => {
  for (const [command, flag] of Object.entries({
    run: '--port',
    collect: '--enterprise',
    assess: '--fail-under',
    compare: '--before',
    serve: '--demo',
    rubric: '--profile',
  })) {
    const { status, stderr, stdout } = run('help', command);
    assert.equal(status, 0, stderr);
    assert.equal(stderr, '');
    assert.ok(stdout.includes(flag));
    assert.match(stdout, new RegExp(`Example:\\n  gh-waf-assess ${command} `));
    assert.equal(run(command, '--help').stdout, stdout);
    assert.equal(run(command, '-h').stdout, stdout);
    if (command !== 'run' && command !== 'collect') assert.doesNotMatch(stdout, /--max-repos/);
  }
});

test('unknown help topics fail with a discovery hint', () => {
  for (const args of [['help', 'missing'], ['missing', '--help'], ['help', 'constructor']]) {
    const { status, stderr, stdout } = run(...args);
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /Unknown command.*gh-waf-assess help/);
  }
});
