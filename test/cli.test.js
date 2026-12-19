'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync, mkdirSync, realpathSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const cli = join(__dirname, '..', 'bin', 'dco.js');

function run(args, {
  failBuild = false, services = 'service1\nservice2\nservice*\nweb\n', running = '',
  nested = false, override = false, noDefault = false, environment = '', input
} = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dco-test-')));
  const docker = join(dir, 'docker');
  const calls = join(dir, 'calls');
  const composeFile = join(dir, 'compose.yaml');
  const alternateFile = join(dir, 'alternate.yaml');
  if (!noDefault) writeFileSync(composeFile, 'services:\n  web:\n    image: nginx\n');
  writeFileSync(alternateFile, 'services:\n  web:\n    image: alpine\n');
  if (override) writeFileSync(join(dir, 'compose.override.yml'), 'services:\n  web:\n    environment:\n      TEST: yes\n');
  if (nested) mkdirSync(join(dir, 'subdir'));
  writeFileSync(docker, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.DCO_TEST_CALLS, JSON.stringify(args) + '\\n');
if (args.includes('--environment')) process.stdout.write(process.env.DCO_TEST_ENVIRONMENT);
if (args.includes('--services')) {
  process.stdout.write(args.includes('ps') ? process.env.DCO_TEST_RUNNING : process.env.DCO_TEST_SERVICES);
}
if (args.includes('build') && process.env.DCO_TEST_FAIL_BUILD === '1') process.exit(7);
`);
  chmodSync(docker, 0o755);
  try {
    const result = spawnSync(process.execPath, [cli, ...args], {
      encoding: 'utf8',
      input,
      cwd: nested ? join(dir, 'subdir') : dir,
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        DCO_TEST_CALLS: calls,
        DCO_TEST_SERVICES: services,
        DCO_TEST_RUNNING: running,
        DCO_TEST_ENVIRONMENT: environment,
        DCO_TEST_FAIL_BUILD: failBuild ? '1' : '0'
      }
    });
    let seen = [];
    try { seen = readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse); } catch {}
    return { ...result, calls: seen, composeFile, alternateFile };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('restart builds before starting, then follows logs', () => {
  const result = run(['restart', 'service?', '-l']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'Matching services: service1, service2, service*\n');
  const file = ['compose', '-f', result.composeFile];
  assert.deepEqual(result.calls, [
    ['compose', 'config', '--environment'],
    [...file, 'config', '--services'],
    [...file, 'build', 'service1', 'service2', 'service*'],
    [...file, 'up', '-d', '--no-build', '--no-deps', '--force-recreate', 'service1', 'service2', 'service*'],
    [...file, 'logs', '--timestamps', '--follow', 'service1', 'service2', 'service*']
  ]);
});

test('a failed build does not touch running services', () => {
  const result = run(['restart', '-a'], { failBuild: true });
  assert.equal(result.status, 1);
  assert.deepEqual(result.calls.map(call => call.find(arg => ['config', 'build', 'up'].includes(arg))), ['config', 'config', 'build']);
  assert.match(result.stdout, /^Matching services: /);
});

test('escaped wildcards match literal names', () => {
  const result = run(['build', 'service\\*']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls[2], ['compose', '-f', result.composeFile, 'build', 'service*']);
});

test('logs accepts options after specs', () => {
  const result = run(['log', 'web', '--tail=10', '-f']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls[2], ['compose', '-f', result.composeFile, 'logs', '--timestamps', '--follow', '--tail', '10', 'web']);
});

test('requires explicit selection and rejects unmatched specs', () => {
  const missing = run(['restart']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Specify -a/);
  assert.deepEqual(missing.calls, []);
  const unmatched = run(['build', 'nope']);
  assert.equal(unmatched.status, 1);
  assert.equal(unmatched.stdout, '');
  assert.deepEqual(unmatched.calls.map(call => call.find(arg => arg === 'config')), ['config', 'config']);
  const empty = run(['log', '']);
  assert.equal(empty.status, 1);
  assert.equal(empty.stdout, '');
  assert.deepEqual(empty.calls.map(call => call.find(arg => arg === 'config')), ['config', 'config']);
});

test('finds a parent Compose file and its override', () => {
  const result = run(['log', '-a'], { nested: true, override: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'Matching services: service1, service2, service*, web\n');
  assert.deepEqual(result.calls[1], ['compose', '-f', result.composeFile, '-f', join(require('node:path').dirname(result.composeFile), 'compose.override.yml'), 'config', '--services']);
  assert.deepEqual(result.calls[2].slice(0, 7), ['compose', '-f', result.composeFile, '-f', join(require('node:path').dirname(result.composeFile), 'compose.override.yml'), 'logs', '--timestamps']);
});

test('pins every file selected by COMPOSE_FILE', () => {
  const result = run(['build', 'web'], { environment: 'COMPOSE_FILE=base.yaml:extra.yaml\n' });
  assert.equal(result.status, 0, result.stderr);
  const dir = require('node:path').dirname(result.composeFile);
  assert.deepEqual(result.calls[2], ['compose', '-f', join(dir, 'base.yaml'), '-f', join(dir, 'extra.yaml'), 'build', 'web']);
});

test('verbose prints each action command after the service list', () => {
  const result = run(['restart', 'web', '--verbose', '-l']);
  assert.equal(result.status, 0, result.stderr);
  const file = result.composeFile;
  assert.equal(result.stdout, [
    'Matching services: web',
    `$ docker compose -f ${file} build web`,
    `$ docker compose -f ${file} up -d --no-build --no-deps --force-recreate web`,
    `$ docker compose -f ${file} logs --timestamps --follow web`,
    ''
  ].join('\n'));
});

test('interactive accepts Enter and declines no or Ctrl-C', () => {
  const yes = run(['build', 'web', '-i'], { input: '\n' });
  assert.equal(yes.status, 0, yes.stderr);
  assert.equal(yes.calls.at(-1)[3], 'build');
  assert.match(yes.stdout, /^Matching services: web\n\$ docker compose .* build web\nProceed\? \[Y\/n\] /);

  for (const input of ['n\n', '\x03\n']) {
    const no = run(['build', 'web', '--interactive'], { input });
    assert.equal(no.status, 1);
    assert.match(no.stderr, /Aborted/);
    assert.equal(no.calls.length, 2);
  }
});

test('interactive asks separately before build and up', () => {
  const result = run(['restart', 'web', '-i'], { input: '\nno\n' });
  assert.equal(result.status, 1);
  assert.deepEqual(result.calls.map(call => call.find(arg => ['config', 'build', 'up'].includes(arg))), ['config', 'config', 'build']);
  assert.match(result.stdout, /build web\nProceed\? \[Y\/n\] /);
  assert.match(result.stdout, /force-recreate web\nProceed\? \[Y\/n\] /);
});

test('stop and ps require explicit service selection', () => {
  for (const command of ['stop', 'ps']) {
    const missing = run([command]);
    assert.equal(missing.status, 1);
    assert.deepEqual(missing.calls, []);
  }

  const stopped = run(['stop', 'service?']);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(stopped.stdout, 'Matching services: service1, service2, service*\n');
  assert.deepEqual(stopped.calls[2], ['compose', '-f', stopped.composeFile, 'stop', 'service1', 'service2', 'service*']);

  const listed = run(['ps', '-a']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(listed.calls[2], ['compose', '-f', listed.composeFile, 'ps', 'service1', 'service2', 'service*', 'web']);
});

test('down accepts no service selector and runs without service names', () => {
  const down = run(['down', '-v']);
  assert.equal(down.status, 0, down.stderr);
  assert.deepEqual(down.calls, [
    ['compose', 'config', '--environment'],
    ['compose', '-f', down.composeFile, 'down']
  ]);
  assert.equal(down.stdout, `$ docker compose -f ${down.composeFile} down\n`);

  for (const args of [['down', 'web'], ['down', '-a']]) {
    const invalid = run(args);
    assert.equal(invalid.status, 1);
    assert.deepEqual(invalid.calls, []);
  }
});

test('start is an alias for the build-first restart', () => {
  const started = run(['start', 'web', '-l']);
  assert.equal(started.status, 0, started.stderr);
  assert.deepEqual(started.calls.slice(2), [
    ['compose', '-f', started.composeFile, 'build', 'web'],
    ['compose', '-f', started.composeFile, 'up', '-d', '--no-build', '--no-deps', '--force-recreate', 'web'],
    ['compose', '-f', started.composeFile, 'logs', '--timestamps', '--follow', 'web']
  ]);
});

test('profiles are forwarded to discovery and action commands', () => {
  const result = run(['ps', 'web', '--profile=alpha', '-p', 'beta']);
  assert.equal(result.status, 0, result.stderr);
  const profiles = ['--profile', 'alpha', '--profile', 'beta'];
  assert.deepEqual(result.calls, [
    ['compose', ...profiles, 'config', '--environment'],
    ['compose', ...profiles, '-f', result.composeFile, 'config', '--services'],
    ['compose', ...profiles, '-f', result.composeFile, 'ps', 'web']
  ]);

  const down = run(['down', '-p', 'alpha']);
  assert.equal(down.status, 0, down.stderr);
  assert.deepEqual(down.calls[1], ['compose', '--profile', 'alpha', '-f', down.composeFile, 'down']);
});

test('logs is an alias of log', () => {
  const result = run(['logs', 'web', '--follow', '--tail=5']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'Matching services: web\n');
  assert.deepEqual(result.calls[2], ['compose', '-f', result.composeFile, 'logs', '--timestamps', '--follow', '--tail', '5', 'web']);
});

test('exec passes the command and its flags to exactly one service', () => {
  const result = run(['exec', '-v', 'web*', 'sh', '-c', 'echo hello']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls[2], ['compose', '-f', result.composeFile, 'exec', 'web', 'sh', '-c', 'echo hello']);
  assert.match(result.stdout, /^Matching services: web\n\$ docker compose .* exec web sh -c 'echo hello'\n$/);

  const withSeparator = run(['exec', 'web', '--', 'sh', '-c', 'true']);
  assert.equal(withSeparator.status, 0, withSeparator.stderr);
  assert.deepEqual(withSeparator.calls[2], ['compose', '-f', withSeparator.composeFile, 'exec', 'web', 'sh', '-c', 'true']);

  const oneWithAll = run(['exec', '-a', 'sh'], { services: 'web\n' });
  assert.equal(oneWithAll.status, 0, oneWithAll.stderr);
  assert.deepEqual(oneWithAll.calls[2], ['compose', '-f', oneWithAll.composeFile, 'exec', 'web', 'sh']);
});

test('exec rejects missing commands and selectors matching multiple services', () => {
  for (const args of [['exec'], ['exec', 'web'], ['exec', '-a']]) {
    const invalid = run(args);
    assert.equal(invalid.status, 1);
    assert.deepEqual(invalid.calls, []);
  }

  for (const selector of ['service*', '-a']) {
    const ambiguous = run(['exec', selector, 'sh']);
    assert.equal(ambiguous.status, 1);
    assert.match(ambiguous.stderr, /exactly one matching service/);
    assert.equal(ambiguous.stdout, '');
    assert.deepEqual(ambiguous.calls.map(call => call.find(arg => arg === 'config')), ['config', 'config']);
  }
});

test('main-level -c selects a file without default discovery', () => {
  const result = run(['-c', 'alternate.yaml', 'build', 'web'], { noDefault: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'Matching services: web\n');
  assert.deepEqual(result.calls, [
    ['compose', '-f', result.alternateFile, 'config', '--services'],
    ['compose', '-f', result.alternateFile, 'build', 'web']
  ]);
});

test('--config works after the command and with down and exec', () => {
  const logs = run(['logs', 'web', '--config=alternate.yaml'], { noDefault: true });
  assert.equal(logs.status, 0, logs.stderr);
  assert.deepEqual(logs.calls[1], ['compose', '-f', logs.alternateFile, 'logs', '--timestamps', 'web']);

  const down = run(['--config', 'alternate.yaml', 'down', '-v'], { noDefault: true });
  assert.equal(down.status, 0, down.stderr);
  assert.deepEqual(down.calls, [['compose', '-f', down.alternateFile, 'down']]);

  const exec = run(['exec', '-c', 'alternate.yaml', 'web', 'sh', '-c', 'echo ok'], { noDefault: true });
  assert.equal(exec.status, 0, exec.stderr);
  assert.deepEqual(exec.calls[1], ['compose', '-f', exec.alternateFile, 'exec', 'web', 'sh', '-c', 'echo ok']);
});

test('config must be a single nonempty filename', () => {
  for (const args of [
    ['-c', 'one.yaml', 'build', '-c', 'two.yaml', 'web'],
    ['build', '--config=', 'web']
  ]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.deepEqual(result.calls, []);
  }
});

test('ls lists only fully matched service selections', () => {
  const all = run(['ls', '-a']);
  assert.equal(all.status, 0, all.stderr);
  assert.equal(all.stdout, 'Matching services: service1, service2, service*, web\n');
  assert.deepEqual(all.calls.map(call => call.find(arg => arg === 'config')), ['config', 'config']);

  const selected = run(['ls', 'doo*', 'bar'], { services: 'doo1\ndoo2\nbar\nextra\n' });
  assert.equal(selected.status, 0, selected.stderr);
  assert.equal(selected.stdout, 'Matching services: doo1, doo2, bar\n');
  assert.equal(selected.calls.length, 2);

  const missing = run(['ls']);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
  assert.deepEqual(missing.calls, []);

  const unmatched = run(['ls', 'web', 'nonexistent']);
  assert.equal(unmatched.status, 1);
  assert.equal(unmatched.stdout, '');
  assert.match(unmatched.stderr, /No Compose service matches: nonexistent/);
  assert.equal(unmatched.calls.length, 2);
});

test('quiet ls combines wildcards, inline exclusions and repeated -x in Compose order', () => {
  const services = 'api\napi-debug\nworker\ndb\ncache\n';
  const all = run(['ls', '-qa', '!db', '-x', '*-debug', '--exclude=cache'], { services });
  assert.equal(all.status, 0, all.stderr);
  assert.equal(all.stdout, 'api\nworker\n');
  const subset = run(['ls', '--quiet', 'worker', 'api*', '!*-debug', 'api'], { services });
  assert.equal(subset.status, 0, subset.stderr);
  assert.equal(subset.stdout, all.stdout);
});

test('filters cannot accidentally target the entire project', () => {
  for (const args of [['stop', '!web'], ['up', '-x', 'web'], ['pull', '-a', '!missing'],
    ['bounce', 'web', '!web'], ['restart', '-ra']]) {
    const result = run(args);
    assert.equal(result.status, 1, args.join(' '));
    assert.equal(result.stdout, '');
    assert.ok(result.calls.every(call => call.includes('config') || call.includes('ps')));
  }
});

test('running filter intersects live services with the selected config before matching one', () => {
  const result = run(['-c', 'alternate.yaml', 'sh', '-p', 'debug', '--running', '-a', '!db'], {
    services: 'web\ndb\nworker\n', running: 'db\nweb\nweb\norphan\n'
  });
  assert.equal(result.status, 0, result.stderr);
  const prefix = ['compose', '--profile', 'debug', '-f', result.alternateFile];
  assert.deepEqual(result.calls, [
    [...prefix, 'config', '--services'],
    [...prefix, 'ps', '--services', '--status', 'running'],
    [...prefix, 'exec', 'web', 'sh']
  ]);
  assert.equal(result.stdout, 'Matching services: web\n');
});

test('dry run previews every restart step without prompting or executing it', () => {
  const result = run(['restart', '-na', '-ilN', '!service*']);
  assert.equal(result.status, 0, result.stderr);
  const prefix = '$ docker compose -f ' + result.composeFile;
  assert.equal(result.stdout, [
    'Matching services: web',
    prefix + ' build --no-cache web',
    prefix + ' up -d --no-build --no-deps --force-recreate web',
    prefix + ' logs --timestamps --follow web', ''
  ].join('\n'));
  assert.equal(result.calls.length, 2);
  const down = run(['--dry-run', '-c', 'alternate.yaml', 'down']);
  assert.equal(down.status, 0, down.stderr);
  assert.match(down.stdout, / down\n$/);
  assert.deepEqual(down.calls, []);
});

test('up and bounce target selected containers without building', () => {
  for (const [command, expected] of [
    ['up', ['up', '-d', '--no-build', '--no-deps']],
    ['bounce', ['restart', '--no-deps']],
    ['pull', ['pull']], ['top', ['top']], ['build', ['build', '--no-cache']]
  ]) {
    const args = command === 'build' ? ['build', '-Na'] : [command, '-a'];
    const result = run([...args, '!service*', '-q']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.deepEqual(result.calls.slice(2), [['compose', '-f', result.composeFile, ...expected, 'web']]);
  }
});

test('tail follows 50 lines by default and log options apply to both commands', () => {
  for (const [args, flags] of [
    [['tail', 'web'], ['--follow', '--tail', '50']],
    [['tail', '-t', '3', 'web', '--since=1h'], ['--follow', '--tail', '3', '--since', '1h']],
    [['log', 'web', '-s', '10m'], ['--since', '10m']]
  ]) {
    const result = run(args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls[2].slice(3), ['logs', '--timestamps', ...flags, 'web']);
  }
});

test('port and sh require exactly one service and port requires a valid port', () => {
  const port = run(['port', 'w*', '80']);
  assert.equal(port.status, 0, port.stderr);
  assert.deepEqual(port.calls[2].slice(3), ['port', 'web', '80']);
  for (const args of [['sh', '*'], ['port', '-a', '80'], ['port', 'web'], ['port', 'web', '65536']]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.ok(result.calls.every(call => call.includes('config')));
  }
});

test('project queries use the selected Compose file without needing any services', () => {
  for (const [command, flags] of [['config', []], ['profiles', ['--profiles']], ['check', ['--quiet']]]) {
    const result = run(['-c', 'alternate.yaml', command], { services: '' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls, [['compose', '-f', result.alternateFile, 'config', ...flags]]);
    assert.equal(result.stdout, '');
    assert.equal(run([command, 'web']).status, 1);
  }
});

test('version works outside a Compose project without Docker', () => {
  for (const flag of ['-V', '--version']) {
    const result = run([flag], { noDefault: true });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), require('../package.json').version);
    assert.deepEqual(result.calls, []);
  }
});
