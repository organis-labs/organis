import { createHash, verify } from 'node:crypto';
import { RuntimeError } from './contracts.mjs';

// Synthetic, product-owned content only. No arbitrary prompts, file names,
// provider settings or tool implementations enter a device's shared catalog.
export const skillTemplates = Object.freeze({
  'review-changes': 'Compare the proposed change with its stated goal.',
  'check-tests': 'List the checks performed and any checks still required.',
  'evidence-guide': 'Cite the evidence supporting each decision.'
});
const permissions = ['workspace.read', 'tests.read'];
const platforms = ['darwin', 'linux', 'win32'];
const tools = ['codex', 'claude'];
const hash = value => createHash('sha256').update(value).digest('hex');
const revision = value => Number.isSafeInteger(value) && value > 0;
function requirePack(ok, message = 'Invalid skill pack.') {
  if (!ok) throw new RuntimeError('INVALID_ARGUMENT', message);
}
function fields(value, names) {
  requirePack(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name)));
}
function subset(values, allowed) {
  requirePack(Array.isArray(values) && new Set(values).size === values.length &&
    values.every(value => allowed.includes(value)));
}
function readBundle(bytes, publicKey) {
  requirePack(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= 64 * 1024);
  let bundle;
  try { bundle = JSON.parse(bytes.toString('utf8')); } catch { requirePack(false); }
  fields(bundle, ['manifest', 'signature']);
  const { manifest, signature } = bundle;
  requirePack(bytes.equals(Buffer.from(JSON.stringify(bundle))) && typeof signature === 'string');
  const sig = Buffer.from(signature, 'base64');
  requirePack(sig.length === 64 && sig.toString('base64') === signature &&
    verify(null, Buffer.from(JSON.stringify(manifest)), publicKey, sig), 'Invalid skill pack signature.');
  fields(manifest, ['schema', 'id', 'source', 'license', 'redistributable', 'version',
    'os', 'tool', 'minToolApi', 'permissions', 'items']);
  requirePack(manifest.schema === 'organis-pack-v1' && manifest.id === 'review-basics' &&
    manifest.source === 'organis-fixtures' && manifest.license === 'CC0-1.0' &&
    manifest.redistributable === true, 'Unreviewed provenance or redistribution terms.');
  requirePack(revision(manifest.version) && tools.includes(manifest.tool) && revision(manifest.minToolApi));
  subset(manifest.os, platforms);
  subset(manifest.permissions, permissions);
  requirePack(manifest.os.length && Array.isArray(manifest.items) && manifest.items.length);
  const seen = new Set();
  for (const item of manifest.items) {
    fields(item, ['id', 'content', 'sha256']);
    requirePack(typeof item.id === 'string' && Object.hasOwn(skillTemplates, item.id) &&
      !seen.has(item.id) && item.content === skillTemplates[item.id] && item.sha256 === hash(item.content),
    'Unknown or altered template.');
    seen.add(item.id);
    Object.freeze(item);
  }
  for (const array of [manifest.os, manifest.permissions, manifest.items]) Object.freeze(array);
  return { manifest: Object.freeze(manifest), digest: hash(bytes) };
}

// Local simulation. The host supplies a trusted public key and a private
// target descriptor. The package cannot select a device or grant permissions.
function validateTarget({ deviceId, os, tool, toolApi, publicKey }) {
  requirePack(typeof deviceId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(deviceId));
  requirePack(platforms.includes(os) && tools.includes(tool) && revision(toolApi));
  requirePack(publicKey?.type === 'public' && publicKey.asymmetricKeyType === 'ed25519');
}

