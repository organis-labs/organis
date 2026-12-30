import {createHash,randomUUID} from 'node:crypto';

import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

// The trusted local process cannot survive a normal reboot. Cache only a
// digest after successful observation, never a network-provided identifier.
let sessionDigest;
function bootDigest(target) {
  if (!sessionDigest) {
    try {
      const options={encoding:'utf8',timeout:5000,maxBuffer:512,windowsHide:true,
        stdio:['ignore','pipe','ignore'],cwd:'/',env:{}};
      let token;
      if (process.platform==='darwin') {
        token=execFileSync('/usr/sbin/sysctl',['-n','kern.bootsessionuuid'],options).trim();
      } else if (process.platform==='linux') {
        token=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
      } else if (process.platform==='win32') {
        const root=String.raw`C:\Windows`;
        check(process.env.SystemRoot?.toLowerCase()===root.toLowerCase());
        const system=root+'\\System32', home=system+'\\WindowsPowerShell\\v1.0';
        const script=String.raw`
$ErrorActionPreference='Stop'
$PSModuleAutoLoadingPreference='None'
Import-Module "$PSHOME\Modules\CimCmdlets\CimCmdlets.psd1" -ErrorAction Stop
$os=@(Get-CimInstance -ClassName Win32_OperatingSystem -Property LastBootUpTime)
if ($os.Count -ne 1) { throw 'Unknown boot' }
[Console]::WriteLine($os[0].LastBootUpTime.ToUniversalTime().Ticks)
`;
        token=execFileSync(home+'\\powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',script],
          {...options,cwd:system,env:{SystemRoot:root,WINDIR:root,PATH:system,PSModulePath:home+'\\Modules'}}).trim();
      }
      check(typeof token==='string' && (process.platform==='win32'
        ? /^[1-9][0-9]{17}$/.test(token)
        : /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(token)));
      sessionDigest=createHash('sha256').update(process.platform+':'+token.toLowerCase()).digest('hex');
    } catch { throw new Error('Cannot verify the local boot session'); }
  }
  return createHash('sha256').update(sessionDigest+':'+target).digest('hex');
}

function sameBoot(db,target) {
  return db.prepare('SELECT digest FROM local_control_boot WHERE target=?').get(target)?.digest===bootDigest(target);
}

