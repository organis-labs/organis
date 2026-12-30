import assert from 'node:assert/strict';
import test from 'node:test';
import { inventoryForRealm, previewPersonalInventory } from '../packages/runtime/src/inventory.mjs';

const host = { realmId: 'alpha', deviceId: 'one', label: 'Desk', role: 'controller' };

test('inventory joins skills and combines duplicate devices within one realm only', () => {
  const snapshot = {
    hosts: [
      { ...host, tools: ['editor'], models: ['small'], permissions: ['admin'], token: 'ignored' },
      { realmId: 'alpha', hostId: 'one', tools: ['shell', 'editor'], label: 'New desk' },
      { ...host, realmId: 'beta', tools: ['other'] }
    ],
    skills: [
      { ...host, name: 'build' }, { ...host, name: 'build' },
      { ...host, realmId: 'beta', name: 'private' }, { ...host, deviceId: 'absent', name: 'unregistered' }
    ]
  };
  const original = structuredClone(snapshot);
  assert.deepEqual(inventoryForRealm('alpha', snapshot), [{
    ...host, label: 'New desk', tools: ['editor', 'shell'], models: ['small'], skills: ['build'], permissions: []
  }]);
  assert.deepEqual(snapshot, original);
  assert.deepEqual(inventoryForRealm('missing', snapshot), []);
});

test('execution-only devices need no AI inventory and identical labels do not merge hosts', () => {
  const runner = { ...host, deviceId: 'two', role: 'execution-only' };
  const rows = inventoryForRealm('alpha', { hosts: [host, runner] });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1], { ...runner, models: [], tools: [], skills: [], permissions: [] });
});

test('missing or ambiguous identities and conflicting roles cannot be silently merged', () => {
  assert.throws(() => inventoryForRealm('', { hosts: [] }), TypeError);
  for (const extra of [{ deviceId: '' }, { hostId: 'two' }, { role: 'execution-only' }, { tools: 'shell' }]) {
    assert.throws(() => inventoryForRealm('alpha', { hosts: [host, { ...host, ...extra }] }), TypeError);
  }
});

const personal = { realmId: 'personal', host_id: 'device-1' };
const snapshot = {
  realmId: 'personal',
  hosts: [{ ...personal, agents: ['demo-cli'], permissions: ['admin'] },
    { realmId: 'personal', deviceId: 'device-1', tools: ['demo-cli'], models: ['demo-model'] }],
  skills: [{ ...personal, skill_id: 'inspect' }]
};

test('personal preview normalizes host and skill exports without transferring authority', () => {
  assert.deepEqual(previewPersonalInventory(JSON.stringify(snapshot)), [{
    realmId: 'personal', deviceId: 'device-1', label: 'device-1', role: 'unknown',
    tools: ['demo-cli'], models: ['demo-model'], skills: ['inspect'], permissions: []
  }]);
});

test('personal preview rejects mixed, ambiguous, malformed or oversized snapshots as a whole', () => {
  for (const invalid of [
    { ...snapshot, realmId: 'company' },
    { ...snapshot, hosts: [...snapshot.hosts, { ...personal, realmId: 'company' }] },
    { ...snapshot, hosts: [{ host_id: 'unscoped' }] },
    { ...snapshot, hosts: [{ ...personal, deviceId: 'ambiguous' }] },
    { ...snapshot, hosts: [{ ...personal, realm: 'company' }] },
    { ...snapshot, skills: [{ ...personal, realmId: 'company', name: 'example' }] },
    { ...snapshot, skills: [{ host_id: 'unscoped', name: 'example' }] }
  ]) assert.throws(() => previewPersonalInventory(JSON.stringify(invalid)), TypeError);
  assert.throws(() => previewPersonalInventory(' '.repeat(256 * 1024 + 1)), TypeError);
  assert.throws(() => previewPersonalInventory('{'), SyntaxError);
});
