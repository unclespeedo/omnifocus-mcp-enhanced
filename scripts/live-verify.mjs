#!/usr/bin/env node
// Live verification harness: drives a real MCP server over stdio against a
// real OmniFocus database. See docs/live-verification.md.
//
// Read checks are safe. Write checks (due dates, writes, quirks) create
// disposable items named with a unique marker, remove them in a `finally`
// block, and then verify nothing with the marker is left. They only run with
// --write; without it the harness prints the plan and touches nothing.
//
// The report holds counts, statuses and timings only: never task names, IDs,
// notes or tags from the database.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  ALL_TASK_STATUSES,
  DUE_CASES,
  MARKER_PREFIX,
  compareReports,
  diffToolSurface,
  evaluateDue,
  isMarkerName,
  makeMarker,
  makeRow,
  parsePerspectiveNames,
  redactError,
  snapshotTools,
  summarize,
  toMarkdown,
} from './live-verify-lib.mjs';

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    server: { type: 'string' },
    'mcp-config': { type: 'string' },
    'mcp-server': { type: 'string' },
    label: { type: 'string' },
    checks: { type: 'string', default: 'handshake,reads,pagination' },
    write: { type: 'boolean', default: false },
    'cleanup-only': { type: 'boolean', default: false },
    json: { type: 'string' },
    snapshot: { type: 'string' },
    'expect-tools': { type: 'string', default: '26' },
    'max-pages': { type: 'string', default: '20' },
    'call-timeout': { type: 'string', default: '180000' },
    'server-stderr': { type: 'boolean', default: false },
    compare: { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
});

const USAGE = `Usage:
  node scripts/live-verify.mjs --server <path/to/server.js> [--label NAME] [--checks LIST]
  node scripts/live-verify.mjs --mcp-config <file> --mcp-server <name> [...]
  node scripts/live-verify.mjs --compare <report-a.json> <report-b.json>
  node scripts/live-verify.mjs --cleanup-only --write --server <path>

Checks (comma separated): handshake, reads, pagination, dates, writes, quirks
  dates, writes and quirks create disposable items and need --write.
Options: --server-stderr (show the server's own log), --json FILE (report), --snapshot FILE (tool names + input schemas),
  --expect-tools N (default 26), --max-pages N (default 20)`;

if (opts.help) {
  console.log(USAGE);
  process.exit(0);
}

if (opts.compare) {
  const [a, b] = positionals.map(path => JSON.parse(readFileSync(path, 'utf8')));
  if (!a || !b) {
    console.error(USAGE);
    process.exit(2);
  }
  const { markdown, changed } = compareReports(a, b);
  console.log(markdown);
  console.log(`\nRows whose status differs: ${changed.length ? changed.join(', ') : 'none'}`);
  if (a.tools && b.tools) {
    const diff = diffToolSurface(a.tools, b.tools);
    console.log(`\nTool surface (${a.label} vs ${b.label}): ${JSON.stringify(diff)}`);
  }
  process.exit(0);
}

const CALL_TIMEOUT = Number(opts['call-timeout']);
const MAX_PAGES = Number(opts['max-pages']);
const checks = new Set(opts.checks.split(',').map(part => part.trim()).filter(Boolean));
const WRITE_CHECKS = ['dates', 'writes', 'quirks'].filter(name => checks.has(name));

let transportParams;
if (opts['mcp-config']) {
  const config = JSON.parse(readFileSync(opts['mcp-config'], 'utf8'));
  const entry = config.mcpServers?.[opts['mcp-server']];
  if (!entry) {
    console.error(`No mcpServers.${opts['mcp-server']} in the config`);
    process.exit(2);
  }
  transportParams = { command: entry.command, args: entry.args ?? [], env: entry.env, cwd: entry.cwd };
} else if (opts.server) {
  transportParams = { command: process.execPath, args: [opts.server] };
} else {
  console.error(USAGE);
  process.exit(2);
}

