#!/usr/bin/env node
'use strict';

const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const Optist = require('optist');

const defaultFiles = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'];
const overrideFiles = ['compose.override.yml', 'compose.override.yaml', 'docker-compose.override.yml', 'docker-compose.override.yaml'];

const usage = `Usage:
  dco [options] <command> (-a | <service-spec>...) [!<exclude>...]
  dco [options] exec (-a | <service-spec>) [--] <command> [args...]
  dco [options] port (-a | <service-spec>) <port>
  dco [options] config|profiles|check|down
  dco -V | --version

Service commands:
  ls              List matching services
  ps, top         Show containers or their running processes
  build, pull     Build services or pull their images
  restart, start  Build first, then recreate and start on success
  up              Start detached without building or forcing recreation
  bounce          Restart existing containers in place
  stop            Stop containers
  log, logs       Show timestamped logs
  tail            Follow timestamped logs, starting with 50 lines per container
  sh, exec, port  Open sh, run a command, or show a port mapping (one match)

Project commands:
  config          Print resolved Compose configuration
  profiles        List available profiles
  check           Validate the configuration
  down            Stop and remove the project's containers and networks

Selection:
  -a, --all             Select all services in the active configuration
  -x, --exclude <spec>  Exclude matches (repeatable), also accepts '!pattern'
  -r, --running         Keep only services with running containers
  Quote patterns. * matches any number of characters, ? matches one.
  Escape literal *, ?, ! and \\ with a backslash.

Options:
  -c, --config <file>   Use one explicit Compose file
  -p, --profile <name>  Enable a profile (repeatable)
  -n, --dry-run         Print planned actions without running them
  -q, --quiet           Hide the service summary. ls prints one name per line
  -v, --verbose         Print each action before running it
  -i, --interactive     Confirm each action
  -N, --no-cache        Build without cache (build, restart, start)
  -l, --logs            Follow logs after restart or start
  -f, --follow          Follow log output
  -t, --tail <count>    Set lines per container for log, logs or tail
  -s, --since <time>    Show logs since a time or duration such as 10m
  For exec, put dco options before the selector. Command arguments pass through.`;

const projectCommands = new Map([
  ['config', ['config']],
  ['profiles', ['config', '--profiles']],
  ['check', ['config', '--quiet']],
  ['down', ['down']]
]);
const serviceCommands = new Set([
  'ls', 'ps', 'top', 'build', 'pull', 'restart', 'up', 'bounce', 'stop',
  'log', 'tail', 'sh', 'exec', 'port'
]);
const aliases = new Map([['start', 'restart'], ['logs', 'log']]);

function commonParser() {
  return new Optist().simple('h', 'help').simple('V', 'version')
    .string('c', 'config').multi('p', 'profile')
    .simple('v', 'verbose').simple('i', 'interactive')
    .simple('n', 'dry-run').simple('q', 'quiet');
}

function parseArgs(argv) {
  const global = commonParser().parse([...argv]);
  if (global.value('V')) return { version: true };
  const [name, ...args] = global.rest();
  if (global.value('h') || name === undefined) return { help: true };
  const command = aliases.get(name) ?? name;
  const scoped = serviceCommands.has(command);
  if (!scoped && !projectCommands.has(command)) throw new Error('Unknown command: ' + name);

  const parser = commonParser();
  if (scoped) parser.simple('a', 'all').multi('x', 'exclude').simple('r', 'running');
  if (command === 'restart') parser.simple('l', 'logs');
  if (command === 'restart' || command === 'build') parser.simple('N', 'no-cache');
  if (command === 'log' || command === 'tail') {
    parser.simple('f', 'follow').string('t', 'tail').string('s', 'since');
  }
  // Stop at the selector so flags like sh -c reach the container.
  if (command === 'exec') parser.parse(args);
  else parser.parsePosix(args);
  if (parser.value('h')) return { help: true };
  if (parser.value('V')) return { version: true };

  if (global.value('c') !== undefined && parser.value('c') !== undefined) {
    throw new Error('Specify -c/--config only once.');
  }
  const config = parser.value('c') ?? global.value('c');
  if (config === '') throw new Error('Compose config filename cannot be empty.');
  const profiles = [...global.value('p'), ...parser.value('p')];
  if (profiles.some(profile => !profile)) throw new Error('Profile name cannot be empty.');
  const options = {
    command, profiles, config,
    verbose: global.value('v') || parser.value('v'),
    interactive: global.value('i') || parser.value('i'),
    dryRun: global.value('n') || parser.value('n'),
    quiet: global.value('q') || parser.value('q')
  };
  const rest = parser.rest();
  if (!scoped) {
    if (rest.length) throw new Error(command + ' does not accept service specs.');
    return options;
  }

  const all = parser.value('a');
  const exclude = parser.value('x');
  const specs = [];
  if (command === 'port') {
    options.port = rest.pop();
    if (!/^[0-9]+$/.test(options.port) || +options.port < 1 || +options.port > 65535) {
      throw new Error('port requires a container port from 1 to 65535.');
    }
  }

  // With exec the command begins right after the selector and any exclusions.
  while (rest.length) {
    if (rest[0].startsWith('!')) exclude.push(rest.shift().slice(1));
    else if (command === 'exec' && (all || specs.length)) break;
    else specs.push(rest.shift());
  }
  if (all && specs.length) throw new Error('Use either -a or service specs, not both.');
  if (!all && !specs.length) throw new Error('Specify -a or at least one service spec.');
  if (exclude.includes('')) throw new Error('An exclusion requires a service spec.');
  if (command === 'exec') {
    if (rest[0] === '--') rest.shift();
    if (!rest[0]) throw new Error('exec requires a command.');
    options.execArgs = rest;
  }
  return {
    ...options, all, specs, exclude,
    running: parser.value('r'),
    noCache: parser.value('N'),
    logs: parser.value('l'),
    follow: command === 'tail' || parser.value('f'),
    tail: parser.value('t') ?? (command === 'tail' ? '50' : undefined),
    since: parser.value('s')
  };
}