// Called inside a caller-owned read transaction. No schema setup or writes.
// Only the fixture pack is supported. Unknown slots cannot be silently omitted.
export function readSkillSnapshot(db, { deviceId, os, tool, toolApi, publicKey }) {
  validateTarget({ deviceId, os, tool, toolApi, publicKey });
  requirePack(db.isTransaction, 'A consistent read snapshot is required.');
  const slots = db.prepare(`SELECT id,bundle FROM pack_slots
    WHERE device=? AND tool=? LIMIT 2`).all(deviceId,tool);
  const rows = db.prepare(`SELECT pack,id,content FROM pack_items
    WHERE device=? AND tool=? LIMIT ?`).all(deviceId,tool,Object.keys(skillTemplates).length+1);
  requirePack(slots.length > 0, 'No skill pack installed.');
  requirePack(slots.length === 1 && slots[0].id === 'review-basics', 'Unexpected skill inventory.');
  const current = readBundle(Buffer.from(slots[0].bundle),publicKey);
  const {manifest} = current;
  requirePack(manifest.tool === tool && manifest.os.includes(os) && manifest.minToolApi <= toolApi,
    'Incompatible skill pack.');
  requirePack(rows.length === manifest.items.length && manifest.items.every(item =>
    rows.some(row => row.pack === manifest.id && row.id === item.id && row.content === item.content)),
    'Installed items differ from the signed package.');
  return Object.freeze(current);
}

