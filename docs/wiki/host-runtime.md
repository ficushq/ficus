# Host sandbox runtime (`FICUS_SANDBOX_RUNTIME=host`)

No sandbox. Agent `bash`, file tools, terminals and local deployments run
directly on the machine the core runs on, as the core's unix user, with
whatever that machine has installed. Pick this for a personal machine or a
trusted single-user VM; pick docker/k8s/vm when you need isolation. See
[sandbox-runtimes.md](sandbox-runtimes.md) to compare all five runtimes.

## BigBrain on the local host

[BigBrain local connections](bigbrain.md) support Desktop's local runtime and
explicitly selected self-hosted host runtime. Both Core processes and BigBrain
must share the local account/filesystem. Desktop attached to Cloud cannot access
a vault on the Mac. Setup is one click (**Connect BigBrain on this Mac**): Core
detects BigBrain.app's `~/.local/bin/bigbrain` and the vault, runs BigBrain's own
setup and manages its bindings file. The connector still enforces the pinned
binding, private credential metadata, permission gates and bounded MCP processes, but
agent shells have the same OS access as Core: none of those checks creates
filesystem isolation. Only use this with trusted agents and data. Desktop's
`HOME_DIR` is its selected local data directory (usually `~/.ficus/desktop`),
not OS `HOME`, where BigBrain's default private credential state remains.

## Enable

Put this in `.env` and restart the api + worker (setup toolkit: `runtime.sandbox: host`):

```bash
FICUS_SANDBOX_RUNTIME=host
```

Prerequisites: `bash`, plus `tmux` on the machine if agents run local deployments. No Docker.

## Local service supervision

Fresh `bun run setup` installs use launchd on macOS and systemd user services on Linux; PM2 is still available with `--supervisor pm2`. The explicit choice is stored in registry version 3 at `~/.ficus/cli/local-server.json`, and every `ficus server start|stop|restart|status|logs|update|uninstall` command dispatches from that record rather than guessing from the host.

LaunchAgents live in `~/Library/LaunchAgents` and return at the next GUI login, but do not remain alive after logout. Linux units live in `${XDG_CONFIG_HOME:-~/.config}/systemd/user`; setup attempts unprivileged linger enablement and prints `sudo loginctl enable-linger <user>` guidance when required. Native stdout/stderr share private component logs at `~/.ficus/logs/<process>.log`, selected through the existing file system-log provider.

Never change a registered checkout in place. Run `ficus server uninstall --root <checkout>` and then `bun run setup -- --supervisor <new>`; uninstall retains the checkout, logs, data, and PostgreSQL resources.

## What agents see

| Area            | Path                                                                               |
| --------------- | ---------------------------------------------------------------------------------- |
| private dir     | `<HOME_DIR>/private/<sandboxId>` (bash starts here)                                |
| squad workspace | `squads.host_workspace_path` if set, else `<HOME_DIR>/workspaces/squads/<squadId>` |
| squad memory    | `<HOME_DIR>/memory/<squadId>`                                                      |

`HOME_DIR` defaults to `~/.ficus`. These are the same directories every other
runtime mounts into its sandbox, so nothing is copied.

## Environment

Agent shells never inherit the core's process env. At first use the core
snapshots the user's login shell (`$SHELL -l`) from an identity-only seed
(HOME, USER, SHELL, TERM, LANG, TZ, TMPDIR) and uses that as the base — so
your PATH and profile exports apply, and the core's secrets do not. `PATH`
also includes what your interactive startup file (`~/.zshrc`, `~/.bashrc`)
adds, so tools installed there are found. A change
to your profile needs a core restart. Each command also gets a `ficus` shim on
PATH (`<HOME_DIR>/host/bin`) and, for squads, `GIT_SSH_COMMAND` pointing at the
squad's ssh config plus the squad's `.ficus/.env` sourced from the storage
workspace.

Core runs `bun` in the squad's runtime for its own work (repository setup and
worktree cleanup). A Ficus Desktop install ships its own Bun outside PATH, and
Bun's installer only edits interactive shell profiles, so the login PATH often
has none. `<HOME_DIR>/host/fallback-bin` therefore holds a `bun` shim for the
Bun the core runs under and is appended to the END of PATH: a Bun you installed
yourself is found first, and this one only when there is no other.

