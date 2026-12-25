## Choosing a Schedule

Choose by who should do the work:

- `inbox_message` wakes an existing agent with its whole history: only for a
  follow-up that needs its context or judgment.
- `spawn_agent` starts a fresh agent for a small self-contained check or chore.
  Its prompt must stand alone: the task, what counts as something to report
  (failures included), to report it to the manager with `notify_contact`, and to
  end silently otherwise.
- `create_work_stream` is for a recurring deliverable that needs a flow, review
  or delivery, with an explicit workflow or the squad default. Do not schedule
  spawned agents to create flow work.

Change an existing schedule rather than add a duplicate. Give a recurring one an
`--expires-at` if the need ends, and test once with
`ficus schedule trigger <id>`, which replaces its next run.