// The server logs generated scripts to stderr, which can include real data.
const serverStderr = opts['server-stderr'] ? 'inherit' : 'ignore';
const log = message => process.stderr.write(`${message}\n`);
const rows = [];
const sample = {};

const client = new Client({ name: 'omnifocus-live-verify', version: '1.0.0' });
const transport = new StdioClientTransport({ ...transportParams, stderr: serverStderr });

// `loose` skips the SDK's output-schema validation. It is only used by the
// harness's own read-back and cleanup lookups, so that a version whose read
// schema rejects real payloads can still be cleaned up and compared on writes.
async function call(name, args = {}, { loose = false } = {}) {
  const startedAt = performance.now();
  try {
    const result = loose
      ? await client.request(
          { method: 'tools/call', params: { name, arguments: args } },
          CallToolResultSchema,
          { timeout: CALL_TIMEOUT },
        )
      : await client.callTool({ name, arguments: args }, undefined, { timeout: CALL_TIMEOUT });
    const text = (result.content ?? []).map(part => part.text ?? '').join('\n');
    return {
      ok: !result.isError,
      sc: result.structuredContent,
      text,
      error: result.isError ? redactError(text) : undefined,
      ms: performance.now() - startedAt,
    };
  } catch (error) {
    return { ok: false, threw: true, error: redactError(error.message), ms: performance.now() - startedAt };
  }
}

async function run(group, id, fn) {
  const startedAt = performance.now();
  let row;
  try {
    const out = (await fn()) ?? {};
    row = makeRow(group, id, out.status ?? 'pass', out.detail ?? '', Math.round(performance.now() - startedAt));
  } catch (error) {
    row = makeRow(group, id, 'fail', redactError(error.message), Math.round(performance.now() - startedAt));
  }
  rows.push(row);
  log(`  [${row.status}] ${id}${row.detail ? ` — ${row.detail}` : ''}`);
  return row;
}

function must(condition, message) {
  if (!condition) throw new Error(message);
}

function mustOk(res, label) {
  must(res.ok, `${label}: ${res.threw ? 'rejected' : 'tool error'}: ${res.error}`);
  return res;
}

const tagNames = task => (task.tags ?? []).map(tag => (typeof tag === 'string' ? tag : tag?.name)).filter(Boolean);

// ---------------------------------------------------------------- handshake
let tools = [];
async function handshake() {
  await run('handshake', 'handshake.start', async () => {
    await client.connect(transport);
    const info = client.getServerVersion();
    sample.serverVersion = info?.version ?? 'unknown';
    sample.serverName = info?.name ?? 'unknown';
    return { detail: `${sample.serverName} ${sample.serverVersion}` };
  });
  if (!sample.serverVersion) return false;
  const listed = await client.listTools();
  tools = listed.tools;
  const expected = Number(opts['expect-tools']);
  await run('handshake', 'handshake.tool-count', async () => {
    must(tools.length === expected, `expected ${expected} tools, got ${tools.length}`);
    return { detail: `${tools.length} tools` };
  });
  await run('handshake', 'handshake.schemas', async () => {
    const missing = tools.filter(tool => tool.inputSchema?.type !== 'object').map(tool => tool.name);
    must(missing.length === 0, `tools without object input schema: ${missing.join(', ')}`);
    const withOutput = tools.filter(tool => tool.outputSchema).length;
    return { detail: `${tools.length} input schemas, ${withOutput} output schemas` };
  });
  return true;
}

// -------------------------------------------------------------------- reads
function checkTaskList(res, source) {
  mustOk(res, source);
  must(res.sc, 'no structuredContent');
  must(res.sc.source === source, `source echoed as ${res.sc.source}`);
  must(res.sc.count === res.sc.tasks.length, `count ${res.sc.count} != tasks ${res.sc.tasks.length}`);
  return `n=${res.sc.count}`;
}

