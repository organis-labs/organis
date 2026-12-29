// Local rehearsal. Both clients must consult the same trusted SQLite authority.
// The host authenticates approvals, snapshots and terminal receipts. No client,
// credentials or command bodies are sent to this module.
import {randomUUID} from 'node:crypto';

const features = new Set(['control','search','handoff','skills','approval']);
const id = v => typeof v==='string' && /^[A-Za-z0-9._-]{1,128}$/.test(v);
const digest = v => typeof v==='string' && /^[a-f0-9]{64}$/.test(v);
function check(ok) {
  if (!ok) throw new Error('Invalid or stale cutover input');
}

export function cutover(db,{realmId,logicalProjectId,feature}) {
  check(id(realmId) && id(logicalProjectId) && features.has(feature));
  const scope=JSON.stringify([realmId,logicalProjectId,feature]);
  db.exec(`
    CREATE TABLE IF NOT EXISTS cutover_owner (
      scope TEXT PRIMARY KEY, writer TEXT NOT NULL, epoch INTEGER NOT NULL, revision INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS cutover_command (
      scope TEXT NOT NULL, command TEXT NOT NULL, digest TEXT NOT NULL, attempt TEXT UNIQUE,
      writer TEXT NOT NULL, epoch INTEGER NOT NULL, state TEXT NOT NULL, PRIMARY KEY(scope,command)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS cutover_history (
      scope TEXT NOT NULL, epoch INTEGER NOT NULL, writer TEXT NOT NULL, revision INTEGER NOT NULL,
      digest TEXT NOT NULL, PRIMARY KEY(scope,epoch)
    ) STRICT;
  `);
  db.prepare("INSERT OR IGNORE INTO cutover_owner VALUES (?,'legacy',1,0)").run(scope);
  const read=db.prepare(`SELECT writer,epoch,revision,
    (SELECT count(*) FROM cutover_command c WHERE c.scope=o.scope AND state='uncertain') AS uncertain
    FROM cutover_owner o WHERE scope=?`);
  const status=()=>({...read.get(scope)});
  const lookup=db.prepare('SELECT * FROM cutover_command WHERE scope=? AND command=?');
  const bump=db.prepare('UPDATE cutover_owner SET revision=revision+1 WHERE scope=?');

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result=fn(status());
      db.exec('COMMIT');
      return result;
    } catch(error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  // Compare two independent, complete snapshots at the same journal position.
  // An intervening write invalidates both snapshots, including on rollback.
  function compare({legacy,organis},current=status()) {
    for (const [source,row] of [['legacy',legacy],['organis',organis]]) {
      check(row?.source===source && row.realmId===realmId && row.logicalProjectId===logicalProjectId &&
        row.feature===feature && row.epoch===current.epoch && row.revision===current.revision &&
        row.complete===true && Number.isSafeInteger(row.count) && row.count>=0 && digest(row.digest));
    }
    return {equal:legacy.count===organis.count && legacy.digest===organis.digest,
      blocked:current.uncertain>0};
  }

  function change(target,snapshots) {
    return transaction(current=>{
      check(target===(current.writer==='legacy'?'organis':'legacy'));
      const {equal,blocked}=compare(snapshots,current);
      check(equal && !blocked);
      db.prepare('INSERT INTO cutover_history VALUES (?,?,?,?,?)')
        .run(scope,current.epoch+1,target,current.revision,snapshots.legacy.digest);
      db.prepare('UPDATE cutover_owner SET writer=?,epoch=epoch+1 WHERE scope=?').run(target,scope);
      return status();
    });
  }

  // Commit uncertainty BEFORE dispatch. Losing the reply (or crashing even
  // before dispatch) can never authorize an automatic repeat.
  function begin({command,inputDigest,writer,epoch,decision}) {
    check(id(command) && digest(inputDigest) && ['approved','denied','expired'].includes(decision));
    return transaction(current=>{
      check(current.writer===writer && current.epoch===epoch);
      const prior=lookup.get(scope,command);
      if (prior) {
        check(prior.digest===inputDigest);
        return {dispatch:false,state:prior.state};
      }
      const dispatch=decision==='approved';
      const state=dispatch?'uncertain':decision;
      const attempt=dispatch?randomUUID():null;
      db.prepare('INSERT INTO cutover_command VALUES (?,?,?,?,?,?,?)')
        .run(scope,command,inputDigest,attempt,writer,epoch,state);
      bump.run(scope);
      return {dispatch,state,attempt};
    });
  }

  // A network timeout is NOT termination evidence. Supply a trusted outcome
  // for the original attempt after reconciling the journal on its source.
  function reconcile({command,inputDigest,writer,epoch,attempt,outcome}) {
    check(id(command) && id(attempt) && ['applied','not-applied'].includes(outcome));
    return transaction(current=>{
      const prior=lookup.get(scope,command);
      check(prior?.attempt===attempt && prior.digest===inputDigest && prior.writer===writer && prior.epoch===epoch);
      if (prior.state===outcome) return false;
      check(prior.state==='uncertain' && writer===current.writer && epoch===current.epoch);
      db.prepare('UPDATE cutover_command SET state=? WHERE scope=? AND command=?').run(outcome,scope,command);
      bump.run(scope);
      return true;
    });
  }
  const unresolved=()=>db.prepare(`SELECT command,attempt,writer,epoch FROM cutover_command
    WHERE scope=? AND state='uncertain' ORDER BY rowid`).all(scope).map(row=>({...row}));
  return Object.freeze({status,compare:snapshots=>compare(snapshots),change,begin,reconcile,unresolved});
}
