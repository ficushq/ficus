# Dependabot repair dry-run fixture

The route fixture uses the `ficushq/ficus` repository name, numeric repository
identity, and `main` base, but a disposable squad, account, Git checkout and
PostgreSQL database. GitHub responses are local fixtures. The Pi and `ntn`
inputs reproduce the lock and manifest shapes from the original bumps; the
compatibility input has a fixture CI run with a failed repository validation
step. The fixture uses the same authenticated report endpoint and routing as a
live dry run. It does not contact GitHub, run a model, or change live streams.

| Fixture PR | Policy      | Evidence         | Routed result                | Why                                                                                                            |
| ---------- | ----------- | ---------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 1241       | Static only | `ficus-pi-patch` | `existing`                   | The manifest still names the old patch; Bun pruned the obsolete lock keys. Active adoption is already linked.  |
| 1242       | Static only | `ficus-ntn-pin`  | `existing`                   | The locked development dependency moved, but the shipped setup pin did not. Queued adoption is already linked. |
| 1243       | Static only | CI               | `skipped` / `uncorroborated` | Compatibility evidence needs an audited CI rule.                                                               |
| 1243       | Audited CI  | CI               | `skipped` / `terminal`       | The historical adoption analogue already finished.                                                             |
| 1341       | Static only | `ficus-pi-patch` | `would-create`               | Fresh Pi blocker with no associated work.                                                                      |
| 1342       | Static only | `ficus-ntn-pin`  | `would-create`               | Fresh `ntn` blocker with no associated work.                                                                   |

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
