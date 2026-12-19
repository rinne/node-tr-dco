# dco

A small Docker Compose wrapper for selecting services by name or wildcard. Requires Node.js 20+ and Docker Compose on your `PATH`.

Install with `npm install -g tr-dco` or run once with `npx tr-dco ls -a`. From a checkout of [rinne/node-tr-dco](https://github.com/rinne/node-tr-dco), run `npm install` and then `./bin/dco.js --help`.

## Everyday commands

```sh
dco ls -qa                        # One service per line
dco ls -ra                        # Only running services
dco restart -na '!db*'            # Preview a restart of everything except db*
dco restart -l 'api*' worker      # Build, recreate, then follow logs
dco up web                        # Start without building
dco bounce web                    # Restart the existing container
dco sh web                        # Open a shell
dco tail 'api*'                   # Follow logs from the last 50 lines
dco log web -s 10m                # Show the last ten minutes
dco port -q web 80                # Print just the host mapping
```

## Choosing services

Every service command requires `-a` (`--all`) or at least one service spec. Quote patterns so your shell passes them to `dco`. A `*` matches zero or more characters and a `?` matches one. Use `\*`, `\?`, `\!` and `\\` for literals.

Use `!pattern` or repeat `-x` (`--exclude`) to subtract services from the selection. These commands select the same services.

```sh
dco stop -a '!postgres' '!redis*'
dco stop -a -x postgres -x 'redis*'
```

Each spec, including each exclusion, must match a service in the active configuration. Exclusions apply after combining positive matches. Add `-r` (`--running`) to keep only services with running containers. If a spec fails or the final selection is empty, the command exits with an error before printing the list or running any action.

`dco` prints the matching services once, in Compose order, with duplicates removed. Use `-q` (`--quiet`) to hide this summary and keep Compose output. With `ls -q`, you get one name per line.

## Service commands

| Command | Behavior |
| --- | --- |
| `ls` | List matching service names from the configuration. |
| `ps` | Show containers for the selected services. `-a` selects services. Compose still controls which container states appear. |
| `top` | Show running processes. |
| `pull` | Pull service images. |
| `build` | Build images. Add `-N` (`--no-cache`) to skip the build cache. |
| `restart`, `start` | Build all selected services first. On success, recreate and start them detached. A failed build leaves running containers alone. Supports `-N` and `-l` (`--logs`) to follow logs afterward. |
| `up` | Start detached without building. Compose may recreate containers if their image or configuration changed. |
| `bounce` | Restart existing containers in place without building or recreating them. |
| `stop` | Stop the selected containers. |
| `log`, `logs` | Show timestamped logs. Add `-f` (`--follow`) to follow them. |
| `tail` | Follow timestamped logs, starting with the last 50 lines per container. |
| `sh` | Open `sh` in one running service. |
| `exec` | Run a command in one running service. |
| `port` | Print the published address and port for one service's container port. |

`up`, `bounce` and the startup step of `restart` use `--no-deps` to keep the action scoped to the selection. All log output includes timestamps. On `log`, `logs` and `tail`, use `-t` (`--tail`) to set the line count and `-s` (`--since`) for a duration or timestamp.

```sh
dco build -Na
dco pull 'api*'
dco top -a
dco logs web --follow --tail=100
dco tail web -t 20 --since=1h
```

`exec`, `sh` and `port` require exactly one service after filtering. Wildcards and `-a` are fine if they resolve to one match. For `exec`, put wrapper options before the selector. An optional `--` separates the selector from the command. The rest of the command passes through unchanged.

```sh
dco exec -p debug 'worker?' sh -c 'echo ready'
dco sh 'web*'
dco port web 80
```

## Project commands

These take no service selectors.

| Command | Behavior |
| --- | --- |
| `dco config` | Print the resolved Compose configuration. |
| `dco profiles` | List available profiles. |
| `dco check` | Validate the configuration. A successful check is silent unless Compose issues warnings. |
| `dco down` | Stop and remove the project's containers and networks. |

## Preview and confirmation

Use `-v` (`--verbose`) to print each action before it runs. Use `-n` (`--dry-run`) to print the planned commands and skip all actions and prompts. Discovery still reads the configuration and `-r` still queries container status.

Use `-i` (`--interactive`) to confirm each action. Press Enter for Yes, use the arrow keys to select No, or press `y` or `n` directly. No or Ctrl-C aborts the remaining steps. With piped input, an empty line accepts Yes. A completed build stays in place if you decline the subsequent restart.

```sh
dco -n restart -l 'web*'
dco build -v 'web*'
dco restart -i -a
dco -V                            # Print the installed version
```

## Compose files and profiles

By default, `dco` uses Compose's environment settings, including `COMPOSE_FILE`, or searches the current directory and its parents for a Compose file and optional override. It passes each file explicitly with `-f`.

Use `-c <file>` or `--config=<file>` to select one file. This takes precedence over default discovery and `COMPOSE_FILE`. No override is added automatically. Relative paths start in the current directory.

Use `-p <name>` or `--profile=<name>` to enable a Compose profile. Repeat for multiple profiles. Compose includes services without profiles alongside those in enabled profiles. `dco -p` maps to Compose's `--profile` option.

```sh
dco -c compose.prod.yaml check
dco -c compose.prod.yaml restart -p debug -a
dco logs web --config=compose.prod.yaml
```
