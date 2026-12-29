import {createHash,randomUUID} from 'node:crypto';

// Single local authority. Trusted callers supply authenticated
// decisions and a synchronous permission check. No execution or relay here.
const fields=['command','requester','task','target','controller','artifact','args','expires'];
function check(ok) {
  if (!ok) throw new Error('Invalid or conflicting claim');
}
function identifier(s) {
  check(typeof s==='string' && /^[a-zA-Z0-9._-]{1,128}$/.test(s));
  return s;
}
function normalize(input,generation) {
  const scoped=Object.hasOwn(input ?? {},'checkout');
  check(input && Object.keys(input).length===fields.length+Number(scoped) && fields.every(k=>Object.hasOwn(input,k)));
  const values=fields.map(k=>input[k]);
  values.slice(0,6).forEach(identifier);
  const args=values[6];
  check(Array.isArray(args) && args.length<=128);
  values[6]=Object.freeze(Array.from(args,s=>{
    check(typeof s==='string' && s.length<=4096 && s.isWellFormed() && !s.includes('\0'));
    return s;
  }));
  check(Number.isSafeInteger(values[7]) && values[7]>0);
  if (scoped) values.push(identifier(input.checkout));
  const hash=createHash('sha256').update(JSON.stringify([generation,...values])).digest('hex');
  return Object.freeze({...Object.fromEntries(fields.map((k,i)=>[k,values[i]])),...(scoped ? {checkout:values[8]} : {}),hash});
}

