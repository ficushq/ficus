# Dependabot repair dry-run fixture

The route fixture uses the `ficushq/ficus` repository name, numeric repository
identity, and `main` base, but a disposable squad, account, Git checkout and
PostgreSQL database. Its GitHub responses are local fixtures, including the
exact-head source PR, review, workflow run and failed validation step. The
fixture uses the same authenticated report endpoint and routing as a live dry
run. It does not contact GitHub, run a model, or change live streams.

| Fixture PR | Routed result          | Why                                               |
| ---------- | ---------------------- | ------------------------------------------------- |
| 1241       | `existing`             | Legacy tracked PR on active adoption work.        |
| 1242       | `existing`             | Canonical source URL on queued adoption work.     |
| 1243       | `skipped` / `terminal` | Historical adoption analogue already finished.    |
| 1341       | `would-create`         | Fresh exact-head blocker with no associated work. |

The route test (`apps/core/src/routes/work-streams.dependabot-repair.test.ts`)
asserts that dry run created no bindings, owned worktrees, or Git checkouts. A
separate scenario exercises real transactional creation, Git worktree setup,
reviewed workflow attachment, and normal admission into a full squad's queue.
The recorded, sanitized dry-run output is `docs/wiki/dependabot-repair-dry-run.json`.

To reproduce from the repository root, claim the database capacity required by
your environment before running the fixture:

```sh
output=$(mktemp)
trap 'rm -f "$output"' EXIT
(
  cd apps/core || exit
  trap 'bun run test:db:down' EXIT
  FICUS_DEPENDABOT_DRY_RUN_OUTPUT="$output" bun run test \
    src/routes/work-streams.dependabot-repair.test.ts -t 'the Ficus dry run'
) && diff -u docs/wiki/dependabot-repair-dry-run.json "$output"
```

Deployment, operator opt-in, and live pilot checks are separate from this fixture.