export function skillPackStore(db, { deviceId, os, tool, toolApi, publicKey }, { initialize = true } = {}) {
  validateTarget({ deviceId, os, tool, toolApi, publicKey });
  const target = Object.freeze({ deviceId, os, tool, toolApi });
  const reviewed = new WeakMap();
  const used = new WeakSet();
  // Existing CLI profiles must never recreate a lost version history.
  const count = db.prepare(`SELECT count(*) AS n FROM sqlite_schema
    WHERE type='table' AND name IN ('pack_slots','pack_items')`).get().n;
  requirePack(count === 2 || (count === 0 && initialize === true), 'Incomplete skill pack profile.');
  if (count === 0) db.exec(`
    CREATE TABLE IF NOT EXISTS pack_slots (
      device TEXT NOT NULL, tool TEXT NOT NULL, id TEXT NOT NULL, bundle BLOB NOT NULL,
      PRIMARY KEY(device, tool, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS pack_items (
      device TEXT NOT NULL, tool TEXT NOT NULL, pack TEXT NOT NULL, id TEXT NOT NULL, content TEXT NOT NULL,
      PRIMARY KEY(device, tool, pack, id),
      FOREIGN KEY(device, tool, pack) REFERENCES pack_slots(device, tool, id)
    ) STRICT;
  `);
  const slot = db.prepare('SELECT bundle FROM pack_slots WHERE device=? AND tool=? AND id=?');
  const items = db.prepare('SELECT id,content FROM pack_items WHERE device=? AND tool=? AND pack=? ORDER BY id');
  function installed(id) {
    const row = slot.get(deviceId, tool, id);
    if (!row) return null;
    const bundle = readBundle(Buffer.from(row.bundle), publicKey);
    requirePack(bundle.manifest.id === id && bundle.manifest.tool === tool, 'Misplaced skill pack.');
    return bundle;
  }

  // Never mix a signed slot from one revision with rows from another.
  function snapshot() {
    const id = 'review-basics';
    requirePack(!db.prepare(`SELECT 1 FROM pack_slots WHERE device=? AND tool=? AND id<>?
      UNION ALL SELECT 1 FROM pack_items WHERE device=? AND tool=? AND pack<>? LIMIT 1`)
      .get(deviceId,tool,id,deviceId,tool,id), 'Unexpected skill inventory.');
    const current = installed(id);
    const rows = items.all(deviceId,tool,id);
    return { current, projection: hash(JSON.stringify(rows)),
      actual: new Map(rows.map(row => [row.id, row.content])) };
  }

  function readSnapshot() {
    db.exec('BEGIN');
    try {
      const state = snapshot();
      db.exec('COMMIT');
      return state;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  function describe({ current, actual }) {
    const applied = [], missing = [], changed = [];
    for (const { id, content } of current?.manifest.items ?? []) {
      if (!actual.has(id)) missing.push(id);
      else if (actual.get(id) !== content) changed.push(id);
      else applied.push(id);
      actual.delete(id);
    }
    const compatible = current ? current.manifest.os.includes(os) && current.manifest.minToolApi <= toolApi : null;
    return Object.freeze({ id: 'review-basics', tool, installedVersion: current?.manifest.version ?? null,
      compatible, applied: Object.freeze(applied), missing: Object.freeze(missing),
      changed: Object.freeze(changed), unexpectedCount: actual.size });
  }

  function review(bytes) {
    const { manifest, digest } = readBundle(bytes, publicKey);
    requirePack(manifest.os.includes(os) && manifest.tool === tool && manifest.minToolApi <= toolApi,
      'Incompatible skill pack.');
    const state = readSnapshot();
    const addedPermissions = manifest.permissions.filter(p => !state.current?.manifest.permissions.includes(p));
    const ticket = Object.freeze({ target, manifest, digest, previous: state.current?.digest ?? null,
      current: describe(state), addedPermissions: Object.freeze(addedPermissions) });
    // The projection may contain private local names. Keep its fingerprint
    // in process, off the ticket and out of all user-facing reports.
    reviewed.set(ticket, state.projection);
    return ticket;
  }

  function compare(ticket, { current, actual }) {
    const { manifest, digest } = ticket;
    const applied = [], missing = [];
    for (const { id, content } of manifest.items) {
      (current?.digest === digest && actual.get(id) === content ? applied : missing).push(id);
      actual.delete(id);
    }
    return { deviceId, tool, id: manifest.id, version: manifest.version,
      installedVersion: current?.manifest.version ?? null, applied, missing, unexpectedCount: actual.size };
  }

  function report(ticket) {
    requirePack(reviewed.has(ticket), 'Wrong device review.');
    return compare(ticket, readSnapshot());
  }

  function inventory() {
    return describe(readSnapshot());
  }

  function install(ticket, { approve, reread }) {
    requirePack(reviewed.has(ticket) && !used.has(ticket), 'Review required.');
    used.add(ticket);
    requirePack(typeof approve === 'function' && typeof reread === 'function', 'Explicit approval required.');
    const { manifest, digest, previous } = ticket;
    const key = [deviceId, tool, manifest.id];
    requirePack(approve(ticket) === true, 'Explicit approval required.');
    const bytes = reread();
    requirePack(Buffer.isBuffer(bytes) && bytes.length <= 64 * 1024);
    const copy = Buffer.from(bytes);
    requirePack(readBundle(copy, publicKey).digest === digest, 'Package changed after review.');
    db.exec('BEGIN IMMEDIATE');
    try {
      const { current, projection } = snapshot();
      requirePack((current?.digest ?? null) === previous && reviewed.get(ticket) === projection, 'Installation changed after review.');
      requirePack(!current || manifest.version > current.manifest.version, 'Stale skill pack version.');
      db.prepare(`INSERT INTO pack_slots VALUES (?,?,?,?)
        ON CONFLICT(device,tool,id) DO UPDATE SET bundle=excluded.bundle`).run(...key, copy);
      db.prepare('DELETE FROM pack_items WHERE device=? AND tool=? AND pack=?').run(...key);
      const write = db.prepare('INSERT INTO pack_items VALUES (?,?,?,?,?)');
      for (const item of manifest.items) write.run(...key, item.id, item.content);
      const result = compare(ticket, snapshot());
      requirePack(!result.missing.length && !result.unexpectedCount, 'Incomplete installation.');
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  // Use only authenticated bytes from the current slot, never the potentially
  // damaged projection. Keep one read snapshot for all comparisons.
  function selected() {
    db.exec('BEGIN');
    try {
      const current = readSkillSnapshot(db,{...target,publicKey});
      db.exec('COMMIT');
      return current;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  return Object.freeze({ review, report, install, inventory, selected });
}
