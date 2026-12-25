# Pinning this MCP server

This fork is consumed from a local build at an annotated fork tag, in a dedicated
checkout. It is not consumed from npm.

## Decision

Pin to a **local build at a fork tag** (option B below).

| Option | Pin | Verdict |
|---|---|---|
| A | `npx -y omnifocus-mcp-enhanced@2.2.0` | **Not viable.** Immutable, but on real data the SDK rejects 2.2.0 output on `filter_tasks`, `get_projects` and `get_tasks` forecast ("must NOT have additional properties"). Pagination goes through `filter_tasks`, so it is unusable too. |
| B | `node <pinned-dir>/dist/server.js` at a fork tag | **Chosen.** Gets 2.4.0 plus any fork patches. Rollback is a path swap. Needs a manual build on each machine. |
| C | `npx github:...#tag` | **Not viable.** `dist/` is not committed and there is no `prepare` script, so nothing is built on install. |
| D | Publish a scoped fork package to npm | A real pin, but needs an npm publish. Not done without explicit owner approval. |

### Evidence

From [`live-verification.md`](live-verification.md): a real database of about 1,000 tasks
and 90 projects, published 2.2.0 against a local 2.4.0 build, run one after the other, in
one timezone (UTC-7).

- 2.2.0 passes 33 of 54 checks. 2.4.0 passes 47 of 54.
- Every check that fails on 2.4.0 also fails on 2.2.0, so there are no regressions.
- 2.4.0 passes every read tool. A full cursor walk returned every task once and matched
  `count_tasks`.
- npm `latest` is 2.2.0 (published from `965fd9b`). Upstream `main` is 2.4.0 with no
  further npm release.

