# Live verification

`scripts/live-verify.mjs` starts an MCP server over stdio and checks it against a real
OmniFocus database. It exists to answer "does this build behave on real data?" before a
consumer is pointed at it. The unit tests run against stubs and cannot answer that.

It uses a throwaway MCP config or a direct path to a built `server.js`. It never reads or
edits a real client configuration, and it never needs the `dist/` that a client is using.

## What it checks

| Group | Checks | Writes? |
|---|---|---|
| `handshake` | Server starts, `tools/list` returns the expected number of tools (default 26), every tool has an object input schema. `--snapshot` saves tool names and input schemas. | No |
| `reads` | `get_tasks` for every `source`, `filter_tasks` (default, compact, completed, dropped, subtasks, due window, no match), `get_projects`, `get_task_by_id`, `count_tasks`. The SDK client validates each response against the tool's output schema, so a payload the schema rejects fails the check. | No |
| `pagination` | Default limit of 100, `limit`, `cursor`, `hasMore`, `nextCursor`, an invalid cursor, and a full cursor walk whose total must equal `count_tasks`. | No |
| `dates` | Due dates set with `add_omnifocus_task` and `edit_item`: local time, `-08:00` and `+08:00` offsets, UTC, date-only, and clearing. | Yes |
| `writes` | `add_omnifocus_task` (name, tags), `edit_item` (`new*` params and tags), `move_task`, `batch_move_tasks`, `batch_complete_tasks`, `remove_item`. | Yes |
| `quirks` | `edit_item` moving a task between projects (by ID and by name) and `edit_item` completion: does the tool report success while nothing changed? | Yes |

Each check is a row with `pass`, `fail`, `skip` (precondition missing, for example no
custom perspective, or the data changed mid-run) or `not-run`.

## Privacy

The report contains statuses, counts and timings only. It never prints or stores task
names, IDs, notes or tags from the database, and tool error text is stripped of quoted
values before it is recorded. Reports are safe to attach to a public issue or PR.

## Running it

Build the version under test somewhere that is not a live path, then:

```bash
# Read-only checks against a built copy
node scripts/live-verify.mjs --server dist/server.js --label 2.4.0-build \
  --json /tmp/reads-new.json --snapshot /tmp/tools-new.json

# Same checks against the published package, installed in a scratch directory
mkdir /tmp/of-old && cd /tmp/of-old && npm init -y && npm install omnifocus-mcp-enhanced@2.2.0
node scripts/live-verify.mjs --server /tmp/of-old/node_modules/omnifocus-mcp-enhanced/dist/server.js \
  --label npm-2.2.0 --json /tmp/reads-old.json

# A throwaway MCP config works too (only the named server entry is used)
node scripts/live-verify.mjs --mcp-config /tmp/mcp.json --mcp-server my-server

# Side-by-side table
node scripts/live-verify.mjs --compare /tmp/reads-old.json /tmp/reads-new.json
```

Run the two versions one after the other, not at the same time, so they see the same
data. Counts can drift if OmniFocus syncs mid-run. The cursor walk detects that and
reports `skip` instead of a false failure.

### Write checks

`dates`, `writes` and `quirks` create and delete items in the real database, so they
need `--write`. Without it the harness prints the plan and reports `not-run`.

```bash
node scripts/live-verify.mjs --server dist/server.js --checks dates,writes,quirks --write
```

- Every item is named `zz-mcp-live-verify-<run id>-…`: two projects, a tag, and tasks.
- Cleanup runs in a `finally` block, then the harness searches for the run's marker and
  fails the `cleanup.verify` row if anything is left.
- The server's own log (it echoes generated scripts) is hidden by default; add
  `--server-stderr` to see it when debugging.
- If a run is killed mid-way, `--cleanup-only --write` removes everything whose name
  starts with `zz-mcp-live-verify`.
- Use a database you are happy to have briefly modified. Sync will propagate the
  temporary items and their deletion.

## Interpreting results

- A `fail` on a `reads` row with an output-schema message means the server's declared
  output schema rejected a real payload. File it against the server.
- Due-date rows compare the instant OmniFocus returns with the instant that was sent
  (offset and UTC inputs) or the local calendar date (date-only input). The machine's
  timezone offset is recorded in the report because the result depends on it.
- `quirks` rows fail when a tool reported success but a read-back shows no change.

## Results: 2.2.0 vs 2.4.0

Run on macOS against a real database of about 1,000 tasks and 90 projects, with the
machine on a fixed UTC-7 offset (no daylight-saving change). Server under test: published
npm `omnifocus-mcp-enhanced@2.2.0` against a local build of this repository at 2.4.0.
Both versions ran one after the other against the same data. Tool surface snapshots
(names and input schemas) are in [`live-verification/`](live-verification/).

Summary: 2.2.0 passes 33 of 54 checks, 2.4.0 passes 47 of 54. Every check that fails on
2.4.0 also fails on 2.2.0, so no check regressed between the two.

