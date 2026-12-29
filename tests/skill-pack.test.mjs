import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { skillPackStore, skillTemplates } from '../packages/runtime/src/skill-pack.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'organis-pack-'));
  const db = new DatabaseSync(join(dir, 'local.sqlite'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const target = { deviceId: randomUUID(), os: 'linux', tool: 'codex', toolApi: 2, publicKey };
  const store = skillPackStore(db, target);
  const items = Object.entries(skillTemplates).map(([id, content]) => ({
    id, content, sha256: createHash('sha256').update(content).digest('hex')
  }));
  function bundle(overrides = {}) {
    const manifest = { schema: 'organis-pack-v1', id: 'review-basics', source: 'organis-fixtures',
      license: 'CC0-1.0', redistributable: true, version: 1, os: ['linux', 'darwin'], tool: 'codex',
      minToolApi: 2, permissions: ['workspace.read'], items, ...overrides };
    const signature = sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString('base64');
    return Buffer.from(JSON.stringify({ manifest, signature }));
  }
  const install = bytes => store.install(store.review(bytes), { approve: () => true, reread: () => bytes });
  return { dir, db, bundle, store, target, items, install };
}

test('review and listing are inert, approval is explicit, single-use and device-bound', t => {
  const { db, store, target, bundle, items } = fixture(t);
  const bytes = bundle();
  const ticket = store.review(bytes);
  const other = skillPackStore(db, { ...target, deviceId: randomUUID() });
  const ids = items.map(item => item.id);
  assert.deepEqual(store.report(ticket).missing, ids);
  assert.equal(store.report(ticket).installedVersion, null);
  assert.equal(db.prepare('SELECT count(*) AS n FROM pack_slots').get().n, 0);
  assert.throws(() => ticket.manifest.permissions.push('tests.read'), TypeError);
  const action = { approve: () => true, reread: () => bytes };
  assert.throws(() => other.install(ticket, action), /Review/);
  assert.throws(() => other.report(ticket), /Wrong device/);
  assert.throws(() => store.report({ ...ticket }), /Wrong device/);
  assert.throws(() => store.install({ ...ticket }, action), /Review/);
  assert.throws(() => store.install(ticket, { ...action, approve: () => 'yes' }), /approval/);
  assert.throws(() => store.install(ticket, action), /Review/);
  assert.deepEqual(store.install(store.review(bytes), action).applied, ids);
  assert.deepEqual(other.report(other.review(bytes)).missing, ids);
  db.prepare('DELETE FROM pack_items WHERE id=?').run(ids[0]);
  const report = skillPackStore(db, target);
  assert.deepEqual(report.report(report.review(bytes)).missing, [ids[0]]);
});

test('reject untrusted signers, altered bytes and signed but unreviewed metadata', t => {
  const { store, bundle, items, db, target } = fixture(t);
  const wrong = skillPackStore(db, { ...target, publicKey: generateKeyPairSync('ed25519').publicKey });
  assert.throws(() => wrong.review(bundle()), /signature/);
  const changed = JSON.parse(bundle());
  changed.manifest.version++;
  assert.throws(() => store.review(Buffer.from(JSON.stringify(changed))), /signature/);
  for (const patch of [
    { source: 'unknown' }, { license: 'unknown' }, { redistributable: false },
    { permissions: ['admin'] }, { version: 0 }, { items: [] }, { items: [items[0], items[0]] },
    { items: [{ ...items[0], sha256: '0'.repeat(64) }] }, { items: [{ ...items[0], id: '../private' }] },
    { items: [{ ...items[0], content: 'private instruction',
      sha256: createHash('sha256').update('private instruction').digest('hex') }] },
    { account: 'synthetic' }, { history: [] }, { home: '/example' }, { instructions: 'synthetic' }
  ]) assert.throws(() => store.review(bundle(patch)));
  for (const patch of [{ os: ['win32'] }, { tool: 'claude' }, { minToolApi: 3 }]) {
    assert.throws(() => store.review(bundle(patch)), /Incompatible/);
  }
  assert.throws(() => store.review(Buffer.alloc(65537)));
  assert.equal(db.prepare('SELECT count(*) AS n FROM pack_items').get().n, 0);
});

test('signed file replacement after approval, stale versions and competing installs fail closed', t => {
  const { dir, store, bundle, install } = fixture(t);
  const path = join(dir, 'pack.json');
  const original = bundle();
  const replacement = bundle({ version: 2 });
  writeFileSync(path, original);
  const ticket = store.review(readFileSync(path));
  assert.throws(() => store.install(ticket, {
    approve: () => { writeFileSync(path, replacement); return true; }, reread: () => readFileSync(path)
  }), /changed after review/);
  assert.equal(store.report(ticket).installedVersion, null);
  const competing = store.review(replacement);
  install(original);
  assert.throws(() => store.install(competing, { approve: () => true, reread: () => replacement }), /Installation changed/);
  install(replacement);
  assert.throws(() => install(original), /Stale/);
  assert.throws(() => install(replacement), /Stale/);
  assert.equal(store.report(competing).installedVersion, 2);
});

test('a failed update restores the entire projection and leaves private overrides untouched', t => {
  const { db, dir, store, bundle, install, items } = fixture(t);
  const privateFile = join(dir, 'overrides.json');
  writeFileSync(privateFile, 'synthetic override');
  const first = bundle({ items: items.slice(0, 1) });
  const initial = install(first);
  const second = bundle({ version: 2, permissions: ['workspace.read', 'tests.read'] });
  const ticket = store.review(second);
  assert.deepEqual(ticket.addedPermissions, ['tests.read']);
  db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON pack_items WHEN NEW.id='check-tests'
    BEGIN SELECT RAISE(ABORT, 'installation failed'); END`);
  assert.throws(() => store.install(ticket, { approve: () => true, reread: () => second }), /installation failed/);
  assert.deepEqual(store.report(store.review(first)), initial);
  db.exec('DROP TRIGGER fail_second');
  assert.equal(install(second).installedVersion, 2);
  assert.equal(readFileSync(privateFile, 'utf8'), 'synthetic override');
});