async function reads() {
  const group = 'reads';
  for (const source of ['inbox', 'flagged', 'forecast']) {
    await run(group, `get_tasks.${source}`, async () => {
      const res = await call('get_tasks', { source });
      const detail = checkTaskList(res, source);
      // Sample from get_tasks (not filter_tasks) so a failure in one tool does not hide the others.
      if (res.ok && res.sc) {
        sample.taskId ??= res.sc.tasks[0]?.id;
        sample.tagName ??= res.sc.tasks.flatMap(tagNames)[0];
      }
      if (source === 'forecast') must(Array.isArray(res.sc.groups), 'forecast has no groups');
      return { detail };
    });
  }
  await run(group, 'filter_tasks.default', async () => {
    const res = mustOk(await call('filter_tasks'), 'filter_tasks');
    must(res.sc, 'no structuredContent');
    return { detail: `page=${res.sc.tasks.length} total=${res.sc.totalCount}` };
  });
  await run(group, 'filter_tasks.compact', async () => {
    const res = mustOk(await call('filter_tasks', { outputMode: 'compact', limit: 25 }), 'filter_tasks');
    return { detail: `page=${res.sc.tasks.length}` };
  });
  await run(group, 'filter_tasks.completed', async () => {
    const res = mustOk(await call('filter_tasks', { taskStatus: ['Completed'], limit: 25 }), 'filter_tasks');
    return { detail: `page=${res.sc.tasks.length}` };
  });
  await run(group, 'filter_tasks.dropped', async () => {
    const res = mustOk(await call('filter_tasks', { taskStatus: ['Dropped'], limit: 25 }), 'filter_tasks');
    return { detail: `page=${res.sc.tasks.length}` };
  });
  await run(group, 'filter_tasks.subtasks', async () => {
    const res = mustOk(await call('filter_tasks', { showSubtasks: true, limit: 25 }), 'filter_tasks');
    return { detail: `page=${res.sc.tasks.length}` };
  });
  await run(group, 'filter_tasks.due-window', async () => {
    const res = mustOk(await call('filter_tasks', { dueAfter: '2000-01-01', dueBefore: '2100-01-01', limit: 25 }), 'filter_tasks');
    return { detail: `page=${res.sc.tasks.length}` };
  });
  await run(group, 'filter_tasks.no-match', async () => {
    const res = mustOk(await call('filter_tasks', { searchText: `${MARKER_PREFIX}-no-such-task` }), 'filter_tasks');
    must(res.sc.tasks.length === 0 && res.sc.hasMore === false, 'expected an empty final page');
    must(res.sc.nextCursor == null, 'nextCursor should be null on an empty page');
    return { detail: 'empty page, hasMore=false' };
  });

  await run(group, 'get_tasks.inbox-subtasks', async () => ({
    detail: checkTaskList(await call('get_tasks', { source: 'inbox', showSubtasks: true }), 'inbox'),
  }));
  await run(group, 'get_tasks.tag', async () => {
    if (!sample.tagName) return { status: 'skip', detail: 'no tagged task in sample' };
    const res = await call('get_tasks', { source: 'tag', tagName: sample.tagName, exactMatch: true });
    return { detail: checkTaskList(res, 'tag') };
  });
  await run(group, 'get_tasks.custom', async () => {
    const list = mustOk(await call('manage_perspectives', { action: 'list' }), 'manage_perspectives');
    const [name] = parsePerspectiveNames(list.text);
    if (!name) return { status: 'skip', detail: 'no custom perspective' };
    const res = await call('get_tasks', { source: 'custom', perspectiveName: name });
    return { detail: checkTaskList(res, 'custom') };
  });

  await run(group, 'get_projects.all', async () => {
    const res = mustOk(await call('get_projects'), 'get_projects');
    must(res.sc.count === res.sc.projects.length, 'count != projects');
    return { detail: `n=${res.sc.count}` };
  });
  await run(group, 'get_projects.due_for_review', async () => {
    const res = mustOk(await call('get_projects', { view: 'due_for_review' }), 'get_projects');
    return { detail: `n=${res.sc.count}` };
  });
  await run(group, 'get_projects.no-review-data', async () => {
    const res = mustOk(await call('get_projects', { includeReviewData: false }), 'get_projects');
    return { detail: `n=${res.sc.count}` };
  });

  await run(group, 'get_task_by_id', async () => {
    if (!sample.taskId) return { status: 'skip', detail: 'no task in sample' };
    const res = mustOk(await call('get_task_by_id', { taskId: sample.taskId }), 'get_task_by_id');
    must(res.text.includes(sample.taskId), 'response does not mention the requested id');
    return { detail: 'ok' };
  });
  await run(group, 'get_task_by_id.subtasks', async () => {
    if (!sample.taskId) return { status: 'skip', detail: 'no task in sample' };
    mustOk(await call('get_task_by_id', { taskId: sample.taskId, showSubtasks: true }), 'get_task_by_id');
    return { detail: 'ok' };
  });

  await run(group, 'count_tasks.default', async () => {
    const res = mustOk(await call('count_tasks'), 'count_tasks');
    const sum = Object.values(res.sc.byStatus).reduce((total, value) => total + value, 0);
    must(sum === res.sc.total, `byStatus sums to ${sum}, total ${res.sc.total}`);
    return { detail: `total=${res.sc.total}` };
  });
  await run(group, 'count_tasks.flagged', async () => {
    const res = mustOk(await call('count_tasks', { flagged: true }), 'count_tasks');
    return { detail: `total=${res.sc.total}` };
  });
  await run(group, 'count_tasks.overdue', async () => {
    const res = mustOk(await call('count_tasks', { overdue: true }), 'count_tasks');
    return { detail: `total=${res.sc.total}` };
  });
}

