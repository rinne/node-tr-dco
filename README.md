# dco

A small Docker Compose wrapper for explicit service selection and build-first restarts. Requires Node.js 20+ and Docker Compose.

Install locally with `npm install` and run `./bin/dco.js`, or install the package globally with `npm install -g .` to use `dco` from your shell. The npm package is named `tr-dco`; its command is `dco`. The repository is [rinne/node-tr-dco](https://github.com/rinne/node-tr-dco).

```text
dco restart -a
dco restart service1 service2
dco restart 'service*'
dco restart 'service\*'
dco restart -l web
dco build -a
dco log web --follow --tail=100
```

`restart` builds all selected services in one Compose build command. Only when that succeeds does it run `docker compose up -d --no-build --no-deps --force-recreate` for them. This starts stopped services and recreates running services. `-l` follows their logs afterward. `build` only builds. `log` runs Compose logs.

Use `-a` to select every service, or give one or more service specs. Selection is mandatory. `*` matches zero or more characters, `?` matches one character, and `\*`, `\?`, and `\\` match those characters literally. Quote patterns so your shell passes them to `dco`. Each spec must match at least one service. Services run in the order reported by Compose, with duplicates removed.

Before acting, `dco` prints `Matching services: ...`. If a spec matches nothing, it exits without running the requested action.

`dco` uses Compose's environment settings to discover the project file(s), including `COMPOSE_FILE`, and passes each one explicitly with `-f` to the subsequent Compose commands. With default discovery it searches the current directory and its parents for a Compose file, including an optional override file. The Docker executable must be on `PATH`.
