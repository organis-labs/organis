import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { taskGraph } from '../packages/runtime/src/task-graph.mjs';

const scope = { realmId: 'synthetic', logicalProjectId: randomUUID() };
function memory(t) {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  t.after(() => db.close());
  return db;
}

test('task UUIDs and typed links survive restart without merging equal titles', t => {
  const dir = mkdtempSync(join(tmpdir(), 'organis-graph-'));
  let db;
  t.after(() => {
    if (db?.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'graph.sqlite');
  db = new DatabaseSync(file);
  const graph = taskGraph(db, scope);
  const a = graph.createTask('같은 이름');
  const b = graph.createTask(a.title);
  assert.match(a.taskId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.notEqual(a.taskId, b.taskId);
  const edge = graph.link(a.taskId, b.taskId, 'parent');
  assert.deepEqual(edge, { from: a.taskId, to: b.taskId, kind: 'parent' });
  db.close();
  db = new DatabaseSync(file);
  const next = taskGraph(db, scope);
  assert.deepEqual(next.link(a.taskId, b.taskId, 'parent'), edge);
  assert.deepEqual(next.list(), { tasks: [a, b], edges: [edge] });
});

test('mixed parent, predecessor and derived paths reject direct and transitive cycles', t => {
  const db = memory(t);
  const graph = taskGraph(db, scope);
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(title => graph.createTask(title).taskId);
  graph.link(a, b, 'parent');
  graph.link(b, c, 'predecessor');
  graph.link(c, d, 'derived');
  graph.link(a, c, 'derived');
  graph.link(a, b, 'predecessor');
  const before = graph.list();
  assert.equal(before.edges.length, 5);
  for (const [from, to] of [[a, a], [b, a], [d, a], [d, b]]) {
    assert.throws(() => graph.link(from, to, 'parent'), /cycle/);
  }
  assert.deepEqual(graph.list(), before);
  db.exec('BEGIN IMMEDIATE');
  graph.link(a, d, 'predecessor');
  assert.equal(graph.list().edges.length, 6);
  db.exec('ROLLBACK');
  assert.deepEqual(graph.list(), before);
});

test('links cannot cross a project or realm even with foreign keys disabled', t => {
  const db = memory(t);
  const graph = taskGraph(db, scope);
  const local = graph.createTask('local');
  for (const other of [{ ...scope, realmId: 'other' }, { ...scope, logicalProjectId: randomUUID() }]) {
    const foreign = taskGraph(db, other);
    const { taskId } = foreign.createTask('other');
    const child = foreign.createTask('child');
    foreign.link(taskId, child.taskId, 'derived');
    assert.throws(() => graph.link(local.taskId, taskId, 'parent'), /project/);
    assert.throws(() => graph.link(taskId, child.taskId, 'derived'), /project/);
    assert.throws(() => graph.link(taskId, local.taskId, 'derived'), /project/);
  }
  assert.deepEqual(graph.list(), { tasks: [local], edges: [] });
});

test('invalid scopes, titles, kinds and ids leave no links', t => {
  const db = memory(t);
  for (const value of [null, ' ', 'x\0y', 1, 'a\n', '\ud800']) {
    assert.throws(() => taskGraph(db, { ...scope, realmId: value }), /scope/);
    assert.throws(() => taskGraph(db, { ...scope, logicalProjectId: value }), /scope/);
  }
  const graph = taskGraph(db, scope);
  assert.throws(() => graph.createTask(' '), /title/);
  const a = graph.createTask('a');
  const b = graph.createTask('b');
  assert.throws(() => graph.link(a.taskId, b.taskId, 'unknown'), /link/);
  assert.throws(() => graph.link(a.taskId, 'not-an-id', 'parent'), /link/);
  assert.throws(() => graph.link(a.taskId, randomUUID(), 'derived'), /project/);
  assert.deepEqual(graph.list(), { tasks: [a, b], edges: [] });
});