function schema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS local_claim (
    command TEXT PRIMARY KEY, hash TEXT NOT NULL, task TEXT NOT NULL,
    state TEXT NOT NULL, attempt TEXT UNIQUE
  ) STRICT;
  CREATE UNIQUE INDEX IF NOT EXISTS local_claim_active ON local_claim(task)
    WHERE state IN ('claimed','cancelling');
  CREATE TABLE IF NOT EXISTS local_checkout_writer (
    checkout TEXT PRIMARY KEY, command TEXT UNIQUE NOT NULL REFERENCES local_claim(command)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS local_directory_writer (
    target TEXT NOT NULL, identity TEXT NOT NULL, command TEXT UNIQUE NOT NULL REFERENCES local_claim(command),
    PRIMARY KEY (target,identity)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS local_control (
    target TEXT PRIMARY KEY, controller TEXT NOT NULL, generation INTEGER NOT NULL,
    ready INTEGER NOT NULL CHECK (ready IN (0,1))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS local_claim_scope (
    command TEXT PRIMARY KEY REFERENCES local_claim(command), target TEXT NOT NULL,
    controller TEXT NOT NULL, generation INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS local_claim_target ON local_claim_scope(target,generation);`);
}

function atomic(db,fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result=fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// Only a trusted supervisor can enroll or replace a controller. An old
// connection cannot adopt a newer generation, even after switching back.
export function claimControl(db,target) {
  schema(db);
  identifier(target);
  const current=()=>db.prepare('SELECT controller,generation,ready FROM local_control WHERE target=?').get(target);
  function unchanged(expected) {
    const row=current();
    check(row && row.controller===expected.controller && row.generation===expected.generation);
    return row;
  }
  function enroll(controller) {
    return atomic(db,()=>{
      db.prepare('INSERT INTO local_control VALUES (?,?,1,1)').run(target,identifier(controller));
      return current();
    });
  }
  function replace(expected,next) {
    return atomic(db,()=>{
      const prior=unchanged(expected);
      check(Number.isSafeInteger(prior.generation+1));
      db.prepare('UPDATE local_control SET controller=?,generation=generation+1,ready=0 WHERE target=?')
        .run(identifier(next),target);
      db.prepare(`UPDATE local_claim SET state='revoked' WHERE state IN ('pending','approved')
        AND command IN (SELECT command FROM local_claim_scope WHERE target=?)`).run(target);
      return current();
    });
  }
  function recover(expected,verify) {
    return atomic(db,()=>{
      const row=unchanged(expected);
      check(!row.ready);
      check(!db.prepare(`SELECT 1 FROM local_claim LEFT JOIN local_claim_scope USING(command)
        WHERE state IN ('claimed','cancelling') AND (target=? OR target IS NULL)`).get(target));
      check(verify(Object.freeze({target,...row}))===true);
      db.prepare('UPDATE local_control SET ready=1 WHERE target=?').run(target);
      return current();
    });
  }
  return Object.freeze({current,enroll,replace,recover});
}

export function localClaims(db,{target,controller,generation,permitted,verifyExit,resolveDirectory,now=Date.now}) {
  identifier(target);
  identifier(controller);
  check(Number.isSafeInteger(generation) && generation>0);
  schema(db);
  const read=db.prepare('SELECT hash,state,attempt FROM local_claim WHERE command=?');
  const insert=db.prepare('INSERT INTO local_claim VALUES (?,?,?,?,NULL)');
  const update=db.prepare('UPDATE local_claim SET state=?,attempt=? WHERE command=?');

  // The controller resolves the live directory. Never accept a filesystem
  // identity from the transfer document or use a re-linkable ID as its proxy.
  function directory(req) {
    check(typeof resolveDirectory==='function');
    const identity=resolveDirectory(req.checkout,target);
    check(typeof identity==='string' && /^[0-9]+:[1-9][0-9]*$/.test(identity));
    return identity;
  }

  // Volatile by design. A restarted controller can inspect the persisted
  // claim, but cannot reconstruct the right to invoke a launch callback.
  const pendingLaunch=new Set();
  function launch(input,attempt,spawn) {
    const req=normalize(input,generation);
    check(typeof spawn==='function' && pendingLaunch.delete(identifier(attempt)));
    return atomic(db,()=>{
      const row=read.get(req.command);
      check(row?.hash===req.hash && row.attempt===attempt && row.state==='claimed');
      check(req.target===target && req.controller===controller &&
        db.prepare(`SELECT 1 FROM local_control WHERE target=? AND controller=?
          AND generation=? AND ready=1`).get(target,controller,generation));
      const time=now();
      check(Number.isSafeInteger(time) && time>=0 && time<req.expires && permitted(req)===true);
      if (req.checkout) {
        check(db.prepare(`SELECT 1 FROM local_directory_writer WHERE target=? AND identity=? AND command=?`)
          .get(target,directory(req),req.command));
      }
      const after=now();
      check(Number.isSafeInteger(after) && after>=time && after<req.expires);
      // The supervisor must launch synchronously while replacement is fenced.
      // Even a throw after spawning leaves the original claim in force.
      const handle=spawn(req,attempt);
      check(handle && typeof handle.then!=='function');
      return handle;
    });
  }

  function transition(input,action,attempt=null) {
    const req=normalize(input,generation);
    check(req.target===target && req.controller===controller);
    return atomic(db,()=>{
      const row=read.get(req.command);
      if (action!=='stopped') {
        check(db.prepare(`SELECT 1 FROM local_control WHERE target=? AND controller=?
          AND generation=? AND ready=1`).get(target,controller,generation));
        check(!db.prepare(`SELECT 1 FROM local_claim LEFT JOIN local_claim_scope USING(command)
          WHERE target IS NULL AND state IN ('claimed','cancelling')`).get());
      }
      if (row) check(db.prepare(`SELECT 1 FROM local_claim_scope WHERE command=? AND target=?
          AND controller=? AND generation=?`).get(req.command,target,controller,generation));
      let acquired=false;
      if (!row) {
        check(action==='submit');
        insert.run(req.command,req.hash,req.task,'pending');
        db.prepare('INSERT INTO local_claim_scope VALUES (?,?,?,?)')
          .run(req.command,target,controller,generation);
      } else {
        check(row.hash===req.hash);
        const change=(state,id=row.attempt)=>update.run(state,id,req.command);
        if (['pending','approved'].includes(row.state)) {
          const time=now();
          check(Number.isSafeInteger(time) && time>=0);
          if (time>=req.expires) change('expired');
          else if (action==='cancel') change('cancelled');
          else if (action==='reject') change('rejected');
          else if (action==='revoke') change('revoked');
          else if (action==='approve' && row.state==='pending') change('approved');
          else if (action==='claim' && row.state==='approved') {
            check(permitted(req)===true);
            const identity=req.checkout ? directory(req) : null;
            const after=now();
            check(Number.isSafeInteger(after) && after>=time);
            if (after>=req.expires) change('expired');
            else {
              change('claimed',randomUUID());
              if (req.checkout) {
                // A pre-upgrade writer has no trusted path identity. Wait for
                // its verified exit before granting another checkout claim.
                check(!db.prepare(`SELECT 1 FROM local_checkout_writer w
                  LEFT JOIN local_directory_writer d USING(command)
                  LEFT JOIN local_claim_scope s USING(command)
                  WHERE d.command IS NULL AND (s.target=? OR s.target IS NULL)`).get(target));
                db.prepare('INSERT INTO local_directory_writer VALUES (?,?,?)').run(target,identity,req.command);
                db.prepare('INSERT INTO local_checkout_writer VALUES (?,?)').run(req.checkout,req.command);
              }
              acquired=true;
            }
          }
        } else if (['claimed','cancelling'].includes(row.state)) {
          if (action==='cancel' || action==='revoke') change('cancelling');
          if (action==='stopped' && row.attempt===attempt) {
            check(typeof verifyExit==='function' && verifyExit(req,attempt)===true);
            db.prepare('DELETE FROM local_directory_writer WHERE command=?').run(req.command);
            db.prepare('DELETE FROM local_checkout_writer WHERE command=?').run(req.command);
            change(row.state==='claimed'?'finished':'cancelled');
          }
        }
      }
      const result=read.get(req.command);
      // A successful claim reserves the task; launch rechecks it. A lost reply
      // leaves the task reserved until trusted termination evidence arrives.
      return {state:result.state,attempt:result.attempt,acquired};
    });
  }
  return Object.freeze({
    submit:r=>transition(r,'submit'),
    approve:r=>transition(r,'approve'),
    reject:r=>transition(r,'reject'),
    revoke:r=>transition(r,'revoke'),
    claim:r=>{
      const result=transition(r,'claim');
      if (result.acquired) pendingLaunch.add(result.attempt);
      return result;
    },
    launch,
    cancel:r=>transition(r,'cancel'),
    // The trusted exit verifier must match the exact owned process tree.
    stopped:(r,id)=>{
      const result=transition(r,'stopped',identifier(id));
      if (result.state==='finished' || result.state==='cancelled') pendingLaunch.delete(result.attempt);
      return result;
    }
  });
}
