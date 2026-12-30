// Local rehearsal. Both clients must consult the same trusted SQLite authority.
// The host authenticates approvals, snapshots and terminal receipts. No client,
// credentials or command bodies are sent to this module.
import {paritySnapshot} from './cutover-parity.mjs';
import {createHash,randomUUID} from 'node:crypto';

const features = new Set(['control','search','handoff','skills','approval']);
const id = v => typeof v==='string' && /^[A-Za-z0-9._-]{1,128}$/.test(v);
const digest = v => typeof v==='string' && /^[a-f0-9]{64}$/.test(v);
function check(ok) {
  if (!ok) throw new Error('Invalid or stale cutover input');
}

export function cutover(db,scope,witness) {
  return authority(db,scope,true,witness);
}

// Recovery must never bootstrap a new authority after losing the old journal.
export function resumeCutover(db,scope,witness) {
  check(witness);
  return authority(db,scope,false,witness);
}

function authority(db,{realmId,logicalProjectId,feature},initialize,witness) {
  check(id(realmId) && id(logicalProjectId) && features.has(feature));
  const scope=JSON.stringify([realmId,logicalProjectId,feature]);
  // The host supplies an independently retained checkpoint database.
  // Never enroll an existing journal from its own recovery image.
  const pinned=witness!==undefined;
  function independent() {
    check(witness && witness!==db && witness.isTransaction===false);
    if (db.location()) check(witness.location() && db.location()!==witness.location());
    for (const store of [db,witness]) {
      check(store.prepare('PRAGMA main.synchronous').get().synchronous>=2);
      const mode=store.prepare('PRAGMA main.journal_mode').get().journal_mode;
      check(mode!=='off' && (mode!=='memory' || !store.location()));
    }
  }
  function fingerprint() {
    const hash=createHash('sha256');
    for (const [table,order] of [['owner','scope'],['command','command'],['history','epoch']]) {
      hash.update(table);
      for (const row of db.prepare(
        `SELECT * FROM main.cutover_${table} WHERE scope=? ORDER BY ${order}`).iterate(scope)) {
        hash.update(JSON.stringify(row));
      }
    }
    return hash.digest('hex');
  }
  function verify() {
    independent();
    const prior=fingerprint();
    check(witness.prepare('SELECT stamp FROM main.cutover_witness WHERE scope=?').get(scope)?.stamp===prior);
    return prior;
  }
  if (pinned) independent();
  let supportsPin;
  db.exec('BEGIN IMMEDIATE');
  try {
    const tables=db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table'
      AND name IN ('cutover_owner','cutover_command','cutover_history')`).get().n;
    if (!tables && initialize) {
      db.exec(`
        CREATE TABLE cutover_owner (
          scope TEXT PRIMARY KEY, writer TEXT NOT NULL, epoch INTEGER NOT NULL, revision INTEGER NOT NULL, journal TEXT
        ) STRICT;
        CREATE TABLE cutover_command (
          scope TEXT NOT NULL, command TEXT NOT NULL, digest TEXT NOT NULL, attempt TEXT UNIQUE,
          writer TEXT NOT NULL, epoch INTEGER NOT NULL, state TEXT NOT NULL, PRIMARY KEY(scope,command)
        ) STRICT;
        CREATE TABLE cutover_history (
          scope TEXT NOT NULL, epoch INTEGER NOT NULL, writer TEXT NOT NULL, revision INTEGER NOT NULL,
          digest TEXT NOT NULL, PRIMARY KEY(scope,epoch)
        ) STRICT;
      `);
    } else check(tables===3);
    supportsPin=db.prepare('PRAGMA main.table_info(cutover_owner)').all().some(row=>row.name==='journal');
    check(!pinned || supportsPin);
    if (!db.prepare('SELECT 1 FROM cutover_owner WHERE scope=?').get(scope)) {
      check(initialize && !db.prepare('SELECT 1 FROM cutover_command WHERE scope=?').get(scope)
        && !db.prepare('SELECT 1 FROM cutover_history WHERE scope=?').get(scope));
      if (pinned) {
        db.prepare("INSERT INTO cutover_owner VALUES (?,'legacy',1,0,?)").run(scope,randomUUID());
        witness.exec('CREATE TABLE IF NOT EXISTS main.cutover_witness (scope TEXT PRIMARY KEY,stamp TEXT NOT NULL) STRICT');
        check(witness.prepare('INSERT INTO main.cutover_witness VALUES (?,?)').run(scope,fingerprint()).changes===1);
      } else {
        db.prepare("INSERT INTO cutover_owner(scope,writer,epoch,revision) VALUES (?,'legacy',1,0)").run(scope);
      }
    }
    db.exec('COMMIT');
  } catch(error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }

  // One revision per decision and one more per confirmed outcome. Check
  // both journals in the same snapshot, including on already-open handles.
  const read=db.prepare(`SELECT o.writer,o.epoch,o.revision,c.uncertain
    FROM cutover_owner o JOIN (
      SELECT total(state='uncertain') AS uncertain,
        count(*)+total(state IN ('applied','not-applied')) AS revisions,
        total(state NOT IN ('denied','expired','uncertain','applied','not-applied','historical','cancelled','revoked')
          OR (state='uncertain' AND epoch<>owner.bound)
          OR epoch<1 OR epoch>owner.bound OR writer<>iif(epoch%2=1,'legacy','organis')
          OR (attempt IS NULL)<>(state IN ('denied','expired','historical','cancelled','revoked'))) AS invalid
      FROM cutover_command JOIN (SELECT epoch AS bound FROM cutover_owner WHERE scope=:scope) owner
      WHERE scope=:scope
    ) c
    WHERE o.scope=:scope ${supportsPin ? (pinned?'AND o.journal IS NOT NULL':'AND o.journal IS NULL') : ''}
      AND o.epoch>=1 AND o.writer=iif(o.epoch%2=1,'legacy','organis')
      AND o.revision=c.revisions AND c.invalid=0
      AND (SELECT count(*) FROM cutover_history h WHERE h.scope=o.scope AND h.epoch BETWEEN 2 AND o.epoch
        AND h.writer=iif(h.epoch%2=1,'legacy','organis') AND h.revision BETWEEN 0 AND o.revision)=o.epoch-1
      AND NOT EXISTS (SELECT 1 FROM cutover_history h WHERE h.scope=o.scope
        AND (h.epoch<2 OR h.epoch>o.epoch))`);
  const localStatus=()=>{
    const row=read.get({scope});
    check(row);
    return {...row};
  };
  const status=()=>transaction(current=>current,true);
  status();
  const lookup=db.prepare('SELECT * FROM cutover_command WHERE scope=? AND command=?');
  const bump=db.prepare('UPDATE cutover_owner SET revision=revision+1 WHERE scope=?');

  function transaction(fn,readOnly=false) {
    db.exec(readOnly?'BEGIN':'BEGIN IMMEDIATE');
    try {
      const prior=pinned ? verify() : null;
      const result=fn(localStatus());
      if (pinned && !readOnly) {
        localStatus();
        independent();
        // Advance the independent copy first. If the local commit fails,
        // no dispatch grant escapes and the next open requires repair.
        check(witness.prepare('UPDATE main.cutover_witness SET stamp=? WHERE scope=? AND stamp=?')
          .run(fingerprint(),scope,prior).changes===1);
      }
      db.exec('COMMIT');
      return result;
    } catch(error) {
      if (db.isTransaction) db.exec('ROLLBACK');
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

  // A historical approval says the claim finished, not that its effects
  // succeeded. Reserve its ID without fabricating an execution receipt.
  function reserveApprovals(current,rows,expected) {
    check(feature==='approval' && Array.isArray(rows) && rows.length<=100000);
    const checkpoint={realmId,logicalProjectId,feature,epoch:current.epoch,revision:current.revision};
    const records=rows.map(({id,decision,inputDigest})=>({id,decision,inputDigest}));
    const verified=paritySnapshot(checkpoint,'organis',{...checkpoint,source:'organis',
      complete:true,count:records.length,rows:records});
    check(verified.digest===expected.digest && verified.count===expected.count);
    const insert=db.prepare('INSERT INTO cutover_command VALUES (?,?,?,NULL,?,?,?)');
    for (const {id,decision,inputDigest} of records) {
      const prior=lookup.get(scope,id);
      if (prior) {
        check(prior.digest===inputDigest && (decision==='approved'
          ? ['historical','applied'].includes(prior.state) : prior.state===decision));
        continue;
      }
      insert.run(scope,id,inputDigest,current.writer,current.epoch,
        decision==='approved'?'historical':decision);
      bump.run(scope);
    }
    check(db.prepare('SELECT count(*) AS n FROM cutover_command WHERE scope=?').get(scope).n===records.length);
  }

  function change(target,snapshots,approvalRows) {
    return transaction(current=>{
      check(target===(current.writer==='legacy'?'organis':'legacy'));
      const pair={legacy:{...snapshots.legacy},organis:{...snapshots.organis}};
      const {equal,blocked}=compare(pair,current);
      check(equal && !blocked);
      if (feature==='approval') reserveApprovals(current,approvalRows,pair.organis);
      else check(approvalRows===undefined);
      db.prepare('INSERT INTO cutover_history VALUES (?,?,?,?,?)')
        .run(scope,current.epoch+1,target,current.revision,pair.legacy.digest);
      db.prepare('UPDATE cutover_owner SET writer=?,epoch=epoch+1 WHERE scope=?').run(target,scope);
      return localStatus();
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
  const unresolved=()=>transaction(()=>db.prepare(`
    SELECT command,attempt,writer,epoch FROM cutover_command
    WHERE scope=? AND state='uncertain' ORDER BY rowid
  `).all(scope).map(row=>({...row})),true);
  return Object.freeze({status,compare:snapshots=>compare(snapshots),change,begin,reconcile,unresolved});
}
