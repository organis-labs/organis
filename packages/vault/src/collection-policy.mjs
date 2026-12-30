import {createHash} from 'node:crypto';

const policies = new WeakMap();
const kinds = new Set(['record','attachment','tombstone']);
const actions = new Set(['read','send','execute']);
const hash = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const validId = value => typeof value === 'string' && value.length > 0 &&
  value.length <= 256 && value.trim() === value && !value.includes('\0');

function requirePolicy(ok) {
  if (!ok) throw new Error('Vault collection policy denied');
}

// Mint in the trusted local process. No policy, grant or device identity comes
// from an event, relay response, or renderer. Revocation is terminal for a handle.
export function collectionPolicy({realmId,logicalProjectId,syncSpace,deviceId,grants={},current=()=>true}) {
  requirePolicy([realmId,logicalProjectId,deviceId].every(validId) &&
    (syncSpace === undefined || validId(syncSpace)) && grants && typeof grants === 'object' && !Array.isArray(grants));
  const rights = new Map();
  for (const [kind,list] of Object.entries(grants)) {
    requirePolicy(kinds.has(kind) && Array.isArray(list) && list.every(action=>actions.has(action)));
    rights.set(kind,new Set(list));
  }
  let revoked = false;
  const listeners = new Set();
  function active() {
    if (!revoked) {
      try { if (current()!==true) policy.revoke(); }
      catch { policy.revoke(); }
    }
    return !revoked;
  }
  const policy = Object.freeze({
    allows(kind,action) { return active() && rights.get(kind)?.has(action) === true; },
    revoke() {
      if (revoked) return;
      revoked = true;
      for (const notify of listeners) {
        try { notify(); } catch { /* one broken view must not prevent other locks */ }
      }
      listeners.clear();
    },
  });
  policies.set(policy,{realmId,logicalProjectId,syncSpace,deviceId,
    active,
    subscribe(fn) {
      requirePolicy(active());
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  });
  return policy;
}

// Existing unscoped callers keep their original API. Once a space is bound,
// omitting the policy on reopen cannot silently downgrade it to legacy mode.
// This marker is local metadata, never an authority or a source of grants.
export function collectionAccess(db,vault,policy) {
  const {realmId,logicalProjectId,syncSpace} = vault;
  const space = hash(syncSpace === undefined ? ['local',realmId,logicalProjectId] : ['sync',syncSpace]);
  const scope = policies.get(policy);
  if (policy !== undefined) {
    requirePolicy(scope?.active() && scope.realmId === realmId && scope.logicalProjectId === logicalProjectId &&
      scope.syncSpace === syncSpace);
    db.exec('CREATE TABLE IF NOT EXISTS vault_collection_scope (space TEXT PRIMARY KEY, owner TEXT NOT NULL) STRICT');
  }
  const owner = scope && hash([realmId,logicalProjectId,scope.deviceId]);
  if (scope) db.prepare('INSERT OR IGNORE INTO vault_collection_scope VALUES (?,?)').run(space,owner);
  const check = () => {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vault_collection_scope'").get();
    const saved = exists ? db.prepare('SELECT owner FROM vault_collection_scope WHERE space=?').get(space) : undefined;
    requirePolicy(saved?.owner === owner);
  };
  check();
  function requireCurrent() {
    check();
    requirePolicy(!scope || scope.active());
  }
  function allows(kind,action) {
    check();
    return !scope || policy.allows(kind,action);
  }
  return {
    // Existing bound callers can still observe a blocked queue after revocation.
    // An old unbound handle must never inspect the newly scoped metadata.
    deviceId:scope?.deviceId,
    requireBound:check,
    requireCurrent,
    allows,
    subscribe:scope?.subscribe,
    require(kind,action) { requirePolicy(allows(kind,action)); },
    requireRead() { requirePolicy(allows('record','read') || allows('attachment','read')); }
  };
}