// Check live ownership before activation, launch and checkpoint handoff.
// Exit reconciliation must still work after rotation, so settlement uses
// the original attempt and verified stop receipt instead.
export function ownsWorkerHold(db,lease,device,task,attempt) {
  return sameBoot(db,device) && !!db.prepare(`SELECT 1 FROM worker_assignment_control a
    JOIN local_control d ON d.target=? AND d.generation=a.generation AND d.ready=1
    JOIN local_claim_scope s ON s.target=d.target AND s.controller=d.controller AND s.generation=d.generation
    JOIN local_claim c ON c.command=s.command
    WHERE a.lease=? AND (a.controller IS NULL OR a.controller=d.controller)
      AND c.attempt=? AND c.task=? AND c.state='claimed'`).get(device,lease,identifier(attempt),task);
}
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
  CREATE TABLE IF NOT EXISTS local_claim_time (
    command TEXT PRIMARY KEY REFERENCES local_claim(command), observed INTEGER NOT NULL CHECK(observed>=0)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS local_claim_elapsed (
    command TEXT PRIMARY KEY REFERENCES local_claim(command),
    tick INTEGER NOT NULL CHECK(tick>=0), remaining INTEGER NOT NULL CHECK(remaining>=0)
  ) STRICT;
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
  CREATE TABLE IF NOT EXISTS local_control_boot (
    target TEXT PRIMARY KEY REFERENCES local_control(target), digest TEXT NOT NULL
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
  const digest=bootDigest(target);
  const remember=()=>db.prepare(`INSERT INTO local_control_boot VALUES (?,?)
    ON CONFLICT(target) DO UPDATE SET digest=excluded.digest`).run(target,digest);
  const read=()=>db.prepare('SELECT controller,generation,ready FROM local_control WHERE target=?').get(target);
  function current() {
    const row=read();
    check(!row || sameBoot(db,target));
    return row;
  }
  function unchanged(expected) {
    const row=current();
    check(row && row.controller===expected.controller && row.generation===expected.generation);
    return row;
  }
  function enroll(controller) {
    return atomic(db,()=>{
      db.prepare('INSERT INTO local_control VALUES (?,?,1,1)').run(target,identifier(controller));
      remember();
      return current();
    });
  }
  function rotate(prior,next) {
    check(Number.isSafeInteger(prior.generation+1));
    db.prepare('UPDATE local_control SET controller=?,generation=generation+1,ready=0 WHERE target=?')
      .run(identifier(next),target);
    db.prepare(`UPDATE local_claim SET state='revoked' WHERE state IN ('pending','approved')
      AND command IN (SELECT command FROM local_claim_scope WHERE target=?)`).run(target);
    remember();
    return current();
  }
  // Recheck under the write lock so two starting processes rotate only once.
  if (read() && !sameBoot(db,target)) atomic(db,()=>{
    const row=read();
    if (row && !sameBoot(db,target)) rotate(row,row.controller);
  });
  function replace(expected,next) {
    return atomic(db,()=>rotate(unchanged(expected),next));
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

// Use the host monotonic clock, not a process-relative performance origin.
const hostTick=()=>Number(process.hrtime.bigint()/1000000n);
export function localClaims(db,{target,controller,generation,permitted,verifyExit,requestStop,resolveDirectory,
  now=Date.now,elapsed=hostTick}) {
  identifier(target);
  identifier(controller);
  check(Number.isSafeInteger(generation) && generation>0);
  schema(db);
  const read=db.prepare('SELECT hash,state,attempt FROM local_claim WHERE command=?');
  const insert=db.prepare('INSERT INTO local_claim VALUES (?,?,?,?,NULL)');
  const update=db.prepare('UPDATE local_claim SET state=?,attempt=? WHERE command=?');

  // Compare only observations for this exact command. Never infer the age of
  // a pending pre-upgrade grant from a new process clock or another request.
  const priorTime=db.prepare(`SELECT observed,tick,remaining FROM local_claim_time
    JOIN local_claim_elapsed USING(command) WHERE command=?`);
  const stamp=db.prepare('UPDATE local_claim_time SET observed=? WHERE command=?');
  const saveElapsed=db.prepare('UPDATE local_claim_elapsed SET tick=?,remaining=? WHERE command=?');
  function clock(req,prior) {
    const tick=elapsed(),observed=now();
    check(Number.isSafeInteger(observed) && observed>=0 && Number.isSafeInteger(tick) && tick>=0);
    let remaining=Math.max(0,req.expires-observed);
    if (prior) {
      // Never restore time spent before a restart, or extend an already
      // shortened window when either clock stalls.
      remaining=tick<prior.tick || observed<prior.observed ? 0 :
        Math.max(0,Math.min(remaining,prior.remaining-(tick-prior.tick)));
    }
    return {observed,tick,remaining};
  }
  function record(command,time) {
    stamp.run(time.observed,command);
    saveElapsed.run(time.tick,time.remaining,command);
  }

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
    check(typeof spawn==='function');
    return launchPrepared(input,attempt,(req,owned)=>()=>spawn(req,owned));
  }
  function launchPrepared(input,attempt,prepare) {
    const req=normalize(input,generation);
    check(typeof prepare==='function' && pendingLaunch.delete(identifier(attempt)));
    return atomic(db,()=>{
      check(sameBoot(db,target));
      const row=read.get(req.command);
      check(row?.hash===req.hash && row.attempt===attempt && row.state==='claimed');
      check(req.target===target && req.controller===controller &&
        db.prepare(`SELECT 1 FROM local_control WHERE target=? AND controller=?
          AND generation=? AND ready=1`).get(target,controller,generation));
      const previous=priorTime.get(req.command);
      check(previous);
      const time=clock(req,previous);
      check(time.remaining>0 && permitted(req)===true);
      if (req.checkout) {
        check(db.prepare(`SELECT 1 FROM local_directory_writer WHERE target=? AND identity=? AND command=?`)
          .get(target,directory(req),req.command));
      }
      const ready=clock(req,time);
      check(ready.remaining>0);
      // Final policy and reservation checks can consume the remaining grant
      // even with a stalled wall clock. Keep both phases under the same lock.
      const spawn=prepare(req,attempt);
      check(typeof spawn==='function' && clock(req,ready).remaining>0);
      // The supervisor must launch synchronously while replacement is fenced.
      // Even a throw after spawning leaves the original claim in force.
      const handle=spawn();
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
        check(sameBoot(db,target));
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
        const time=clock(req);
        insert.run(req.command,req.hash,req.task,time.remaining?'pending':'expired');
        db.prepare('INSERT INTO local_claim_time VALUES (?,?)').run(req.command,time.observed);
        db.prepare('INSERT INTO local_claim_elapsed VALUES (?,?,?)').run(req.command,time.tick,time.remaining);
        db.prepare('INSERT INTO local_claim_scope VALUES (?,?,?,?)')
          .run(req.command,target,controller,generation);
      } else {
        check(row.hash===req.hash);
        const change=(state,id=row.attempt)=>update.run(state,id,req.command);
        if (['pending','approved'].includes(row.state)) {
          const previous=priorTime.get(req.command);
          const time=clock(req,previous);
          if (previous) record(req.command,time);
          if (!previous || !time.remaining) change('expired');
          else if (action==='cancel') change('cancelled');
          else if (action==='reject') change('rejected');
          else if (action==='revoke') change('revoked');
          else if (action==='approve' && row.state==='pending') change('approved');
          else if (action==='claim' && row.state==='approved') {
            check(permitted(req)===true);
            const identity=req.checkout ? directory(req) : null;
            const after=clock(req,time);
            if (!after.remaining) change('expired');
            else {
              record(req.command,after);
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
  // Reconcile committed cancellation intent after losing the live handle.
  // The supervisor must identify the original tree without trusting a PID.
  // Its synchronous notification is idempotent and never proves termination.
  function retryStops() {
    check(typeof requestStop==='function');
    return atomic(db,()=>{
      check(sameBoot(db,target) && db.prepare(`SELECT 1 FROM local_control
        WHERE target=? AND controller=? AND generation=? AND ready=1`).get(target,controller,generation));
      const pending=db.prepare(`SELECT c.command,c.attempt,c.hash FROM local_claim c
        JOIN local_claim_scope s USING(command) WHERE c.state='cancelling'
        AND s.target=? AND s.controller=? AND s.generation=? ORDER BY c.command`)
        .all(target,controller,generation);
      return pending.map(({command,attempt,hash})=>{
        identifier(command);
        identifier(attempt);
        check(/^[a-f0-9]{64}$/.test(hash));
        let requested=false;
        try { requested=requestStop(command,attempt,hash)===true; }
        catch { /* The original cancellation remains pending for retry. */ }
        return {attempt,requested};
      });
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
    launch,launchPrepared,retryStops,
    cancel:r=>transition(r,'cancel'),
    // The trusted exit verifier must match the exact owned process tree.
    stopped:(r,id)=>{
      const result=transition(r,'stopped',identifier(id));
      if (result.state==='finished' || result.state==='cancelled') pendingLaunch.delete(result.attempt);
      return result;
    }
  });
}

// The host supplies the complete project request list independently of the
// database. Retain only expected hashes and routing IDs, never raw arguments.
export function claimSnapshotReader({realmId,logicalProjectId,target,controller,generation,requests}) {
  [realmId,logicalProjectId,target,controller].forEach(identifier);
  check(Number.isSafeInteger(generation) && generation>0 &&
    Array.isArray(requests) && requests.length<=100000);
  const expected=new Map();
  for (const input of requests) {
    const req=normalize(input,generation);
    check(req.target===target && req.controller===controller && !expected.has(req.command));
    expected.set(req.command,{task:req.task,hash:req.hash});
  }
  const decisions=new Map([['finished','approved'],['rejected','denied'],
    ['expired','expired'],['cancelled','cancelled'],['revoked','revoked']]);
  return (db,header)=>{
    check(db.isTransaction && header.source==='organis' && header.feature==='approval' &&
      header.hostId===target && header.realmId===realmId && header.logicalProjectId===logicalProjectId &&
      header.position===generation && header.total===expected.size);
    check(db.prepare(`SELECT 1 FROM local_control WHERE target=? AND controller=?
      AND generation=? AND ready=1`).get(target,controller,generation));
    for (const table of ['local_claim_scope','local_checkout_writer','local_directory_writer']) {
      check(!db.prepare('PRAGMA foreign_key_check('+table+')').get());
    }
    // A local claim has no project field. Require complete coverage of a
    // dedicated target ledger. Never select a subset based on task names.
    const query=db.prepare(`SELECT c.command,c.task,c.hash,c.state,c.attempt,
      s.target,s.controller,s.generation,w.command AS checkout,d.command AS directory
      FROM local_claim c LEFT JOIN local_claim_scope s USING(command)
      LEFT JOIN local_checkout_writer w USING(command)
      LEFT JOIN local_directory_writer d USING(command)
      WHERE s.target=? OR s.target IS NULL LIMIT 100001`);
    const rows=[];
    for (const row of query.iterate(target)) {
      const bound=expected.get(row.command);
      check(bound && bound.hash===row.hash && bound.task===row.task && row.target===target &&
        row.controller===controller && row.generation===generation &&
        row.checkout===null && row.directory===null && decisions.has(row.state));
      if (row.attempt!==null) {
        check(['finished','cancelled'].includes(row.state) &&
          /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(row.attempt));
      } else check(row.state!=='finished');
      rows.push({id:row.command,decision:decisions.get(row.state),inputDigest:row.hash});
    }
    check(rows.length===expected.size);
    return rows;
  };
}
