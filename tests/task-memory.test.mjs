import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { taskGraph } from '../packages/runtime/src/task-graph.mjs';
import { taskMemory, compareMemory } from '../packages/runtime/src/task-memory.mjs';

const scope = { realmId: randomUUID(), logicalProjectId: randomUUID() };
const commit = 'a'.repeat(40);
const changes = 'sha256:' + 'b'.repeat(64);
function event(overrides = {}) {
  return {
    eventId: randomUUID(), status: 'interrupted', goal: 'Review example',
    decision: 'Keep local', rationale: 'Offline access', files: ['src/fixture.mjs'],
    verification: { command: 'node --test', result: 'not-run' },
    unresolved: ['Verify changes'], next: ['Run tests'], commit, changes, ...overrides
  };
}

function fixture(t) {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  t.after(() => db.close());
  const graph = taskGraph(db, scope);
  return { db, graph, memory: taskMemory(db, scope), id: graph.createTask('review').taskId };
}

test('task and project summaries group repeated evidence without erasing conflicting decisions', t => {
  const { memory, graph, id } = fixture(t);
  const other = graph.createTask('review').taskId;
  graph.createTask('empty');
  assert.deepEqual(memory.summary(id), { taskId: id, count: 0, latest: null, decisions: [] });
  const first = event();
  const second = event({ status: 'reassigned', assignee: 'worker-b' });
  const third = event({ status: 'completed', decision: 'Publish', rationale: 'Reviewed',
    verification: { command: 'node --test', result: 'pass' }, unresolved: [], next: [] });
  for (const item of [first, second, third]) memory.append(id, item);
  memory.append(other, event());
  const task = memory.summary(id);
  assert.equal(task.count, 3);
  assert.deepEqual(task.latest, { taskId: id, ...third });
  assert.deepEqual(task.decisions, [
    { decision: first.decision, rationale: first.rationale, eventIds: [first.eventId, second.eventId] },
    { decision: third.decision, rationale: third.rationale, eventIds: [third.eventId] }
  ]);
  assert.deepEqual(memory.get(id, task.decisions[0].eventIds[1]), { taskId: id, ...second });
  assert.deepEqual(memory.projectSummary(), [task, memory.summary(other)]);
});

test('event replay across connections and restart keeps manual notes and the original event intact', t => {
  const dir = mkdtempSync(join(tmpdir(), 'organis-memory-'));
  const file = join(dir, 'tasks.sqlite');
  const connections = [];
  function open() {
    const db = new DatabaseSync(file);
    connections.push(db);
    return db;
  }
  t.after(() => {
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(join(dir, '.ai-context'));
  const notes = ['current.md', 'journal.md'].map(name => join(dir, '.ai-context', name));
  for (const note of notes) writeFileSync(note, 'manual draft');
  const a = open(), b = open();
  const { taskId } = taskGraph(a, scope).createTask('example');
  const left = taskMemory(a, scope), right = taskMemory(b, scope);
  const item = event();
  a.exec('BEGIN IMMEDIATE');
  assert.deepEqual(left.append(taskId, item), { taskId, eventId: item.eventId, duplicate: false });
  assert.equal(right.summary(taskId).count, 0);
  a.exec('COMMIT');
  for (const note of notes) writeFileSync(note, 'manual edit');
  assert.equal(right.append(taskId, { ...item, verification: { result: 'not-run', command: 'node --test' } }).duplicate, true);
  assert.throws(() => right.append(taskId, { ...item, decision: 'Overwrite' }), /conflicting/);
  assert.throws(() => a.exec("UPDATE task_memory SET body='other'"), /Append-only/);
  assert.throws(() => a.exec('DELETE FROM task_memory'), /Append-only/);
  a.exec('PRAGMA recursive_triggers = OFF');
  const replace = a.prepare(`INSERT OR REPLACE INTO task_memory (realm, project, task, event, body)
    SELECT realm, project, task, event, 'replacement' FROM task_memory`);
  assert.equal(replace.run().changes, 0);
  right.append(taskId, event());
  a.close();
  b.close();
  const resumed = taskMemory(open(), scope);
  assert.deepEqual(resumed.get(taskId, item.eventId), { taskId, ...item });
  assert.equal(resumed.summary(taskId).count, 2);
  for (const note of notes) assert.equal(readFileSync(note, 'utf8'), 'manual edit');
});

test('unknown, cross-task, cross-project and cross-realm references fail even without SQLite foreign keys', t => {
  const { db, memory, graph, id } = fixture(t);
  const item = event();
  memory.append(id, item);
  const second = graph.createTask('another').taskId;
  assert.throws(() => memory.append(second, item), /conflicting/);
  assert.throws(() => memory.get(second, item.eventId), /Unknown/);
  assert.throws(() => memory.append(randomUUID(), event()), /Unknown/);
  for (const other of [{ ...scope, realmId: randomUUID() }, { ...scope, logicalProjectId: randomUUID() }]) {
    const foreign = taskMemory(db, other);
    assert.deepEqual(foreign.projectSummary(), []);
    assert.throws(() => foreign.append(id, item), /Unknown/);
    assert.throws(() => foreign.get(id, item.eventId), /Unknown/);
    assert.throws(() => foreign.summary(id), /Unknown/);
    const localId = taskGraph(db, other).createTask('foreign').taskId;
    assert.equal(foreign.append(localId, item).duplicate, false);
  }
  assert.equal(memory.summary(id).count, 1);
});

test('invalid records and transaction rollback cannot consume an event ID', t => {
  const { memory, db, id } = fixture(t);
  const item = event();
  for (const patch of [
    { eventId: '' }, { status: 'reassigned' }, { status: 'posted' }, { changes: 'dirty' },
    { commit: 'short' }, { files: ['../private'] }, { files: ['/local'] }, { files: ['C:\\test'] },
    { next: [''] }, { verification: { command: 'x', result: 'ok' } }, { transcript: 'extra' },
    { unresolved: Array(100).fill('x'.repeat(1024)) }
  ]) assert.throws(() => memory.append(id, { ...item, ...patch }), /handoff|Handoff/);
  assert.equal(memory.summary(id).count, 0);
  db.exec('BEGIN IMMEDIATE');
  memory.append(id, item);
  db.exec('ROLLBACK');
  assert.equal(memory.append(id, item).duplicate, false);
});

test('checkout comparison requires matching commit and explicit evidence for a dirty checkout', () => {
  const record = event();
  const clean = event({ changes: 'clean' });
  assert.equal(compareMemory(clean, { commit, dirty: false }), 'same-commit');
  assert.equal(compareMemory(record, { commit, dirty: true, changes }), 'same-changes');
  assert.equal(compareMemory(record, { commit, dirty: true }), 'transfer-required');
  assert.equal(compareMemory(record, { commit, dirty: true, changes: 'sha256:' + 'c'.repeat(64) }), 'transfer-required');
  assert.equal(compareMemory(record, { commit, dirty: false }), 'transfer-required');
  assert.equal(compareMemory(clean, { commit, dirty: true }), 'transfer-required');
  assert.equal(compareMemory(record, { commit: 'c'.repeat(40), dirty: true, changes }), 'different-commit');
  assert.equal(compareMemory(record, { commit: null, dirty: true }), 'unknown');
});
