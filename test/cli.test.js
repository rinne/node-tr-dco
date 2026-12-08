'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const cli = join(__dirname, '..', 'bin', 'dco.js');

function run(args, { failBuild = false, services = 'service1\nservice2\nservice*\nweb\n' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dco-test-'));
  const docker = join(dir, 'docker');
  const calls = join(dir, 'calls');
  writeFileSync(docker, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.DCO_TEST_CALLS, JSON.stringify(args) + '\\n');
if (args[1] === 'config') process.stdout.write(process.env.DCO_TEST_SERVICES);
if (args[1] === 'build' && process.env.DCO_TEST_FAIL_BUILD === '1') process.exit(7);
`);
  chmodSync(docker, 0o755);
  try {
    const result = spawnSync(process.execPath, [cli, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        DCO_TEST_CALLS: calls,
        DCO_TEST_SERVICES: services,
        DCO_TEST_FAIL_BUILD: failBuild ? '1' : '0'
      }
    });
    let seen = [];
    try { seen = readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse); } catch {}
    return { ...result, calls: seen };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('restart builds before starting, then follows logs', () => {
  const result = run(['restart', 'service?', '-l']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, [
    ['compose', 'config', '--services'],
    ['compose', 'build', 'service1', 'service2', 'service*'],
    ['compose', 'up', '-d', '--no-build', '--no-deps', '--force-recreate', 'service1', 'service2', 'service*'],
    ['compose', 'logs', '--follow', 'service1', 'service2', 'service*']
  ]);
});

test('a failed build does not touch running services', () => {
  const result = run(['restart', '-a'], { failBuild: true });
  assert.equal(result.status, 1);
  assert.deepEqual(result.calls.map(call => call[1]), ['config', 'build']);
});

test('escaped wildcards match literal names', () => {
  const result = run(['build', 'service\\*']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls[1], ['compose', 'build', 'service*']);
});

test('logs accepts options after specs', () => {
  const result = run(['log', 'web', '--tail=10', '-f']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls[1], ['compose', 'logs', '--follow', '--tail', '10', 'web']);
});

test('requires explicit selection and rejects unmatched specs', () => {
  const missing = run(['restart']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Specify -a/);
  assert.deepEqual(missing.calls, []);
  const unmatched = run(['build', 'nope']);
  assert.equal(unmatched.status, 1);
  assert.deepEqual(unmatched.calls.map(call => call[1]), ['config']);
});
