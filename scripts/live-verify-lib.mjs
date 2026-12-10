// Pure helpers for scripts/live-verify.mjs. Nothing here talks to OmniFocus,
// so it is unit-tested without a running app.

export const MARKER_PREFIX = 'zz-mcp-live-verify';

export const ALL_TASK_STATUSES = [
  'Available',
  'Next',
  'Blocked',
  'DueSoon',
  'Overdue',
  'Completed',
  'Dropped',
];

export function makeMarker(now = Date.now()) {
  return `${MARKER_PREFIX}-${now.toString(36)}`;
}

export function isMarkerName(name) {
  return typeof name === 'string' && name.startsWith(MARKER_PREFIX);
}

// Error text can echo user data, so keep only a short, quote-stripped prefix.
export function redactError(message) {
  return String(message ?? '')
    .replace(/(["`])[^"`]*\1|“[^”]*”|(?<![A-Za-z0-9])'[^']*'(?![A-Za-z0-9])/g, '"…"')
    .replace(/\s+/g, ' ')
    .slice(0, 200);
}

export const parsePerspectiveNames = text =>
  String(text)
    .split('\n')
    .map(line => line.match(/^- (.+?) \(id:/)?.[1])
    .filter(Boolean);

export function stripDescriptions(schema) {
  if (Array.isArray(schema)) return schema.map(stripDescriptions);
  if (schema && typeof schema === 'object') {
    const out = {};
    for (const [key, value] of Object.entries(schema)) {
      if (key === 'description') continue;
      out[key] = stripDescriptions(value);
    }
    return out;
  }
  return schema;
}

// Snapshot of the tool surface. Descriptions are kept in the committed
// snapshot but ignored when deciding whether two versions differ.
export function snapshotTools(tools) {
  return [...tools]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(tool => ({
      name: tool.name,
      inputSchema: tool.inputSchema,
      hasOutputSchema: Boolean(tool.outputSchema),
    }));
}

export function diffToolSurface(a, b) {
  const byName = list => new Map(list.map(tool => [tool.name, tool]));
  const left = byName(a);
  const right = byName(b);
  const onlyInA = [...left.keys()].filter(name => !right.has(name));
  const onlyInB = [...right.keys()].filter(name => !left.has(name));
  const inputChanged = [];
  const outputSchemaChanged = [];
  for (const [name, tool] of left) {
    const other = right.get(name);
    if (!other) continue;
    if (
      JSON.stringify(stripDescriptions(tool.inputSchema)) !==
      JSON.stringify(stripDescriptions(other.inputSchema))
    ) {
      inputChanged.push(name);
    }
    if (tool.hasOutputSchema !== other.hasOutputSchema) outputSchemaChanged.push(name);
  }
  return { onlyInA, onlyInB, inputChanged, outputSchemaChanged };
}

const pad = n => String(n).padStart(2, '0');
const localDate = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const localTime = date => `${pad(date.getHours())}:${pad(date.getMinutes())}`;

export const DUE_CASES = [
  { id: 'local-time', input: '2027-06-15T17:30:00', kind: 'instant' },
  { id: 'offset-west', input: '2027-06-15T17:30:00-08:00', kind: 'instant' },
  { id: 'offset-east', input: '2027-06-15T17:30:00+08:00', kind: 'instant' },
  { id: 'utc', input: '2027-06-15T01:30:00Z', kind: 'instant' },
  { id: 'date-only', input: '2027-06-15', kind: 'date' },
];

// `readIso` is the ISO instant OmniFocus returned for the task's due date.
export function evaluateDue(testCase, readIso) {
  if (!readIso) return { status: 'fail', detail: 'no due date read back' };
  const read = new Date(readIso);
  if (Number.isNaN(read.getTime())) return { status: 'fail', detail: 'unparseable read-back' };
  if (testCase.kind === 'date') {
    const wanted = testCase.input;
    const got = localDate(read);
    const days = Math.round((new Date(`${got}T00:00:00Z`) - new Date(`${wanted}T00:00:00Z`)) / 86400000);
    return {
      status: days === 0 ? 'pass' : 'fail',
      detail: days === 0 ? `same local date, time ${localTime(read)}` : `local date off by ${days} day(s)`,
    };
  }
  const expected = new Date(testCase.input);
  const deltaMin = Math.round((read.getTime() - expected.getTime()) / 60000);
  return {
    status: deltaMin === 0 ? 'pass' : 'fail',
    detail: deltaMin === 0 ? 'exact instant preserved' : `instant off by ${deltaMin} min`,
  };
}

export function makeRow(group, id, status, detail = '', ms = null) {
  return { group, id, status, detail, ms };
}

export const STATUS_ORDER = ['pass', 'fail', 'skip', 'not-run'];

const cell = row => (row ? `${row.status.toUpperCase()}${row.detail ? ` — ${row.detail}` : ''}` : 'n/a');
const escapeCell = text => text.replace(/\|/g, '\\|');

export function compareReports(a, b) {
  const ids = [];
  for (const report of [a, b]) {
    for (const row of report.rows) if (!ids.includes(row.id)) ids.push(row.id);
  }
  const byId = report => new Map(report.rows.map(row => [row.id, row]));
  const left = byId(a);
  const right = byId(b);
  const lines = [
    `| Check | ${a.label} (${a.serverVersion}) | ${b.label} (${b.serverVersion}) |`,
    '|---|---|---|',
  ];
  const changed = [];
  for (const id of ids) {
    const l = left.get(id);
    const r = right.get(id);
    lines.push(`| \`${id}\` | ${escapeCell(cell(l))} | ${escapeCell(cell(r))} |`);
    if ((l?.status ?? 'n/a') !== (r?.status ?? 'n/a')) changed.push(id);
  }
  return { markdown: lines.join('\n'), changed };
}

export function summarize(report) {
  const counts = {};
  for (const row of report.rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return counts;
}

export function toMarkdown(report) {
  const lines = [
    `Server: ${report.label} (${report.serverVersion}), ${report.toolCount} tools, tz offset ${report.tzOffsetMinutes} min`,
    '',
    '| Check | Result |',
    '|---|---|',
  ];
  for (const row of report.rows) {
    lines.push(`| \`${row.id}\` | ${escapeCell(cell(row))} |`);
  }
  return lines.join('\n');
}
