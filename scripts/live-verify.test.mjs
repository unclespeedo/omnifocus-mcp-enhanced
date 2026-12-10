import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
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

test('markers are prefixed, unique per run and recognised', () => {
  const a = makeMarker(1_000);
  const b = makeMarker(2_000);
  assert.ok(a.startsWith(MARKER_PREFIX));
  assert.notEqual(a, b);
  assert.ok(isMarkerName(`${a}-task`));
  assert.ok(!isMarkerName('Buy milk'));
  assert.ok(!isMarkerName(undefined));
});

test('redactError strips quoted values and caps length', () => {
  assert.equal(redactError('bad "Secret Project" value'), 'bad "…" value');
  assert.equal(redactError("can't find 'x' or `y`"), "can't find \"…\" or \"…\"");
  assert.equal(redactError('a'.repeat(500)).length, 200);
});

test('parsePerspectiveNames reads list lines', () => {
  const text = '# Perspectives (2)\n\n- Alpha (id: a1, kind: x)\n- Beta Two (id: b2)\n';
  assert.deepEqual(parsePerspectiveNames(text), ['Alpha', 'Beta Two']);
});

test('evaluateDue accepts an exact instant and flags an offset shift', () => {
  const testCase = { input: '2027-06-15T17:30:00-08:00', kind: 'instant' };
  assert.equal(evaluateDue(testCase, '2027-06-16T01:30:00.000Z').status, 'pass');
  const early = evaluateDue(testCase, '2027-06-15T01:30:00.000Z');
  assert.equal(early.status, 'fail');
  assert.match(early.detail, /-1440 min/);
  assert.equal(evaluateDue(testCase, null).status, 'fail');
});

test('evaluateDue checks the local calendar date for date-only input', () => {
  const testCase = { input: '2027-06-15', kind: 'date' };
  const sameDay = new Date(2027, 5, 15, 17, 0).toISOString();
  const dayBefore = new Date(2027, 5, 14, 17, 0).toISOString();
  assert.equal(evaluateDue(testCase, sameDay).status, 'pass');
  const early = evaluateDue(testCase, dayBefore);
  assert.equal(early.status, 'fail');
  assert.match(early.detail, /-1 day/);
});

test('diffToolSurface ignores descriptions and reports real changes', () => {
  const base = [
    { name: 'a', inputSchema: { type: 'object', properties: { x: { type: 'string', description: 'old' } } }, outputSchema: undefined },
    { name: 'b', inputSchema: { type: 'object' }, outputSchema: undefined },
    { name: 'gone', inputSchema: { type: 'object' } },
  ];
  const next = [
    { name: 'a', inputSchema: { type: 'object', properties: { x: { type: 'string', description: 'new' } } } },
    { name: 'b', inputSchema: { type: 'object', properties: { y: { type: 'number' } } }, outputSchema: { type: 'object' } },
    { name: 'added', inputSchema: { type: 'object' } },
  ];
  const diff = diffToolSurface(snapshotTools(base), snapshotTools(next));
  assert.deepEqual(diff, {
    onlyInA: ['gone'],
    onlyInB: ['added'],
    inputChanged: ['b'],
    outputSchemaChanged: ['b'],
  });
});

test('compareReports lists every check and the ones whose status differs', () => {
  const a = { label: 'old', serverVersion: '1', rows: [makeRow('g', 'x', 'pass', 'n=1'), makeRow('g', 'y', 'fail', 'boom')] };
  const b = { label: 'new', serverVersion: '2', rows: [makeRow('g', 'x', 'pass', 'n=1'), makeRow('g', 'y', 'pass'), makeRow('g', 'z', 'skip')] };
  const { markdown, changed } = compareReports(a, b);
  assert.deepEqual(changed, ['y', 'z']);
  assert.match(markdown, /\| `y` \| FAIL — boom \| PASS \|/);
  assert.match(markdown, /\| `z` \| n\/a \| SKIP \|/);
});

test('summarize and toMarkdown never need row detail beyond what was recorded', () => {
  const report = {
    label: 'v', serverVersion: '1', toolCount: 2, tzOffsetMinutes: 0,
    rows: [makeRow('g', 'x', 'pass', 'a|b'), makeRow('g', 'y', 'not-run', 'needs --write')],
  };
  assert.deepEqual(summarize(report), { pass: 1, 'not-run': 1 });
  assert.match(toMarkdown(report), /a\\\|b/);
});

test('CLI: write checks without --write are a dry run and create nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'live-verify-'));
  try {
    const stub = join(dir, 'stub-server.mjs');
    const sdk = new URL('../node_modules/@modelcontextprotocol/sdk/dist/esm/server/', import.meta.url).href;
    writeFileSync(stub, `
      import { Server } from '${sdk}index.js';
      import { StdioServerTransport } from '${sdk}stdio.js';
      import { ListToolsRequestSchema, CallToolRequestSchema } from '${new URL('../node_modules/@modelcontextprotocol/sdk/dist/esm/types.js', import.meta.url).href}';
      const calls = [];
      const server = new Server({ name: 'stub', version: '0.0.1' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'noop', inputSchema: { type: 'object' } }] }));
      server.setRequestHandler(CallToolRequestSchema, async request => { calls.push(request.params.name); return { content: [{ type: 'text', text: 'x' }] }; });
      await server.connect(new StdioServerTransport());
    `);
    const result = spawnSync(process.execPath, [
      new URL('./live-verify.mjs', import.meta.url).pathname,
      '--server', stub, '--checks', 'handshake,writes,dates,quirks', '--expect-tools', '1',
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /handshake\.tool-count/);
    assert.match(result.stdout, /`writes\.\*` \| NOT-RUN/);
    assert.match(result.stderr, /Dry run/);
    assert.doesNotMatch(result.stdout, /fail/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