// --------------------------------------------------------------- pagination
async function pagination() {
  const group = 'pagination';
  await run(group, 'pagination.default-limit', async () => {
    const res = mustOk(await call('filter_tasks'), 'filter_tasks');
    const { tasks, totalCount, hasMore, nextCursor } = res.sc;
    must(tasks.length <= 100, `default page returned ${tasks.length} (> 100)`);
    must(hasMore === totalCount > tasks.length, `hasMore=${hasMore} with total ${totalCount}, page ${tasks.length}`);
    must(hasMore === (typeof nextCursor === 'string'), 'nextCursor presence disagrees with hasMore');
    return { detail: `page=${tasks.length} total=${totalCount} hasMore=${hasMore}` };
  });
  await run(group, 'pagination.limit', async () => {
    const res = mustOk(await call('filter_tasks', { limit: 5 }), 'filter_tasks');
    if (res.sc.totalCount < 6) return { status: 'skip', detail: 'fewer than 6 tasks' };
    must(res.sc.tasks.length === 5, `limit=5 returned ${res.sc.tasks.length}`);
    must(res.sc.hasMore && typeof res.sc.nextCursor === 'string', 'expected hasMore and a cursor');
    return { detail: 'limit honoured' };
  });
  await run(group, 'pagination.cursor-continues', async () => {
    const first = mustOk(await call('filter_tasks', { limit: 5 }), 'filter_tasks');
    if (!first.sc.hasMore) return { status: 'skip', detail: 'single page' };
    const second = mustOk(await call('filter_tasks', { limit: 5, cursor: first.sc.nextCursor }), 'filter_tasks');
    const seen = new Set(first.sc.tasks.map(task => task.id));
    const overlap = second.sc.tasks.filter(task => seen.has(task.id)).length;
    must(second.sc.tasks.length > 0, 'second page is empty');
    must(overlap === 0, `${overlap} task(s) repeated on page 2`);
    return { detail: `page2=${second.sc.tasks.length}, no overlap` };
  });
  await run(group, 'pagination.count-agrees', async () => {
    const before = mustOk(await call('count_tasks'), 'count_tasks').sc.total;
    const ids = new Set();
    let cursor;
    let pages = 0;
    let lastHasMore = true;
    let lastCursor = null;
    let reportedTotal = null;
    while (pages < MAX_PAGES) {
      const res = mustOk(await call('filter_tasks', cursor ? { cursor } : {}), 'filter_tasks');
      pages += 1;
      reportedTotal ??= res.sc.totalCount;
      for (const task of res.sc.tasks) {
        must(!ids.has(task.id), 'a task appeared on two pages');
        ids.add(task.id);
      }
      lastHasMore = res.sc.hasMore;
      lastCursor = res.sc.nextCursor;
      if (!res.sc.hasMore) break;
      cursor = res.sc.nextCursor;
    }
    const after = mustOk(await call('count_tasks'), 'count_tasks').sc.total;
    if (lastHasMore) return { status: 'skip', detail: `capped at ${MAX_PAGES} pages (${ids.size} of ${before})` };
    if (before !== after) return { status: 'skip', detail: `data changed during the walk (${before} -> ${after})` };
    must(lastCursor == null, 'nextCursor should be null on the last page');
    must(ids.size === before, `paged ${ids.size} tasks, count_tasks says ${before}`);
    must(reportedTotal === before, `totalCount ${reportedTotal}, count_tasks says ${before}`);
    return { detail: `${pages} pages, ${ids.size} tasks = count_tasks` };
  });
  await run(group, 'pagination.invalid-cursor', async () => {
    const res = await call('filter_tasks', { cursor: 'not-a-valid-cursor' });
    must(!res.ok, 'an invalid cursor was accepted');
    return { detail: 'rejected with an error' };
  });
}

