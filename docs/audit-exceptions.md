# Audit exceptions

`npm audit --omit=dev --audit-level=high` runs in CI as a separate, non-blocking job
(see [`.github/workflows/ci.yml`](../.github/workflows/ci.yml)). This page records what it
reports that has not been fixed, and why.

Assessed on 2026-12-10 against the lockfile after a non-breaking `npm audit fix`
([#9](https://github.com/unclespeedo/omnifocus-mcp-enhanced/issues/9)). **Review by
2027-03-10**, or earlier if upstream moves to zod 4, or if zod or the MCP SDK ships a
fix that applies to zod 3.

This server runs over stdio only. It imports `StdioServerTransport` and no HTTP
transport, and nothing in `src/` or `scripts/` imports the SDK's HTTP, auth or OAuth
modules.

## Open: zod, GHSA-mrhx-c7xc-m3w5 (high)

| | |
|---|---|
| Package | `zod`, direct dependency, installed 3.25.76 |
| Advisory range | `<4.6.6` (first patched 4.6.6; there is no patched 3.x) |
| Fix | `npm audit fix --force`, which is a major bump to zod 4. Tracked in [#15](https://github.com/unclespeedo/omnifocus-mcp-enhanced/issues/15) |

**Vulnerable behavior.** The zod 4 array parser (`$ZodArray`) records a validation issue
for every failing element and has no cap and no early exit. A very large array whose
elements fail validation makes the process allocate a very large number of issue objects
and run out of memory. The advisory describes this for an array schema without a length
constraint.

**Why it applies here at all.** zod 3.25.x ships the zod 4 code under the `zod/v4`
import path, and the MCP SDK imports `zod/v4` to validate every JSON-RPC message it reads.
So the flagged parser is loaded and runs on incoming protocol messages. This server's own
tool arguments are validated with the zod 3 API (`import { z } from 'zod'`). Whether zod
3's own array parser is affected has not been verified; the advisory range is a blanket
`<4.6.6`.

**What input reaches zod.** Over stdio, the only writer to the process is the MCP client,
which here is the user's own agent. The input is JSON-RPC messages and tool arguments the
model produced. Five argument arrays carry `.max(100)` (`mark_projects_reviewed`,
`batch_remove_items`, `batch_edit_items`, `batch_move_tasks` and the tag list in
`create_project_from_outline`); the rest are unbounded. It has not been verified whether a
length limit stops zod from visiting the elements first, so the limits are not counted as
a mitigation.

**Why the risk is low.** To trigger it, the client would have to send a very large array
of invalid elements in a single message. Realistic causes are a misbehaving client or a model that was
prompt-injected into sending an oversized argument. The effect is one local server process
running out of memory and exiting, which the client can restart. There is no network
exposure, no data disclosure and no privilege boundary.

**When this reasoning stops holding.** If the server is ever exposed over HTTP, if it is
used with a client that is not the user's own, or if it is run on a shared machine as a
service, treat this as a real denial-of-service exposure and do the zod 4 migration.

## Not reachable under stdio

These are cleared by the lockfile update (installed versions no longer match the advisory
ranges) and are listed here so the reasoning is on record if one reappears.

| Package | Severity | Why it is not reachable |
|---|---|---|
| `hono`, `@hono/node-server` | moderate | Part of the SDK's HTTP server. Never loaded by a stdio server. |
| `express`'s dependencies `body-parser`, `qs`, `proxy-addr` | high / moderate / critical | Request parsing and proxy-address handling for the SDK's HTTP transports. Never loaded. |
| `ip-address` (via `express-rate-limit`) | moderate | Rate limiting for HTTP auth endpoints. Never loaded. |
| `fast-uri` (via `ajv`) | high | Used to compile JSON Schemas. The server does not resolve or fetch URIs from untrusted input. |
| `cross-spawn` | critical | Both advisories are Windows-only; this server is macOS-only. Used only by the SDK's stdio client, which `scripts/live-verify.mjs` uses to launch the server under test. |
| `@modelcontextprotocol/sdk` | high | The advisories cover HTTP transports and handlers, bearer auth, OAuth and client HTTP redirects, plus experimental tasks. None are used. |

Reachability here means "this code path is not used by this server's stdio configuration",
based on the imports above. It is an assessment, not a proof. Experimental tasks were not
tested.
