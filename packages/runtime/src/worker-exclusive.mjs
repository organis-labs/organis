// The controller maps every alias of a physical resource to one stable UUID.
// All reads and bindings below run inside the allocator's write transaction.
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export function workerExclusive(db,readExclusive) {
  if (readExclusive!==undefined) db.exec(`
    CREATE TABLE IF NOT EXISTS worker_exclusive_scope (
      lease TEXT PRIMARY KEY REFERENCES worker_reservation(lease), scope TEXT NOT NULL
    ) STRICT;
  `);
  // Check on every admission, including connections opened before enrollment.
  const enabled=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='worker_exclusive_scope'");
  const required=()=>!!enabled.get();
  function inspect(task,device,time,lease='') {
    if (!required()) return {until:Number.MAX_SAFE_INTEGER};
    const invalid={blocked:'exclusive-unknown'};
    if (typeof readExclusive!=='function') return invalid;
    const {at,until,resources}=readExclusive(Object.freeze({task,device})) ?? {};
    if (!Number.isSafeInteger(at) || at<0 || at>time || !Number.isSafeInteger(until) ||
        until<=time || until-at>30000 || !Array.isArray(resources) || resources.length>64) return invalid;
    const ids=new Set(), entries=[];
    for (const item of resources) {
      const {id,kind,available}=item ?? {};
      if (typeof id!=='string' || !uuid.test(id) || ids.has(id) || !['gui','device'].includes(kind)) return invalid;
      if (available!==true) return {blocked:'exclusive-unavailable'};
      ids.add(id);
      entries.push([id,kind]);
    }
    const scope=JSON.stringify(entries.sort());
    if (lease && db.prepare('SELECT scope FROM worker_exclusive_scope WHERE lease=?').get(lease)?.scope!==scope)
      return {blocked:'exclusive-changed'};
    const others=db.prepare(`SELECT scope FROM worker_reservation LEFT JOIN worker_exclusive_scope USING(lease)
      WHERE lease<>? AND state IN ('held','active','orphan')`).all(lease);
    for (const other of others) {
      if (other.scope===null) return invalid;
      if (JSON.parse(other.scope).some(([id])=>ids.has(id))) return {blocked:'exclusive-busy'};
    }
    return {scope,until};
  }
  function bind(lease,scope) {
    if (scope!==undefined) db.prepare('INSERT INTO worker_exclusive_scope VALUES (?,?)').run(lease,scope);
  }
  return {required,inspect,bind};
}