// ------------------------------------------------------------ write fixtures
const WRITE_PLAN = [
  'create 2 disposable projects and 1 disposable tag (marker-named)',
  'add_omnifocus_task with name and tags; read back project and tags',
  'edit_item new* params (name, note, flagged, estimate, tags); read back',
  'move_task to a project, then to the inbox; read back',
  'batch_move_tasks (2 tasks) and batch_complete_tasks (complete + reopen)',
  'edit_item moving a task between projects (by ID and by name); edit_item completion',
  'due dates via add_omnifocus_task and edit_item: local time, +/- offsets, UTC, date-only, clear',
  'remove_item for tasks and projects; remove the tag; verify no marker item is left',
];

async function findTasks(prefix) {
  const res = mustOk(
    await call('filter_tasks', { searchText: prefix, taskStatus: ALL_TASK_STATUSES, limit: 100 }, { loose: true }),
    'filter_tasks',
  );
  return res.sc.tasks.filter(task => isMarkerName(task.name));
}

async function findTask(name) {
  const [task] = (await findTasks(name)).filter(item => item.name === name);
  return task;
}

async function findProjects(prefix) {
  const res = mustOk(await call('get_projects', {}, { loose: true }), 'get_projects');
  return res.sc.projects.filter(project => project.name.startsWith(prefix));
}

async function findTags(prefix) {
  const res = mustOk(await call('manage_tags', { action: 'list' }, { loose: true }), 'manage_tags');
  return res.sc.tags.filter(tag => tag.name.startsWith(prefix));
}

async function sweep(prefix) {
  const leftovers = { tasks: 0, projects: 0, tags: 0 };
  for (const task of await findTasks(prefix)) {
    await call('remove_item', { id: task.id, itemType: 'task' });
    leftovers.tasks += 1;
  }
  for (const project of await findProjects(prefix)) {
    await call('remove_item', { id: project.id, itemType: 'project' });
    leftovers.projects += 1;
  }
  for (const tag of await findTags(prefix)) {
    await call('manage_tags', { action: 'remove', id: tag.id });
    leftovers.tags += 1;
  }
  return leftovers;
}

async function verifyClean(prefix) {
  const remaining = {
    tasks: (await findTasks(prefix)).length,
    projects: (await findProjects(prefix)).length,
    tags: (await findTags(prefix)).length,
  };
  return remaining;
}

