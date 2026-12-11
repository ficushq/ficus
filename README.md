<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/ficus-mark-dark.svg" />
  <img src="brand/ficus-mark.svg" alt="" width="88" height="88" />
</picture>

# Ficus

**A workspace for teams of AI agents.**

[Documentation](https://docs.ficus.sh) · [Quick start](#quick-start) · [Self-hosting](docs/wiki/setup.md) · [Mobile app](https://ficus.sh/mobile/) · [Ficus Cloud](https://ficus.sh) · [Contributing](CONTRIBUTING.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/readme/feed-dark.webp" />
  <img src=".github/readme/feed-light.webp" alt="The Ficus Feed. Two items need you: a question from a squad's manager and a work stream ready for review. Below them, five work streams are in progress." width="100%" />
</picture>

Give a squad a goal. Its manager coordinates specialized agents, tracks work,
and brings you in for decisions and review. Follow the conversation, steer a
running agent, or let the squad continue while you're away.

Ficus is open source and runs where you choose: your Mac, a Linux server,
Kubernetes, or [Ficus Cloud](https://ficus.sh). It uses the model accounts you
already have, and you decide how isolated agents are from the machine they run
on.

## Quick start

### Mac app

**[Download Ficus Desktop for Mac](https://ficus.sh/download/desktop/macos)** (Apple Silicon)

Ficus Desktop is a pre-packaged wrapper around the Core in this repository, with
its own database and runtime built in, so there is no Docker or Node.js to
install. Agents run as your macOS user.
[`ficus desktop verify`](docs/wiki/desktop.md#verifying-the-bundled-core) checks
that the Core inside the app is the public, attested build.

### Terminal

On macOS, Linux, or Windows with WSL 2:

```bash
curl -fsSL https://ficus.sh/cli/setup.sh | bash
```

You'll need Node.js 24 LTS (22.19 or newer), `curl`, `git`, and Docker running
for the default PostgreSQL database. Setup ([read the script](scripts/setup.sh))
installs the CLI and Bun if needed, asks where agents should run, shows its
plan, then builds and starts your instance. The first run can take several
minutes.

<details>
<summary>Other installation options</summary>

**From source**

```bash
git clone --recurse-submodules https://github.com/ficushq/ficus.git
cd ficus
bun install
bun run setup
```

**On a server or cluster:** the [setup toolkit](scripts/setup/README.md) takes
a fresh Ubuntu host to a running instance, and the
[Kubernetes guide](docs/wiki/k8s/deployment.md) covers cluster deployments.

**CLI only**, for an instance running elsewhere:

```bash
curl -fsSL https://ficus.sh/cli/install.sh | bash
```

The CLI is installed to `~/.ficus/bin`. See [CLI setup](docs/wiki/cli/README.md)
for authentication and usage.

**Operate Ficus from an AI coding agent:** the CLI bundles the
[Ficus operator skill](external/skills/ficus/SKILL.md). Install it for your agent with

```bash
ficus skill install ficus --agent claude-code --global   # or --agent pi | codex
```

</details>

### First steps

Create your admin account, in the app or at the URL that setup prints, then
follow the onboarding flow. It walks you through connecting an AI provider and
creating your first squad, with optional steps for GitHub, a chat channel, and
the mobile app.

The [first-task guide](https://docs.ficus.sh/start/first-task/) walks through a
first piece of work. The [setup guide](docs/wiki/setup.md#local-setup) covers
runtime choices, headless installation, and troubleshooting. If you'd rather not
host it yourself, [Ficus Cloud](https://ficus.sh) runs it for you.

### Mobile app

Get Ficus for iPhone and iPad on the
[App Store](https://apps.apple.com/app/ficus-mobile/id6817527183); Google Play
is coming soon. The onboarding flow shows how to connect it to your instance, so
you can follow work and answer from your phone. Push notifications for
self-hosted servers [need Ficus Pro](https://docs.ficus.sh/connect/mobile/).

## How it works

1. **Give a squad a goal.** Talk it through with the squad's manager, which
   plans the work and hands it to specialized agents such as an architect, an
   engineer, and a reviewer.

   <picture>
     <source media="(prefers-color-scheme: dark)" srcset=".github/readme/squad-chat-dark.webp" />
     <img src=".github/readme/squad-chat-light.webp" alt="A squad's Chats page: a conversation with the squad's manager, with the squad's architect and engineers listed beside it." width="100%" />
   </picture>

2. **Let it run.** Each piece of work is a work stream with its own agents and
   steps. Follow it in the Feed, or open any agent's conversation to steer it.
3. **Decide when it counts.** Questions and reviews wait for you under **Needs
   you**. For a review, the agent prepares a decision brief, and you approve it
   or send it back with notes.

   <picture>
     <source media="(prefers-color-scheme: dark)" srcset=".github/readme/review-dark.webp" />
     <img src=".github/readme/review-light.webp" alt="A review: the agent's decision brief with what you're approving, why, its risks and attached files, beside Approve and Request changes buttons." width="100%" />
   </picture>

## What you can do

- **Delegate ongoing work.** Squads organize tasks into work streams with
  dependencies, handoffs, and review. Schedules keep recurring work moving.
- **Stay involved when it matters.** The Feed collects the questions and reviews
  that need you, and notifications tell you when something is waiting. Answer
  from the web app, the Mac app, your phone, or the CLI.
- **Take it with you.** The [mobile app](#mobile-app) puts your Feed, squads,
  and chats on your phone, with push notifications when something needs you.
- **Use the models you already have.** Use a Claude plan through Claude Code or
  a ChatGPT plan, add API keys for Anthropic, OpenAI, Google, OpenRouter, and
  others, or point Ficus at any OpenAI-compatible endpoint.
- **Choose where agents run.** Run agents directly on the host, in Docker, on
  VM hosts, or in Kubernetes. [Sandbox runtimes](docs/wiki/sandbox-runtimes.md)
  compares the isolation each one gives you.
- **Keep shared knowledge.** Squads retain file-based memory with keyword and
  vector search, so useful context survives individual conversations.
- **Connect your tools.** Work with GitHub, Linear, Slack, Discord, Telegram,
  browser tools, webhooks, and app previews. The CLI and REST API support
  scripted workflows.
- **Collaborate across people and instances.** Multi-user permissions control
  access; AMTP connects agents across Ficus instances and other compatible nodes.

Explore the [user guides](https://docs.ficus.sh) or the
[technical documentation](docs/wiki/README.md) for the full feature set.

## Developing Ficus

Ficus is built with **Bun, TypeScript, Hono, and React**. This repository
includes the server, worker, web app, CLI, sandbox runtimes, and shared client
libraries. The API and worker run as separate processes; agents use the same CLI
and APIs available to people.

- [Development guide](docs/wiki/development.md): run from source, test changes, and work on the codebase.
- [Architecture](docs/wiki/README.md): packages, core concepts, and runtime behavior.
- [Sandbox runtimes](docs/wiki/sandbox-runtimes.md): execution and isolation options.
- [CLI reference](docs/wiki/cli/README.md): operate and automate your instance.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md) before opening
a pull request. The **CLA Check** guides contributors through the
[Contributor License Agreement](CLA.md) signing process.

## License

Ficus is licensed under [AGPL-3.0-only](LICENSE). Contributors retain their
copyright; the [CLA](CLA.md) grants Intentional Design LLC permission to offer
contributions under additional licenses, including commercial licenses.

Copyright (C) 2026 Intentional Design LLC