For squads, `FICUS_SQUAD_SSH_DIR` names the squad's SSH directory, and `ssh`,
`scp`, and `rsync` on PATH are ficus shims that transparently use that config
when — and only when — every remote destination is a ficus-managed
remote-host alias and no explicit `-F`/`-e`/`--rsh` was given; anything
else is passed through to the operator's own ssh untouched (an explicit
`-e`/`--rsh` still wins over the shim's `RSYNC_RSH` by rsync's own
precedence). The shims only ever ADD the squad config and pinned
`known_hosts` — host-key checking is never weakened, and commands naming
operator destinations stay byte-identical. Aliases a squad user adds to
the _user_ section of the squad config are not auto-resolved by the shims —
`ssh -F "$FICUS_SQUAD_SSH_DIR/config" <alias>` still works for those. At
worker boot, ficus re-materializes every granted squad's SSH config once
(idempotently), so grants made before a host-mode switch keep working.

### Git author

Host shells commit with the operator's own git config, at every level: system,
global and each repository's own `[user]` section. The container runtimes'
`GIT_AUTHOR_*` / `GIT_COMMITTER_*` are deliberately not exported here, because
they outrank every config file and would replace the person's identity on
every commit.

When that config sets no `user.name` or no `user.email` (a fresh machine),
agent and `exec` shells get `GIT_CONFIG_SYSTEM` pointing at a generated
`<HOME_DIR>/host/git/identity-<hash>.gitconfig`. That file sets the author the
other runtimes would use for the squad, from the same chain
([commit author resolution](secret-store.md#commit-author-resolution)): the
squad's `githubIdentity` metadata, the `GIT_USER_*` secrets, then the
connected GitHub account's author. Only when none of those names one does it
fall back to `Ficus` / `ficus@noreply.ficus.sh`. The file then `[include]`s
the real system config, so it sits at git's lowest precedence: the real
system config, global config and a repository's own `[user]` all still win,
and only the missing half comes from the squad. Commits then succeed without
git's "Author identity unknown" error or its "configured automatically"
warning. An identity in git's own env (`GIT_AUTHOR_*` with `GIT_COMMITTER_*`,
or `EMAIL` for the email) also counts as configured. The human web terminal
never gets the generated file, since commits typed there are the person's
own. Implemented in `apps/core/src/services/sandbox/host/git-identity.ts`.

The env is built synchronously for every command while the chain reads the
database, so the resolved author is cached per squad. The agent bash tool and
the host manager's ensure and exec paths resolve it before spawning: the first
command for a squad waits for it (at most five seconds, then uses the Ficus
author until it lands), and after that the cached author is refreshed in the
background once it is a minute old. A change to the squad identity, the
secrets or the GitHub connection therefore reaches host commits within about a
minute. Files are named by their content, so a changed author gets a new file
and commands already running keep reading the old one.

Edge cases: a login env with `GIT_CONFIG_NOSYSTEM` set skips the system scope,
so nothing applies there. Whether the operator's config names an author is
checked once per login env, so an identity removed after Core starts brings
the squad author in only after a restart; an identity added later always
wins.

### Agent identity

An agent shell is one the runtime gave a scoped token. Those shells get:

| Variable              | Value                                                                      |
| --------------------- | -------------------------------------------------------------------------- |
| `FICUS_API_URL`       | This instance, `http://127.0.0.1:<PORT>` — never another one               |
| `FICUS_TOKEN`         | The agent's own scoped token                                               |
| `FICUS_AUTH_STORE`    | `<HOME_DIR>/host/cli-auth/<agentId>.json` (`anonymous.json` with no agent) |
| `FICUS_AGENT_CONTEXT` | `1`                                                                        |
| `FICUS_AGENT_ID`      | That agent's id, passed by the runner (not guessed from the sandbox id)    |

Shells the runtime does NOT give a token — web terminals, `exec`, anything the
sandbox manager spawns — are operator-driven: they keep your
`~/.ficus/cli/auth.json`. Host web terminals use a Ficus-managed Bash bootstrap:
normal Bash login profiles run first, then Ficus restores the shim and integration
wrapper PATH without granting an agent identity. The bootstrap is stored in
`<HOME_DIR>/host/terminals/`, never in your profiles or workspace override repo.
Provider CLI wrappers pass through to your own login with a one-line stderr note.
See [Integration command execution](integration-execution.md) for the contract.

What is actually enforced for an agent shell:

- **The identity is re-asserted after the squad `.ficus/.env` is sourced.** That
  file is sourced INSIDE the shell, after the process env exists, so it used to
  win. The preamble now snapshots the injected values into shell-local names
  BEFORE the source line, sources the file, then exports the identity from the
  snapshots. The values travel in the process env (under `FICUS_IDENTITY_*`
  names), never in the command string, which is world-readable argv.
- **The snapshot names are generated per command** (`__ficus_<random>_url`, …),
  so a squad env cannot name them in advance — neither the real names, nor the
  `FICUS_IDENTITY_*` aliases, nor the snapshots themselves can be reached by a
  variable someone left in a squad env.
- **Identity names the shell was not given are unset** after sourcing, so a
  stale squad env cannot hand a credential to a shell that has none. That
  includes `FICUS_PASSWORD`, which an agent shell is never given: the CLI accepts
  it as a human credential, so an operator's own shell profile — or a squad env
  written before these keys were reserved — would otherwise hand the instance
  password to every agent.
- **The shim directory is re-prepended to `PATH`** after the squad env is
  applied. Squad-env PATH additions are honoured — `PATH=$PATH:/opt/toolchain`
  is a supported thing to write — but they cannot displace `ficus`, which always
  resolves to `<HOME_DIR>/host/bin/ficus`. Assigned integration wrappers are also
  prepended after sourcing the environment.
- **Reserved keys are rejected at write time** — see
  [Reserved squad env keys](#reserved-squad-env-keys) — and cannot override the injected identity. Integration credentials are never
  rendered into sandbox files.
- **A per-agent CLI auth store.** Host agents run as your unix user with your
  `$HOME`, so without `FICUS_AUTH_STORE` the `ficus` CLI falls back to
  `~/.ficus/cli/auth.json` — YOUR login, against whatever instance you last
  logged into. Each agent gets its own store path instead; the file is not
  created, and a missing store reads as empty. With `FICUS_AGENT_CONTEXT=1` the
  CLI resolves the API URL and credential from the env ONLY: no auth store, no
  `.env` fallback, and `--backend` is refused. A missing `FICUS_API_URL`/
  `FICUS_TOKEN` is an error when a command needs the credential — never a fall
  back to a human login — while `ficus whoami` and `ficus auth status` still report
  which variable is missing.

Run `ficus whoami` in any shell to see which instance it talks to and as whom.

**Standing limits.** The above closes the ACCIDENT: no squad env variable, no
stale generated value can reach an agent's identity or its `ficus`
by mistake. It is not a security boundary, and host mode does not have one:

- `.ficus/.env` is executed as shell, not parsed. A squad env written
  specifically to defeat the preamble is still shell code running in the
  agent's own shell.
- There is no isolation on host at all. An agent that deliberately reads
  `~/.ficus/cli/auth.json` (or the password file, or your gh token) can act as
  you no matter what the preamble does.

Use docker/k8s/vm when the deliberate case must be covered too.

### Reserved squad env keys

A squad env (`ficus squad-env set`, or the squad's Environment settings) may not
assign `FICUS_TOKEN`, `FICUS_API_URL`, `FICUS_PASSWORD`, `FICUS_AUTH_STORE`,
`FICUS_AGENT_CONTEXT`, `FICUS_AGENT_ID`, or the `FICUS_IDENTITY_API_URL`,
`FICUS_IDENTITY_TOKEN`, `FICUS_IDENTITY_AUTH_STORE` and `FICUS_IDENTITY_AGENT_ID`
aliases: the agent's identity is injected by ficus, and setting it there would
make every agent in the squad act as a different identity. Writes naming one
are rejected with a 400 naming the key and the reason. Integration credentials
are obtained only through per-command exec, not generated environment files.

`PATH` is deliberately NOT reserved — adding to it is a legitimate squad env —
because the shim re-prepend above already keeps `ficus` pointing at ficus's own CLI.

Values stored before this rule are not migrated; the re-assertion above is what
stops them taking effect.

## Security model

- The login-shell snapshot runs `$SHELL -l -c`, so anything exported from the
  operator's LOGIN files (`~/.zprofile`/`~/.zlogin`/`~/.profile`, plus their
  system-wide counterparts) DOES reach agent shells. From the interactive
  startup file (`~/.zshrc`, `~/.bashrc`) only `PATH` is taken, through a second
  `$SHELL -l -i -c` snapshot: Bun, nvm, n and conda put themselves on `PATH`
  there, so agents find the tools a terminal finds, while the other exports in
  that file (often API keys) stay out. Web terminals use the managed Bash
  initialization described above. The guarantee is "no core-process secrets",
  not "no secrets".
- There is no cross-agent isolation on host: every squad agent and
  `squad_bash` run as the same unix user on one filesystem, so an agent's
  private dir (`<HOME_DIR>/private/<sandboxId>`) is readable by every other
  agent on the instance. Squad agents are mutually trusted by design; use
  docker/k8s/vm when that is not acceptable. A human-directed private file is
  not an isolation boundary on host.

## Per-squad workspace override

Choose a working directory while creating a squad in the web create modal or
onboarding flow, or pass `--host-workspace-path /abs/dir` to `ficus squad create`.
For an existing squad, use `ficus squad update <id> --host-workspace-path
/abs/dir` or the squad's Settings → Workspace section in the web UI. Updates take effect at
the squad's next sandbox start. Ficus creates the directory if missing and never
deletes it — archive-with-delete only removes the default storage directory.

## Browser tools

`browser_open` and friends work on host. There is no box to run the
`ficus-browser` service in, so the core drives a browser **already installed on
this machine** in-process, through `playwright-core` — nothing is ever
downloaded. Install one first: macOS `brew install --cask google-chrome` (or
Chrome from <https://google.com/chrome>); Debian/Ubuntu `sudo apt install
chromium`; Fedora `sudo dnf install chromium`; or point Ficus at any
Chromium-family binary with `FICUS_BROWSER_EXECUTABLE_PATH`. With none of them
present the tools answer "Browser is unavailable on this machine."

Resolution order, first hit wins:

1. `FICUS_BROWSER_EXECUTABLE_PATH` — an absolute path to the executable FILE, not
   to a bundle or directory. A leading `~` is expanded to your home directory
   before that check. On macOS that means
   `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`, not
   `/Applications/Google Chrome.app`. Anything else is ignored with a warning.
2. `FICUS_BROWSER_CHANNEL` — a Playwright channel (`chrome`, `chrome-beta`,
   `chrome-dev`, `chrome-canary`, `msedge`, `msedge-beta`, `msedge-dev`,
   `msedge-canary`, `chromium`).
3. The usual install locations: Google Chrome / Chromium / Edge / Brave under
   `/Applications` on macOS, `/usr/bin/google-chrome-stable`,
   `/usr/bin/chromium`, `/usr/bin/microsoft-edge`, … plus any
   Playwright-managed Chromium under `/opt/ficus/browser/ms-playwright` or
   `~/.cache/ms-playwright` on Linux. `/snap/bin/chromium` is skipped — snap
   confinement breaks the temporary profile Playwright hands it.

Security: the browser runs headless, as the core's unix user, on the core's
network. Chromium's own renderer sandbox stays ON (it is dropped only when the
core itself runs as root, which Chrome refuses to start under) — it is the one
isolation boundary between a hostile page and this machine. The browser
process only inherits a narrow allowlisted environment (display/locale
basics plus `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` and their lowercase forms)
so a core running behind a proxy keeps browser egress; every other env var,
including secrets, is stripped.

On host the browser is NOT subject to the machine-host SSRF blocklist: it can
reach `localhost`/loopback, link-local (incl. cloud-metadata addresses) and
private LAN addresses exactly like the agent's `bash` can on this machine. That
blocklist exists on machine hosts because there `ficus-browser` is a shared
service whose network reach exceeds the calling box's; here it is your own
machine and your own network, so the guard would protect nothing while breaking
the main reason to browse from host — screenshotting the agent's own local
deployment, including Ficus's own `http://localhost:<port>/api/app/<id>/…`
proxied URLs. Non-`http(s)` URLs (`file://`, …) are still refused.

Each agent gets its own browser context, so cookies, storage and logins are not
shared between agents — but they are not isolated from each other beyond that
(same as everything else on host). Set `FICUS_BROWSER_MEMORY_HIGH_MB` to change
the page budget (default: a quarter of this machine's RAM, capped at 4 GB,
~256 MB per page — the core and your desktop share this RAM).

## Workspace memory watch

`squad.memoryConfig.workspacePaths` works on host exactly like on the
container runtimes. The core watches the squad's workspace (the override
directory when one is set, else `<HOME_DIR>/workspaces/squads/<squadId>`) and
feeds file changes into the same memory ingest path the sandbox-callback
route uses, so edits produce identical memory events.

Differences from containers, both because there is no container filesystem
boundary:

- One watcher per squad per machine. Core runs as two processes (api +
  worker); whichever ensures the squad first wins a lock file under
  `<HOME_DIR>/watch-locks/` and watches — the other defers. The lock is a
  kernel flock, so it is released when the owning process dies, never stale.
- Include/exclude globs must stay inside the workspace: patterns containing
  `..` segments are rejected. Symlinked files are skipped on live events.

Stopping the squad sandbox or disabling `memoryConfig` stops the watcher;
member-agent sandboxes never do.

## Not available on host

- devbox / managed toolchains (a configured squad toolchain is ignored with a warning)
- container log streaming

Local deployments need `tmux` on the machine.
