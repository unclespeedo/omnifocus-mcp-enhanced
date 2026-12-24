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
}

const FAKE_OSASCRIPT = `
const { readFileSync, writeFileSync } = require('node:fs');
const script = readFileSync(process.argv[2], 'utf8');
const state = JSON.parse(readFileSync(process.env.FAKE_OF_STATE, 'utf8'));
const reply = (value) => process.stdout.write(JSON.stringify(value));
const found = script.match(/first flattened (task|project) where id = "([^"]+)"/);
const item = found && state.items.find((i) => i.kind === found[1] && i.id === found[2]);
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
  if (item.repeats) {
    // A dropped clone is created; the current instance moves to the next repeat.
    state.items.push({ ...item, id: item.id + '.0', repeats: false, dropped: true });
    item.dueDate = 'next repetition';
  } else {
    item.dropped = true;
  }
};
try {
  for (const line of lines) {
    state.commands.push(line);
    const note = line.match(/^set end of changedProperties to "(.*)"$/);
    if (note) changed.push(note[1]);
    else if (line === 'mark dropped foundItem') markDropped();
    else if (/^set (dropped|completed) of foundItem to /.test(line)) {
      const property = line.split(' ')[1];
      const label = item.kind === 'project' ? 'project'
        : item.container === 'inbox' ? 'inbox task' : 'task';
      throw new Error("Can't set " + property + ' of ' + label + ' to true.');
    } else if (line === 'set status of foundItem to dropped status') {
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

async function drop(target: FakeItem) {
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ items: [target], commands: [] }));
  const response = await handler(
    target.kind === 'task'
      ? { id: target.id, itemType: 'task', newStatus: 'dropped' }
      : { id: target.id, itemType: 'project', newProjectStatus: 'dropped' },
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
  ['a project', item({ kind: 'project' })],
] as const) {
  test(`drop of ${label} marks it dropped and changes nothing else`, async () => {
    const result = await drop(target);

    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /updated successfully/);
    assert.deepEqual(result.mutations, ['mark dropped foundItem']);
    assert.deepEqual(result.items, [{ ...target, dropped: true }]);
  });
}

test('drop of a repeating task drops this occurrence and keeps the series', async () => {
  const target = item({ repeats: true });
  const result = await drop(target);

  assert.equal(result.isError, false, result.text);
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
