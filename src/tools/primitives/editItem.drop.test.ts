/**
 * "Drop" against a stand-in for OmniFocus.
 *
 * A fake `osascript` is the only thing on PATH while these tests run, so the
 * real application cannot be reached. It applies the mutation lines of the
 * generated script to an in-memory item, following the access rules in
 * OmniFocus's script dictionary: `dropped` and `completed` are read-only,
 * `mark dropped` is the way to drop a task or project.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handler } from '../definitions/editItem.js';

interface FakeItem {
  id: string;
  name: string;
  kind: 'task' | 'project';
  container: string;
  dropped: boolean;
  status?: string;
  tags: string[];
  dueDate: string | null;
  note: string;
  repeats: boolean;
  refuses?: string;
  ignoresDrop?: boolean;
}

const FAKE_OSASCRIPT = `
const { readFileSync, writeFileSync } = require('node:fs');
const script = readFileSync(process.argv[2], 'utf8');
const state = JSON.parse(readFileSync(process.env.FAKE_OF_STATE, 'utf8'));
const reply = (value) => process.stdout.write(JSON.stringify(value));
const found = script.match(/first flattened (task|project) where id = "([^"]+)"/);
const byName = script.match(/flattened (task|project)s where name = "([^"]+)"/);
const item = (found && state.items.find((i) => i.kind === found[1] && i.id === found[2]))
  || (byName && state.items.find((i) => i.kind === byName[1] && i.name === byName[2]));
if (!item) {
  reply({ success: false, error: 'Item not found' });
  process.exit(0);
}
const start = script.indexOf('set changedProperties to {}');
const end = script.indexOf('-- Prepare the changed properties');
const lines = script.slice(start, end).split('\\n').slice(1)
  .map((l) => l.trim()).filter((l) => l && !l.startsWith('--'));
const changed = [];
const markDropped = () => {
  if (item.refuses) throw new Error(item.refuses);
  if (item.ignoresDrop) return;
  if (item.repeats) {
    // A dropped clone is created; the current instance moves to the next repeat.
    state.items.push({ ...item, id: item.id + '.0', repeats: false, dropped: true });
    item.dueDate = 'next repetition';
  } else {
    item.dropped = true;
  }
};
// One flat if / else if / else block, as used by the read-back after a drop.
let inIf = false;
let taken = false;
let running = true;
const test = (condition) => {
  if (condition === 'dropped of foundItem') return item.dropped;
  if (condition === 'repetition rule of foundItem is not missing value') return item.repeats;
  throw new Error('stand-in does not know: ' + condition);
};
try {
  for (const line of lines) {
    const branch = line.match(/^(if|else if) (.*) then$/);
    if (branch) {
      if (branch[1] === 'if') { inIf = true; taken = false; }
      running = !taken && test(branch[2]);
      taken = taken || running;
      continue;
    }
    if (inIf && line === 'else') { running = !taken; continue; }
    if (inIf && line === 'end if') { inIf = false; running = true; continue; }
    if (!running) continue;
    state.commands.push(line);
    const note = line.match(/^set end of changedProperties to "([^"]*)"( & itemId)?$/);
    const failure = line.match(/^return .*jsonEscape\\("([^"]*)" & itemId & "([^"]*)"\\)/);
    if (note) changed.push(note[1] + (note[2] ? item.id : ''));
    else if (failure) throw new Error(failure[1] + item.id + failure[2]);
    else if (line === 'mark dropped foundItem') markDropped();
    else if (/^set (dropped|completed) of foundItem to /.test(line)) {
      const property = line.split(' ')[1];
      const label = item.kind === 'project' ? 'project'
        : item.container === 'inbox' ? 'inbox task' : 'task';
      throw new Error("Can't set " + property + ' of ' + label + ' to true.');
    } else if (line === 'set status of foundItem to dropped status') {
      if (item.refuses) throw new Error(item.refuses);
      item.status = 'dropped status';
    } else throw new Error('stand-in does not know: ' + line);
  }
  reply({ success: true, id: item.id, name: item.name, changedProperties: changed.join(', ') });
} catch (error) {
  reply({ success: false, error: error.message });
}
writeFileSync(process.env.FAKE_OF_STATE, JSON.stringify(state));
`;

const originalPath = process.env.PATH;
let dir = '';

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'fake-omnifocus-'));
  const fake = join(dir, 'osascript');
  writeFileSync(fake, `#!${process.execPath}\n${FAKE_OSASCRIPT}`);
  chmodSync(fake, 0o755);
  process.env.PATH = dir;
  process.env.FAKE_OF_STATE = join(dir, 'state.json');
});

after(() => {
  process.env.PATH = originalPath;
  delete process.env.FAKE_OF_STATE;
  rmSync(dir, { recursive: true, force: true });
});

function item(overrides: Partial<FakeItem> = {}): FakeItem {
  return {
    id: 'fake-item',
    name: 'Stand-in item',
    kind: 'task',
    container: 'Stand-in project',
    dropped: false,
    tags: ['Stand-in tag'],
    dueDate: '2027-01-15',
    note: 'keep me',
    repeats: false,
    ...overrides,
  };
}

async function drop(target: FakeItem, args?: Record<string, string>) {
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ items: [target], commands: [] }));
  const response = await handler(
    (args ?? (target.kind === 'task'
      ? { id: target.id, itemType: 'task', newStatus: 'dropped' }
      : { id: target.id, itemType: 'project', newProjectStatus: 'dropped' })) as never,
    {} as never,
  );
  const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
  return {
    isError: 'isError' in response && response.isError === true,
    text: response.content[0].text,
    items: state.items as FakeItem[],
    mutations: (state.commands as string[]).filter(
      (c) => !c.startsWith('set end of changedProperties'),
    ),
  };
}

for (const [label, target] of [
  ['a task in a project', item()],
  ['an inbox task', item({ container: 'inbox' })],
] as const) {
  test(`drop of ${label} marks it dropped and changes nothing else`, async () => {
    const result = await drop(target);

    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /updated successfully \(status \(dropped\), ID fake-item\)/);
    assert.deepEqual(result.mutations, ['mark dropped foundItem']);
    assert.deepEqual(result.items, [{ ...target, dropped: true }]);
  });
}

test('drop of a project sets its status to dropped', async () => {
  const target = item({ kind: 'project' });
  const result = await drop(target);

  assert.equal(result.isError, false, result.text);
  assert.deepEqual(result.mutations, ['set status of foundItem to dropped status']);
  assert.deepEqual(result.items, [{ ...target, status: 'dropped status' }]);
});

test('drop of a repeating task drops this occurrence and keeps the series', async () => {
  const target = item({ repeats: true });
  const result = await drop(target);

  assert.equal(result.isError, false, result.text);
  assert.match(result.text, /this occurrence dropped; the series continues, ID fake-item/);
  assert.doesNotMatch(result.text, /status \(dropped\)/);
  assert.deepEqual(result.mutations, ['mark dropped foundItem']);
  assert.deepEqual(result.items, [
    { ...target, dueDate: 'next repetition' },
    { ...target, id: 'fake-item.0', repeats: false, dropped: true },
  ]);
});

for (const kind of ['task', 'project'] as const) {
  test(`a drop OmniFocus refuses for a ${kind} is reported as an error`, async () => {
    const target = item({ kind, refuses: 'stand-in refusal' });
    const result = await drop(target);

    assert.equal(result.isError, true);
    assert.match(result.text, new RegExp(`Failed to update ${kind}: stand-in refusal`));
    assert.doesNotMatch(result.text, /success/);
    assert.deepEqual(result.items, [target]);
  });
}

test('a task still live after the drop, with no repetition rule, is an error', async () => {
  const target = item({ ignoresDrop: true });
  const result = await drop(target);

  assert.equal(result.isError, true, result.text);
  assert.match(result.text, /Task fake-item was not dropped/);
  assert.doesNotMatch(result.text, /success/);
});

test('an ID that is not found does not fall back to the name', async () => {
  const target = item();
  const result = await drop(target, {
    id: 'stale-id', name: target.name, itemType: 'task', newStatus: 'dropped',
  });

  assert.equal(result.isError, true, result.text);
  assert.equal(result.text, 'Task not found with ID "stale-id".');
  assert.deepEqual(result.items, [target]);
});
