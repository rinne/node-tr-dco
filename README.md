# dco

A small Docker Compose wrapper for explicit service selection and build-first restarts. Requires Node.js 20+ and Docker Compose.

Install locally with `npm install` and run `./bin/dco.js`, or install the package globally with `npm install -g .` to use `dco` from your shell. The npm package is named `tr-dco`; its command is `dco`. The repository is [rinne/node-tr-dco](https://github.com/rinne/node-tr-dco).

```text
dco restart -a
dco restart service1 service2
dco restart 'service*'
dco restart 'service\*'
dco restart -l web
dco start web
dco build -a
dco stop 'web*'
dco ps -a
dco ls -a
dco ls 'web*' worker
dco down
dco restart -p debug -a
dco -c compose.prod.yaml restart -a
dco logs web --config=compose.prod.yaml
dco log web --follow --tail=100
dco logs 'web*' -f
dco exec web sh
dco exec -p debug 'worker?' sh -c 'echo ready'
dco build -v 'web*'
dco restart -i -a
```

`restart` builds all selected services in one Compose build command. Only when that succeeds does it run `docker compose up -d --no-build --no-deps --force-recreate` for them. This starts stopped services and recreates running services. `start` is an alias for this same build-first behavior, and `-l` follows logs afterward. `build` only builds; `log` and `logs` are aliases, while `stop` and `ps` run their corresponding Compose commands. Every logs command includes `--timestamps`. `down` runs `docker compose down` for the whole project without service names.

For every command except `down`, use `-a` to select every active service or give one or more service specs. Selection is mandatory. `down` accepts no service selector. `*` matches zero or more characters, `?` matches one character, and `\*`, `\?`, and `\\` match those characters literally. Quote patterns so your shell passes them to `dco`. Each spec must match at least one service. Services run in the order reported by Compose, with duplicates removed.

`exec` takes one service spec followed by a command and its arguments: `dco exec web sh -c 'echo ready'`. It accepts a wildcard or `-a` only when that selection resolves to exactly one service; otherwise it exits without running `exec`. Put wrapper options such as `-p`, `-v`, and `-i` before the selector. Command arguments, including their flags, pass through unchanged. An optional `--` may separate the selector from the command.

`ls` prints the matching service list without running a Compose action. It requires `-a` or service specs and prints nothing if any spec fails to match.

Use `-p <name>` or `--profile=<name>` to enable a Compose profile; repeat it for multiple profiles. This wrapper's `-p` means profile, while Docker Compose's own `-p` means project name. Compose includes services without profiles alongside services in enabled profiles. `dco ps -a` selects all active services; Compose's `ps` still controls which container states it displays.

Before acting, `dco` prints `Matching services: ...`. If a spec matches nothing, it exits without running the requested action.

Use `-v` or `--verbose` to print each Compose action command before it runs. Use `-i` or `--interactive` to show the command and confirm it before running. In a terminal, choose Yes or No with the arrow keys and press Enter; Yes is selected by default. You can also press `y` or `n` directly. Choosing No or pressing Ctrl-C aborts. Each step of `restart` asks separately, so a declined `up` leaves a completed build in place. With piped input, an empty line accepts the default Yes.

`dco` uses Compose's environment settings to discover the project file(s), including `COMPOSE_FILE`, and passes each one explicitly with `-f` to the subsequent Compose commands. With default discovery it searches the current directory and its parents for a Compose file, including an optional override file. The Docker executable must be on `PATH`.

Use `-c <file>` or `--config=<file>` to select one Compose file explicitly instead. It takes precedence over default discovery and `COMPOSE_FILE`; no override file is added automatically. The path is relative to the current directory unless absolute. The option may appear before the `dco` command or among its options. For `exec`, place it before the service selector so `-c` in a container command such as `sh -c` passes through unchanged.