async function writeChecks() {
  const marker = makeMarker();
  const names = {
    projectA: `${marker}-project-a`,
    projectB: `${marker}-project-b`,
    tag: `${marker}-tag`,
  };
  const fx = {};
  let counter = 0;
  const taskName = label => `${marker}-${label}-${(counter += 1)}`;
  const addTask = async (args) => {
    const res = mustOk(await call('add_omnifocus_task', args), 'add_omnifocus_task');
    const task = await findTask(args.name);
    must(task, 'created task not found by name');
    if (res.sc?.taskId) must(res.sc.taskId === task.id, 'reported taskId differs from the stored ID');
    return task;
  };
  const reread = async (name) => {
    const task = await findTask(name);
    must(task, 'task not found after the operation');
    return task;
  };
  log(`\nWrite checks, marker ${marker}`);
  try {
    await run('setup', 'setup.fixtures', async () => {
      for (const name of [names.projectA, names.projectB]) {
        mustOk(await call('add_project', { name }), 'add_project');
      }
      mustOk(await call('manage_tags', { action: 'add', name: names.tag }), 'manage_tags add');
      const [projectA] = (await findProjects(names.projectA));
      const [projectB] = (await findProjects(names.projectB));
      const [tag] = await findTags(names.tag);
      must(projectA && projectB && tag, 'fixtures not found after creation');
      Object.assign(fx, { projectA, projectB, tag });
      return { detail: '2 projects, 1 tag' };
    });
    if (!fx.projectA) return marker;
    await run('setup', 'diag.project-id-consistency', async () => {
      const roots = await findTasks(marker);
      const same = (project, name) => roots.find(task => task.name === name)?.id === project.id;
      return {
        detail: `get_projects id equals the project's task-list id: A ${same(fx.projectA, names.projectA) ? 'yes' : 'no'}, B ${same(fx.projectB, names.projectB) ? 'yes' : 'no'} (informational)`,
      };
    });

    if (checks.has('writes')) {
      const state = {};
      await run('writes', 'add_omnifocus_task', async () => {
        const name = taskName('t');
        state.task = await addTask({ name, projectName: names.projectA, tags: [names.tag], note: 'created by live-verify' });
        must(state.task.projectId === fx.projectA.id, 'task is not in the requested project');
        must(tagNames(state.task).includes(names.tag), 'tag not applied');
        state.name = name;
        return { detail: 'name, project, tag applied' };
      });
      await run('writes', 'edit_item.new-params', async () => {
        must(state.task, 'no task from add step');
        const renamed = `${state.name}-edited`;
        mustOk(await call('edit_item', {
          id: state.task.id, itemType: 'task', newName: renamed, newNote: 'edited by live-verify',
          newFlagged: true, newEstimatedMinutes: 15,
        }), 'edit_item');
        const task = await reread(renamed);
        state.name = renamed;
        must(task.flagged === true, 'flagged not applied');
        must(task.estimatedMinutes === 15, 'estimate not applied');
        must(String(task.note ?? '').includes('edited'), 'note not applied');
        return { detail: 'name, note, flag, estimate applied' };
      });
      await run('writes', 'edit_item.tags', async () => {
        must(state.task, 'no task from add step');
        mustOk(await call('edit_item', { id: state.task.id, itemType: 'task', removeTags: [names.tag] }), 'edit_item');
        must(!tagNames(await reread(state.name)).includes(names.tag), 'tag not removed');
        mustOk(await call('edit_item', { id: state.task.id, itemType: 'task', addTags: [names.tag] }), 'edit_item');
        must(tagNames(await reread(state.name)).includes(names.tag), 'tag not re-added');
        return { detail: 'removeTags and addTags applied' };
      });
      await run('writes', 'move_task.project-by-id', async () => {
        must(state.task, 'no task from add step');
        mustOk(await call('move_task', { id: state.task.id, targetProjectId: fx.projectB.id }), 'move_task');
        must((await reread(state.name)).projectId === fx.projectB.id, 'task not moved to the project');
        return { detail: 'moved by project ID' };
      });
      await run('writes', 'move_task.project-by-name', async () => {
        must(state.task, 'no task from add step');
        mustOk(await call('move_task', { id: state.task.id, targetProjectName: names.projectA }), 'move_task');
        must((await reread(state.name)).projectId === fx.projectA.id, 'task not moved to the project');
        return { detail: 'moved by project name' };
      });
      await run('writes', 'move_task.inbox', async () => {
        must(state.task, 'no task from add step');
        mustOk(await call('move_task', { id: state.task.id, targetInbox: true }), 'move_task');
        must((await reread(state.name)).inInbox === true, 'task not moved to the inbox');
        return { detail: 'moved to the inbox' };
      });
      await run('writes', 'batch_move_tasks', async () => {
        const first = await addTask({ name: taskName('bm') });
        const second = await addTask({ name: taskName('bm') });
        state.batch = [first, second];
        const res = mustOk(await call('batch_move_tasks', {
          moves: [first, second].map(task => ({ taskId: task.id, projectId: fx.projectA.id })),
        }), 'batch_move_tasks');
        for (const task of state.batch) {
          must((await reread(task.name)).projectId === fx.projectA.id, 'a batch-moved task is not in the project');
        }
        return { detail: `moved ${res.sc?.movedCount ?? 2} of 2` };
      });
      await run('writes', 'batch_complete_tasks', async () => {
        must(state.batch, 'no tasks from the batch move step');
        mustOk(await call('batch_complete_tasks', {
          items: state.batch.map(task => ({ taskId: task.id, action: 'complete' })),
        }), 'batch_complete_tasks');
        for (const task of state.batch) {
          must((await reread(task.name)).taskStatus === 'Completed', 'a task is not completed');
        }
        mustOk(await call('batch_complete_tasks', {
          items: [{ taskId: state.batch[0].id, action: 'incomplete' }],
        }), 'batch_complete_tasks');
        must((await reread(state.batch[0].name)).taskStatus !== 'Completed', 'task not reopened');
        return { detail: 'complete and reopen applied' };
      });
      await run('writes', 'remove_item', async () => {
        must(state.batch, 'no tasks from the batch move step');
        const victim = state.batch[1];
        mustOk(await call('remove_item', { id: victim.id, itemType: 'task' }), 'remove_item');
        must(!(await findTask(victim.name)), 'task still present after remove_item');
        return { detail: 'task removed' };
      });
    }

    if (checks.has('quirks')) {
      await run('quirks', 'edit_item.move-project-by-id', async () => {
        const task = await addTask({ name: taskName('q'), projectName: names.projectA });
        mustOk(await call('edit_item', { id: task.id, itemType: 'task', newProjectId: fx.projectB.id }), 'edit_item');
        must((await reread(task.name)).projectId === fx.projectB.id, 'reported success but the task did not move');
        return { detail: 'task moved' };
      });
      await run('quirks', 'edit_item.move-project-by-name', async () => {
        const task = await addTask({ name: taskName('q'), projectName: names.projectA });
        mustOk(await call('edit_item', { id: task.id, itemType: 'task', newProjectName: names.projectB }), 'edit_item');
        must((await reread(task.name)).projectId === fx.projectB.id, 'reported success but the task did not move');
        return { detail: 'task moved' };
      });
      await run('quirks', 'edit_item.complete', async () => {
        const task = await addTask({ name: taskName('q'), projectName: names.projectA });
        mustOk(await call('edit_item', { id: task.id, itemType: 'task', newStatus: 'completed' }), 'edit_item');
        must((await reread(task.name)).taskStatus === 'Completed', 'reported success but the task is not completed');
        return { detail: 'completed' };
      });
      await run('quirks', 'edit_item.reopen', async () => {
        const task = await addTask({ name: taskName('q'), projectName: names.projectA });
        mustOk(await call('batch_complete_tasks', { items: [{ taskId: task.id, action: 'complete' }] }), 'batch_complete_tasks');
        must((await reread(task.name)).taskStatus === 'Completed', 'setup: task not completed');
        mustOk(await call('edit_item', { id: task.id, itemType: 'task', newStatus: 'incomplete' }), 'edit_item');
        must((await reread(task.name)).taskStatus !== 'Completed', 'reported success but the task is still completed');
        return { detail: 'reopened' };
      });
    }

    if (checks.has('dates')) {
      for (const testCase of DUE_CASES) {
        await run('dates', `due.add.${testCase.id}`, async () => {
          const task = await addTask({ name: taskName('d'), projectName: names.projectA, dueDate: testCase.input });
          return evaluateDue(testCase, (await reread(task.name)).dueDate);
        });
      }
      for (const testCase of DUE_CASES.filter(item => ['local-time', 'offset-west', 'date-only'].includes(item.id))) {
        await run('dates', `due.edit.${testCase.id}`, async () => {
          const task = await addTask({ name: taskName('d'), projectName: names.projectA });
          mustOk(await call('edit_item', { id: task.id, itemType: 'task', newDueDate: testCase.input }), 'edit_item');
          return evaluateDue(testCase, (await reread(task.name)).dueDate);
        });
      }
      await run('dates', 'due.clear', async () => {
        const task = await addTask({ name: taskName('d'), projectName: names.projectA, dueDate: DUE_CASES[0].input });
        mustOk(await call('edit_item', { id: task.id, itemType: 'task', newDueDate: '' }), 'edit_item');
        const after = await reread(task.name);
        must(!after.dueDate, 'due date still set after clearing');
        return { detail: 'cleared' };
      });
    }
  } finally {
    await run('cleanup', 'cleanup.verify', async () => {
      await sweep(marker);
      const remaining = await verifyClean(marker);
      const total = remaining.tasks + remaining.projects + remaining.tags;
      must(total === 0, `LEFTOVERS: ${remaining.tasks} task(s), ${remaining.projects} project(s), ${remaining.tags} tag(s) with marker ${marker}`);
      return { detail: 'no marker items left' };
    });
  }
  return marker;
}