function servicePattern(spec) {
  let pattern = '^';
  for (let i = 0; i < spec.length; i++) {
    let ch = spec[i];
    if (ch === '\\') {
      ch = spec[++i];
      if (ch === undefined || !'*?!\\'.includes(ch)) throw new Error(`Invalid escape in service spec: ${spec}`);
    } else if (ch === '*') {
      pattern += '.*';
      continue;
    } else if (ch === '?') {
      pattern += '.';
      continue;
    }
    pattern += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(pattern + '$');
}

function matchSpecs(available, specs) {
  const selected = new Set();
  for (const spec of specs) {
    const pattern = servicePattern(spec);
    const matches = available.filter(name => pattern.test(name));
    if (!matches.length) throw new Error('No Compose service matches: ' + spec);
    for (const name of matches) selected.add(name);
  }
  return selected;
}

function lines(output) {
  return output.trim().split(/\r?\n/).filter(Boolean);
}

async function selectServices(globalArgs, options) {
  const available = lines(await compose(globalArgs, ['config', '--services'], true));
  if (!available.length) throw new Error('No Compose services found.');
  const selected = matchSpecs(available, options.specs);
  const excluded = matchSpecs(available, options.exclude);
  let services = available.filter(name => (options.all || selected.has(name)) && !excluded.has(name));
  if (options.running) {
    const running = new Set(lines(await compose(globalArgs, ['ps', '--services', '--status', 'running'], true)));
    services = services.filter(name => running.has(name));
  }

  // An empty argument list could cause Compose to act on the whole project.
  if (!services.length) throw new Error('No services remain after filtering.');
  if (['exec', 'sh', 'port'].includes(options.command) && services.length !== 1) {
    throw new Error(options.command + ' requires exactly one matching service; found ' +
      services.length + ': ' + services.join(', '));
  }
  return services;
}

function resolveComposeFiles(environment) {
  const values = new Map(environment.split(/\r?\n/).filter(Boolean).map(line => {
    const equals = line.indexOf('=');
    return [line.slice(0, equals), line.slice(equals + 1)];
  }));
  const configured = values.get('COMPOSE_FILE');
  if (configured) {
    const separator = values.get('COMPOSE_PATH_SEPARATOR') || (process.platform === 'win32' ? ';' : ':');
    return configured.split(separator).map(file => path.resolve(file));
  }

  for (let directory = process.cwd(); ; directory = path.dirname(directory)) {
    const base = defaultFiles.find(file => existsSync(path.join(directory, file)));
    if (base) {
      const override = overrideFiles.find(file => existsSync(path.join(directory, file)));
      return [base, ...(override ? [override] : [])].map(file => path.join(directory, file));
    }
    if (directory === path.dirname(directory)) break;
  }
  throw new Error('No Compose file found.');
}

function compose(globalArgs, args, capture = false) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['compose', ...globalArgs, ...args], {
      stdio: capture ? ['inherit', 'pipe', 'inherit'] : 'inherit'
    });
    let output = '';
    const command = args[0];
    if (capture) child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (signal) reject(new Error(`docker compose ${command} terminated by ${signal}`));
      else if (code !== 0) reject(new Error(`docker compose ${command} failed (exit ${code})`));
      else resolve(output);
    });
  });
}

