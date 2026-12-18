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
  dco [-c <compose-file>] <command> ...
  dco restart|start [-l] [-v] [-i] [-p <profile>...] (-a | <service-spec>...)
  dco build|stop|ps [-v] [-i] [-p <profile>...] (-a | <service-spec>...)
  dco ls [-p <profile>...] (-a | <service-spec>...)
  dco log|logs [-v] [-i] [-p <profile>...] (-a | <service-spec>...) [-f | --follow] [-t <spec> | --tail=<spec>]
  dco exec [-v] [-i] [-p <profile>...] (-a | <service-spec>) <command> [args...]
  dco down [-v] [-i] [-p <profile>...]

Service specs match Compose service names. * matches any number of characters,
? matches one character, and \\ escapes *, ? or \\.
Builds must all succeed before restart starts or recreates any service.
-v prints each action command; -i prints it and asks before running it.
-c/--config selects one Compose file instead of the default discovery.
-p/--profile may be repeated to enable multiple Compose profiles.
For exec, put dco options before the selector; command arguments pass through unchanged.`;

function parseArgs(argv) {
  const globalParser = new Optist().simple('h', 'help').string('c', 'config');
  globalParser.parse([...argv]);
  if (globalParser.value('h')) return { help: true };
  const [command, ...args] = globalParser.rest();
  if (command === undefined) return { help: true };
  if (!['restart', 'start', 'build', 'log', 'logs', 'exec', 'stop', 'ps', 'ls', 'down'].includes(command)) throw new Error(`Unknown command: ${command}`);

  const actionCommand = command === 'start' ? 'restart' : command === 'logs' ? 'log' : command;

  const parser = new Optist().simple('h', 'help').simple('v', 'verbose')
    .simple('i', 'interactive').multi('p', 'profile').string('c', 'config');
  if (actionCommand !== 'down') parser.simple('a', 'all');
  if (actionCommand === 'restart') parser.simple('l', 'logs');
  if (actionCommand === 'log') parser.simple('f', 'follow').string('t', 'tail');
  // For exec, stop parsing at the service selector so container flags such as
  // `sh -c` remain arguments to the container command.
  if (actionCommand === 'exec') parser.parse(args);
  else parser.parsePosix(args);
  if (parser.value('h')) return { help: true };

  const globalConfig = globalParser.value('c');
  const commandConfig = parser.value('c');
  if (globalConfig !== undefined && commandConfig !== undefined) {
    throw new Error('Specify -c/--config only once.');
  }
  const config = commandConfig ?? globalConfig;
  if (config === '') throw new Error('Compose config filename cannot be empty.');
  const rest = parser.rest();
  const all = actionCommand !== 'down' && parser.value('a');
  const profiles = parser.value('p');
  if (profiles.some(profile => !profile)) throw new Error('Profile name cannot be empty.');
  let specs = rest;
  let execArgs = [];
  if (actionCommand === 'down') {
    if (specs.length) throw new Error('down does not accept service specs.');
  } else if (actionCommand === 'exec') {
    specs = all ? [] : rest.slice(0, 1);
    execArgs = all ? rest : rest.slice(1);
    if (execArgs[0] === '--') execArgs = execArgs.slice(1);
    if (!all && !specs.length) throw new Error('Specify -a or one service spec.');
    if (!execArgs.length || !execArgs[0]) throw new Error('exec requires a command.');
  } else {
    if (all && specs.length) throw new Error('Use either -a or service specs, not both.');
    if (!all && !specs.length) throw new Error('Specify -a or at least one service spec.');
  }
  return {
    command: actionCommand, all, specs, profiles, execArgs, config,
    verbose: parser.value('v'),
    interactive: parser.value('i'),
    logs: actionCommand === 'restart' && parser.value('l'),
    follow: actionCommand === 'log' && parser.value('f'),
    tail: actionCommand === 'log' ? parser.value('t') : undefined
  };
}

function servicePattern(spec) {
  let pattern = '^';
  for (let i = 0; i < spec.length; i++) {
    let ch = spec[i];
    if (ch === '\\') {
      ch = spec[++i];
      if (ch === undefined || !'*?\\'.includes(ch)) throw new Error(`Invalid escape in service spec: ${spec}`);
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

function selectServices(available, specs, all) {
  if (all) return available;
  const selected = new Set();
  for (const spec of specs) {
    const pattern = servicePattern(spec);
    const matches = available.filter(name => pattern.test(name));
    if (!matches.length) throw new Error(`No Compose service matches: ${spec}`);
    for (const name of matches) selected.add(name);
  }
  return available.filter(name => selected.has(name));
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

function compose(args, capture = false) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['compose', ...args], {
      stdio: capture ? ['inherit', 'pipe', 'inherit'] : 'inherit'
    });
    let output = '';
    const command = args.find(arg => ['config', 'build', 'up', 'logs', 'exec', 'stop', 'ps', 'down'].includes(arg)) || args[0];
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

async function action(args, options) {
  if (options.verbose || options.interactive) console.log(`$ ${displayCommand(args)}`);
  if (options.interactive && !(await confirmCommand())) throw new Error('Aborted.');
  await compose(args);
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(usage);
    return;
  }

  // Compose reports COMPOSE_FILE after loading its .env rules. Pin that same
  // file selection for every subsequent command, including service lookup.
  const profileArgs = options.profiles.flatMap(profile => ['--profile', profile]);
  const files = options.config === undefined
    ? resolveComposeFiles(await compose([...profileArgs, 'config', '--environment'], true))
    : [path.resolve(options.config)];
  const fileArgs = files.flatMap(file => ['-f', file]);
  const globalArgs = [...profileArgs, ...fileArgs];
  if (options.command === 'down') {
    await action([...globalArgs, 'down'], options);
    return;
  }

  const available = (await compose([...globalArgs, 'config', '--services'], true)).trim().split(/\r?\n/).filter(Boolean);
  if (!available.length) throw new Error('No Compose services found.');
  const services = selectServices(available, options.specs, options.all);
  if (options.command === 'exec' && services.length !== 1) {
    throw new Error(`exec requires exactly one matching service; found ${services.length}: ${services.join(', ')}`);
  }
  console.log(`Matching services: ${services.join(', ')}`);

  if (options.command === 'ls') return;

  if (options.command === 'exec') {
    await action([...globalArgs, 'exec', services[0], ...options.execArgs], options);
    return;
  }

  if (options.command === 'log') {
    const flags = ['--timestamps'];
    if (options.follow) flags.push('--follow');
    if (options.tail !== undefined) flags.push('--tail', options.tail);
    await action([...globalArgs, 'logs', ...flags, ...services], options);
    return;
  }

  if (options.command === 'stop' || options.command === 'ps') {
    await action([...globalArgs, options.command, ...services], options);
    return;
  }

  await action([...globalArgs, 'build', ...services], options);
  if (options.command === 'restart') {
    await action([...globalArgs, 'up', '-d', '--no-build', '--no-deps', '--force-recreate', ...services], options);
    if (options.logs) await action([...globalArgs, 'logs', '--timestamps', '--follow', ...services], options);
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(`dco: ${error.message}`);
  process.exitCode = 1;
});