| Check | npm 2.2.0 | 2.4.0 build |
|---|---|---|
| **1. Handshake** | | |
| Server starts, `tools/list` returns 26 tools, all input schemas are objects | PASS | PASS |
| Tool names and input schemas | identical | identical |
| Tools declaring an output schema | 11 | 16 (adds `add_omnifocus_task`, `add_project`, `create_project_from_outline`, `duplicate_task`, `mark_projects_reviewed`) |
| **2. Output validation on real data** | | |
| `get_tasks` source `inbox`, `flagged`, `tag`, `custom`, and `inbox` with subtasks | PASS | PASS |
| `get_tasks` source `forecast` | **FAIL** | PASS |
| `filter_tasks`: default, compact, completed, dropped, with subtasks, due window | **FAIL** (all six) | PASS |
| `filter_tasks`: no match | PASS | PASS |
| `get_projects`: all, `due_for_review`, without review data | **FAIL** (all three) | PASS |
| `get_task_by_id`, with and without subtasks | PASS | PASS |
| `count_tasks`: default, flagged, overdue | PASS | PASS |
| **4. Pagination** | | |
| Default limit of 100, `hasMore` and `nextCursor` consistent | **FAIL** | PASS |
| `limit`, and a second page that does not repeat the first | **FAIL** | PASS |
| Full cursor walk: 11 pages, every task once, total equals `count_tasks` | **FAIL** | PASS |
| Invalid cursor is rejected | PASS | PASS |
| **5. Writes** (read back after each) | | |
| `add_omnifocus_task` with name, project, tags, note | PASS | PASS |
| `edit_item` `new*` params, `addTags`, `removeTags` | PASS | PASS |
| `move_task` by project name; to the inbox | PASS | PASS |
| `move_task` by project ID | **FAIL** | **FAIL** |
| `batch_move_tasks`, `batch_complete_tasks` (complete and reopen), `remove_item` | PASS | PASS |
| **6. Quirks** | | |
| `edit_item` move between projects by name | PASS | PASS |
| `edit_item` move between projects by ID | **FAIL** | **FAIL** |
| `edit_item` `newStatus: completed` | PASS | PASS |
| `edit_item` `newStatus: incomplete` on a completed task | **FAIL** | **FAIL** |
| **3. Due dates** | | |
| Local time without offset (add and edit): time of day preserved | PASS | PASS |
| Date-only (add and edit): same local date, local midnight | PASS | PASS |
| Offset `-08:00` (add and edit): instant preserved | **FAIL** (-60 min) | **FAIL** (-60 min) |
| Offset `+08:00` (add): instant preserved | **FAIL** (+900 min) | **FAIL** (+900 min) |
| UTC `Z` (add): instant preserved | **FAIL** (+420 min) | **FAIL** (+420 min) |
| Clearing a due date with an empty string | PASS | PASS |
| **Cleanup** | | |
| No marker item left in OmniFocus | PASS | PASS |

### What the results show

- **2.2.0 cannot be used for `filter_tasks`, `get_projects` or `get_tasks` forecast on
  real data.** The SDK rejects the response with "must NOT have additional properties".
  Comparing the 2.4.0 payload keys with the 2.2.0 declared schema, the rejected keys are
  `completedDate`, `createdDate` and `modifiedDate` (`filter_tasks`); `folderID`,
  `sequential`, `effectiveDueDate`, `effectiveDeferDate`, `completedByChildren` and
  `containsSingletonActions` (`get_projects`); and `isDue` (forecast). This is the case
  upstream #41 fixed; 2.4.0 passes every read. Pagination cannot be used on 2.2.0 as a
  consequence, because it goes through `filter_tasks`.
- **Pagination on 2.4.0 is consistent.** The default page is 100, `hasMore` and
  `nextCursor` agree, and a full walk returns every task exactly once and matches
  `count_tasks`.
- **Offsets and `Z` are not honoured, on both versions.** The deltas above are what you get
  if the digits of the time are applied as local time and the offset is dropped. Times
  without an offset and date-only values are correct. Send local wall-clock times without
  an offset.
- **No one-day-early shift was reproduced**, but only one timezone was tested (UTC-7).
  A machine east of UTC could behave differently.
- **Project IDs from `get_projects` are not accepted by `move_task` and `edit_item` for a
  project created moments earlier**, on both versions. They are accepted by
  `batch_move_tasks`, and by-name moves work everywhere. For that project, the ID
  `get_projects` returns was not the ID of the project's entry in the task list; for the
  existing projects that were compared read-only, the two were the same. Whether by-ID moves
  work for long-lived projects was **not** verified with a write.
- **`edit_item` cannot reopen a completed task** on either version (the error mentions an
  inbox task even though the task is in a project). `batch_complete_tasks` with
  `action: incomplete` does reopen it.
- Failures that appear on both versions are pre-existing behaviour, not regressions.

### Not verified

- Other timezones, and offset behaviour near a daylight-saving change.
- By-ID moves into a long-lived project.
- Any run that was not read-only on a database other than the one above.
