// Scoped to local SQLite state. The revision is durable across connections;
// callbacks clear rendered results synchronously in the owning process.
const listeners=new WeakMap();
const shared=new Map();
function group(db) {
  const file=db.prepare('PRAGMA database_list').all().find(row=>row.name==='main')?.file;
  return file ? [shared,file] : [listeners,db];
}
const exists=(db,name)=>db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);

export function watchVisibility(db,space,fn) {
  const [groups,key]=group(db);
  if (!groups.has(key)) groups.set(key,new Set());
  const entries=groups.get(key);
  const entry={space,fn};
  entries.add(entry);
  return ()=>{
    entries.delete(entry);
    if (!entries.size && groups.get(key)===entries) groups.delete(key);
  };
}
export function refreshVisibility(db,space) {
  const [groups,key]=group(db);
  for (const row of [...(groups.get(key) ?? [])]) if (row.space===space) {
    try { row.fn(); } catch { /* Do not interrupt another view's lock. */ }
  }
}
export function revision(db,space) {
  if (!exists(db,'vault_visibility')) return 0;
  const row=db.prepare('SELECT version,restoring FROM vault_visibility WHERE space=?').get(space);
  if (row?.restoring) throw new Error('Vault recovery incomplete');
  return row?.version ?? 0;
}
export function withdrawn(db,space,digest) {
  return Boolean(exists(db,'vault_withdrawals') &&
    db.prepare('SELECT 1 FROM vault_withdrawals WHERE space=? AND target=?').get(space,digest));
}
