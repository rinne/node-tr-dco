#!/usr/bin/env node
'use strict';

const { spawn } = require('node:child_process');
const Optist = require('optist');

const usage = `Usage:
  dco restart [-l] (-a | <service-spec>...)
  dco build (-a | <service-spec>...)
  dco log (-a | <service-spec>...) [-f | --follow] [-t <spec> | --tail=<spec>]

Service specs match Compose service names. * matches any number of characters,
? matches one character, and \\ escapes *, ? or \\.
Builds must all succeed before restart starts or recreates any service.`;

function parseArgs(argv) {
  const [command, ...args] = argv;
  if (command === undefined || command === '-h' || command === '--help') return { help: true };
  if (!['restart', 'build', 'log'].includes(command)) throw new Error(`Unknown command: ${command}`);

  const parser = new Optist().simple('a', 'all').simple('h', 'help');
  if (command === 'restart') parser.simple('l', 'logs');
  if (command === 'log') parser.simple('f', 'follow').string('t', 'tail');
  parser.parsePosix(args);
  if (parser.value('h')) return { help: true };

  const specs = parser.rest();
  const all = parser.value('a');
  if (all && specs.length) throw new Error('Use either -a or service specs, not both.');
  if (!all && !specs.length) throw new Error('Specify -a or at least one service spec.');
  return {
    command, all, specs,
    logs: command === 'restart' && parser.value('l'),
    follow: command === 'log' && parser.value('f'),
    tail: command === 'log' ? parser.value('t') : undefined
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

function compose(args, capture = false) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['compose', ...args], {
      stdio: capture ? ['inherit', 'pipe', 'inherit'] : 'inherit'
    });
    let output = '';
    if (capture) child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (signal) reject(new Error(`docker compose ${args[0]} terminated by ${signal}`));
      else if (code !== 0) reject(new Error(`docker compose ${args[0]} failed (exit ${code})`));
      else resolve(output);
    });
  });
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(usage);
    return;
  }

  // Let Compose resolve its own project, compose files, and service names.
  const available = (await compose(['config', '--services'], true)).trim().split(/\r?\n/).filter(Boolean);
  if (!available.length) throw new Error('No Compose services found.');
  const services = selectServices(available, options.specs, options.all);

  if (options.command === 'log') {
    const flags = [];
    if (options.follow) flags.push('--follow');
    if (options.tail !== undefined) flags.push('--tail', options.tail);
    await compose(['logs', ...flags, ...services]);
    return;
  }

  await compose(['build', ...services]);
  if (options.command === 'restart') {
    await compose(['up', '-d', '--no-build', '--no-deps', '--force-recreate', ...services]);
    if (options.logs) await compose(['logs', '--follow', ...services]);
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(`dco: ${error.message}`);
  process.exitCode = 1;
});
