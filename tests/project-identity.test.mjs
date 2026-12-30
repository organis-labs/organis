import assert from 'node:assert/strict';
import test from 'node:test';
import { identityKeys } from '../packages/runtime/src/identity-types.mts';

const record = {
  realmId: 'sandbox', logicalProjectId: 'p1', checkoutId: 'worktree-a',
  controllerId: 'local', executorId: 'builder', taskId: 't1', runId: 'r1', attemptId: 'a1',
  session: { provider: 'alpha', originHostId: 'local', sessionId: 's1' }
};

test('two checkouts and provider sessions can share a task across a rename', () => {
  const first = identityKeys({ ...record, name: 'before' });
  assert.deepEqual(first, identityKeys({ ...record, name: 'after', branch: 'topic' }));
  const second = identityKeys({ ...record, checkoutId: 'worktree-b', runId: 'r2', attemptId: 'a2',
    session: { ...record.session, provider: 'beta' } });
  for (const k of ['project', 'task']) assert.equal(first[k], second[k]);
  for (const k of ['checkout', 'session', 'run', 'attempt']) assert.notEqual(first[k], second[k]);
});

test('sessionless work has separate execution and controller identities', () => {
  const first = identityKeys({ ...record, session: null });
  assert.equal(first.session, null);
  assert.notEqual(first.controller, first.executor);
  const retry = identityKeys({ ...record, attemptId: 'a2', session: null });
  assert.equal(first.task, retry.task);
  assert.equal(first.run, retry.run);
  assert.notEqual(first.attempt, retry.attempt);
});

test('realm, origin and tuple boundaries prevent accidental matches', () => {
  const first = identityKeys(record);
  const other = identityKeys({ ...record, realmId: 'other' });
  for (const k in first) assert.notEqual(first[k], other[k]);
  assert.notEqual(first.session, identityKeys({ ...record,
    session: { ...record.session, originHostId: 'other' } }).session);
  assert.notEqual(identityKeys({ ...record, realmId: 'a:b', logicalProjectId: 'c' }).project,
    identityKeys({ ...record, realmId: 'a', logicalProjectId: 'b:c' }).project);
  assert.throws(() => identityKeys({ ...record, checkoutId: ' ' }), TypeError);
});