function displayCommand(args) {
  return ['docker', 'compose', ...args].map(arg =>
    /^[a-zA-Z0-9_./:=+-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`
  ).join(' ');
}

let lineIterator;
async function confirmCommand() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    if (!lineIterator) {
      lineIterator = readline.createInterface({ input: process.stdin })[Symbol.asyncIterator]();
    }
    while (true) {
      process.stdout.write('Proceed? [Y/n] ');
      const { value, done } = await lineIterator.next();
      if (done || value.includes('\x03')) {
        console.log('No');
        return false;
      }
      const answer = value.trim().toLowerCase();
      if (answer === '' || answer === 'y' || answer === 'yes') {
        console.log('Yes');
        return true;
      }
      if (answer === 'n' || answer === 'no') {
        console.log('No');
        return false;
      }
      console.log('Choose yes or no.');
    }
  }

  return new Promise(resolve => {
    let yes = true;
    const wasRaw = Boolean(process.stdin.isRaw);
    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    const render = () => {
      process.stdout.write(`\r\x1b[2KProceed? ${yes ? '[Yes]  No' : 'Yes  [No]'} (arrow keys, Enter)`);
    };
    const finish = choice => {
      process.stdin.removeListener('keypress', onKeypress);
      process.stdin.setRawMode(wasRaw);
      process.stdin.pause();
      process.stdout.write(`\r\x1b[2KProceed? ${choice ? 'Yes' : 'No'}\n`);
      resolve(choice);
    };
    const onKeypress = (character, key) => {
      if (key?.ctrl && key.name === 'c') finish(false);
      else if (['up', 'down', 'left', 'right'].includes(key?.name)) {
        yes = !yes;
        render();
      } else if (key?.name === 'return' || key?.name === 'enter') finish(yes);
      else if (character?.toLowerCase() === 'y') finish(true);
      else if (character?.toLowerCase() === 'n') finish(false);
    };
    process.stdin.on('keypress', onKeypress);
    render();
  });
}

function planActions(options, services) {
  const { command } = options;
  if (projectCommands.has(command)) return [projectCommands.get(command)];

  switch (command) {
    case 'exec': return [['exec', ...services, ...options.execArgs]];
    case 'sh': return [['exec', ...services, 'sh']];
    case 'port': return [['port', ...services, options.port]];
    case 'bounce': return [['restart', '--no-deps', ...services]];
    case 'up': return [['up', '-d', '--no-build', '--no-deps', ...services]];
    case 'log':
    case 'tail': {
      const flags = ['--timestamps'];
      if (options.follow) flags.push('--follow');
      if (options.tail !== undefined) flags.push('--tail', options.tail);
      if (options.since !== undefined) flags.push('--since', options.since);
      return [['logs', ...flags, ...services]];
    }
    case 'build':
    case 'restart': {
      const build = options.noCache ? ['build', '--no-cache'] : ['build'];
      const actions = [[...build, ...services]];
      if (command === 'restart') {
        actions.push(['up', '-d', '--no-build', '--no-deps', '--force-recreate', ...services]);
        if (options.logs) actions.push(['logs', '--timestamps', '--follow', ...services]);
      }
      return actions;
    }
    default: return [[command, ...services]];
  }
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) return console.log(usage);
  if (options.version) return console.log(require('../package.json').version);

  // Pin the same file selection for service discovery and every action.
  const profileArgs = options.profiles.flatMap(profile => ['--profile', profile]);
  const files = options.config === undefined
    ? resolveComposeFiles(await compose(profileArgs, ['config', '--environment'], true))
    : [path.resolve(options.config)];
  const globalArgs = [...profileArgs, ...files.flatMap(file => ['-f', file])];

  let services = [];
  if (serviceCommands.has(options.command)) {
    services = await selectServices(globalArgs, options);
    if (!options.quiet) console.log(`Matching services: ${services.join(', ')}`);
    if (options.command === 'ls') {
      if (options.quiet) console.log(services.join('\n'));
      return;
    }
  }

  for (const args of planActions(options, services)) {
    if (options.dryRun || options.verbose || options.interactive) {
      console.log(`$ ${displayCommand([...globalArgs, ...args])}`);
    }
    if (options.dryRun) continue;
    if (options.interactive && !(await confirmCommand())) throw new Error('Aborted.');
    await compose(globalArgs, args);
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(`dco: ${error.message}`);
  process.exitCode = 1;
});