Known gaps [#11](https://github.com/unclespeedo/omnifocus-mcp-enhanced/issues/11),
[#12](https://github.com/unclespeedo/omnifocus-mcp-enhanced/issues/12) and
[#13](https://github.com/unclespeedo/omnifocus-mcp-enhanced/issues/13) behave identically
on 2.2.0 and 2.4.0. They apply to either pin and do not affect the choice.

CI used to be red because an `npm audit` failure
([#9](https://github.com/unclespeedo/omnifocus-mcp-enhanced/issues/9)) skipped
`npm test`. Tests now run on their own, and the audit is a separate non-blocking job
with its one remaining advisory recorded in [`audit-exceptions.md`](audit-exceptions.md).
The justification for a pin is still the `npm test` run plus the results table in
[`live-verification.md`](live-verification.md).

## Current pin

| | |
|---|---|
| Tag | `gtd-mcp-2.4.0-2` (annotated, pushed to this fork) |
| Commit | `41cc8ba5d4448b81553277563b0daa03a920ba74` |

It adds one fix to `gtd-mcp-2.4.0-1`: `edit_item` can drop a task, and refuses edits it
used to skip silently
([#20](https://github.com/unclespeedo/omnifocus-mcp-enhanced/pull/20)).
On the pinned commit, `npm test` passed 461 of 461, the tool names and input schemas are
identical to the recorded 2.4.0 snapshot (26 tools), and the `handshake` and `pagination`
live checks passed 8 of 8. The `reads` group has not passed on this tag: it was left out
at install because its custom-perspective check switches the OmniFocus window, and a later
attempt on a heavily loaded machine timed out (`-1` timed out the same way). Two real
tasks were dropped with `edit_item` and read back as dropped. The other write checks were
not re-run.

Superseded:

- `gtd-mcp-2.4.0-1` (commit `88fa137`): the read-only live checks (`handshake`, `reads`,
  `pagination`) passed 29 of 29 and `npm test` passed 451 of 451. Write checks were not
  re-run.
- `gtd-mcp-2.4.0` (commit `fdd39a4`): the same source as `-1`, but the older lockfile that
  `npm audit` flags ([#9](https://github.com/unclespeedo/omnifocus-mcp-enhanced/issues/9)).
  The results table in [`live-verification.md`](live-verification.md) was recorded on this
  source.

## Tag naming

```
gtd-mcp-<upstream version>[-<n>]
```

Examples: `gtd-mcp-2.4.0`, then `gtd-mcp-2.4.0-1` for the first fork-only fix on top of
2.4.0, and `gtd-mcp-2.4.0-2` for the next.

- Tags are **annotated** (`git tag -a`). Never move or re-push a tag. A fix means a new
  tag with the next `-<n>`.
- The `gtd-mcp-` prefix keeps these tags from colliding with upstream `vX.Y.Z` tags on a
  future fetch.
- `package.json` reports the same version (for example `2.4.0`) for `gtd-mcp-2.4.0` and
  every `gtd-mcp-2.4.0-<n>`, so the server's reported version cannot tell them apart. Record the
  commit SHA next to the tag, and verify the checkout with:

  ```bash
  git -C <pinned-dir> describe --exact-match   # must print the pinned tag
  git -C <pinned-dir> rev-parse HEAD           # must equal the recorded SHA
  ```

- Push tags to the fork only. This repository's `origin` remote is upstream and should
  have its push URL disabled: `git remote set-url --push origin DISABLED`.

## Requirements

- Node 22 or newer. Source: `"engines": { "node": ">=22.0.0" }` in `package.json`.
  CI runs Node 22 (`.github/workflows/ci.yml`) on `macos-latest`, with no matrix.
  Node 22 is the tested minimum, not a long-term recommendation: it reaches end of life
  on 2027-04-30. The build, the unit tests and the live checks were run on Node 22.24.0
  and on Node 26, with the same results. Other versions are expected to work but have not
  been checked.
- macOS with OmniFocus (see `os` in `package.json`).

Node bundles its own timezone data, which can be older than the system's. If the two
disagree about a zone's current offset, the server's JavaScript date handling and
OmniFocus can differ. The due-date checks gave identical results on Node 22 and Node 26
for the same machine, but only in one zone (see [`live-verification.md`](live-verification.md)).

## Setting up a pinned checkout

Use a directory that is separate from your development checkout. A build deletes `dist/`
and a branch switch changes `src/`, so a client should never be pointed at a working
checkout.

```bash
git clone https://github.com/unclespeedo/omnifocus-mcp-enhanced.git <pinned-dir>
cd <pinned-dir>
git checkout gtd-mcp-2.4.0-2
git describe --exact-match        # prints gtd-mcp-2.4.0-2
npm ci && npm run build
```

Or, from an existing clone, a worktree at the tag:

```bash
git fetch --tags fork
git worktree add --detach <pinned-dir> gtd-mcp-2.4.0-2
cd <pinned-dir> && npm ci && npm run build
```

Build once. Do not rebuild, pull or switch branches in the pinned directory.

### Client config entry

```json
{
  "mcpServers": {
    "omnifocus-enhanced": {
      "command": "node",
      "args": ["<pinned-dir>/dist/server.js"]
    }
  }
}
```

Or with Claude Code:

```bash
claude mcp add --scope user omnifocus-enhanced -- node "<pinned-dir>/dist/server.js"
```

Use an absolute path. Keep the real path in the consuming repository's own notes, not in
public documentation.

## Upgrading and rolling back

Never rebuild a pinned directory in place.

1. Create a new directory at the new tag (for example `<pinned-dir-2.4.0-2>`), then
   `npm ci && npm run build`.
2. Check `git describe --exact-match` and the SHA.
3. Change the path in the client config and restart the client.
4. Keep the old directory until the new pin has proven itself.

To roll back, change the path in the client config back to the old directory and restart.

Before adopting a new tag, run the live harness against its build
([`live-verification.md`](live-verification.md)). The read-only groups are enough to
confirm that a fresh build at a tag starts and answers correctly:

```bash
node scripts/live-verify.mjs --server <pinned-dir>/dist/server.js \
  --checks handshake,reads,pagination
```

This procedure (checkout at a tag, `git describe --exact-match`, SHA check, build, live
read checks) was first exercised on a local, unpushed tag
([#14](https://github.com/unclespeedo/omnifocus-mcp-enhanced/pull/14)). Claude Code now
runs the current pin from its real configuration. Every `outputSchema` and input schema
declares JSON Schema draft-07; Claude Code loads them, and it is not verified which other
clients do (see
[#15](https://github.com/unclespeedo/omnifocus-mcp-enhanced/issues/15)).

## Upstream npm releases

Upstream has not published 2.3.0 or 2.4.0 to npm. If it does, option A can be
reconsidered, since a published version is an immutable pin that needs no local build.
Whether to ask upstream about this is a separate decision and nothing has been opened.