// --------------------------------------------------------------------- main
async function main() {
  log(`live-verify: ${opts.label ?? 'server'}, checks=${[...checks].join(',')}${opts.write ? ', WRITE' : ''}`);

  if (opts['cleanup-only']) {
    if (!opts.write) {
      console.error('--cleanup-only deletes items named like the harness marker; add --write to confirm');
      process.exit(2);
    }
    await client.connect(transport);
    const removed = await sweep(MARKER_PREFIX);
    const remaining = await verifyClean(MARKER_PREFIX);
    console.log(JSON.stringify({ removed, remaining }));
    await client.close();
    process.exit(remaining.tasks + remaining.projects + remaining.tags === 0 ? 0 : 1);
  }

  const connected = await handshake();
  try {
    if (connected) {
      if (checks.has('reads')) await reads();
      if (checks.has('pagination')) await pagination();
      if (WRITE_CHECKS.length > 0) {
        if (opts.write) {
          await writeChecks();
        } else {
          log('\nDry run: write checks were requested without --write. Nothing was created. Plan:');
          for (const step of WRITE_PLAN) log(`  - ${step}`);
          for (const name of WRITE_CHECKS) rows.push(makeRow(name, `${name}.*`, 'not-run', 'needs --write'));
        }
      }
    }
  } finally {
    await client.close().catch(() => {});
  }

  const report = {
    label: opts.label ?? sample.serverVersion ?? 'server',
    serverName: sample.serverName,
    serverVersion: sample.serverVersion ?? 'unknown',
    toolCount: tools.length,
    tzOffsetMinutes: new Date().getTimezoneOffset(),
    tzOffsetJune2027Minutes: new Date('2027-06-15T12:00:00').getTimezoneOffset(),
    node: process.version,
    checks: [...checks],
    writeMode: opts.write,
    startedAt: new Date().toISOString(),
    summary: null,
    rows,
    tools: snapshotTools(tools),
  };
  report.summary = summarize(report);
  if (opts.json) writeFileSync(opts.json, `${JSON.stringify(report, null, 2)}\n`);
  if (opts.snapshot) writeFileSync(opts.snapshot, `${JSON.stringify(report.tools, null, 2)}\n`);
  console.log(toMarkdown(report));
  console.log(`\nSummary: ${JSON.stringify(report.summary)}`);
  process.exitCode = rows.some(row => row.status === 'fail') ? 1 : 0;
}

await main();
