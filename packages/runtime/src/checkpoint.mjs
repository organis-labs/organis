import {ownsWorkerHold} from './local-claim.mjs';
import {createHash,createCipheriv,createDecipheriv,randomBytes,randomUUID} from 'node:crypto';

function check(ok) {
  if (!ok) throw new Error('Checkpoint unavailable');
}
const amount=n=>Number.isSafeInteger(n) && n>=0;
const id=s=>typeof s==='string' && /^[a-zA-Z0-9._-]{1,128}$/.test(s);

// Inputs come from the trusted observer. No OS settings or process signals.
export function pressureGate(sample,{now,maxAgeMs,minDiskMiB,maxSwapMiBPerMinute}) {
  check([now,maxAgeMs,minDiskMiB,maxSwapMiBPerMinute].every(amount));
  // Direct critical readings justify saving even without a swap baseline.
  // Missing swap information can never open admission.
  const urgent=sample?.level==='critical' || sample?.level==='emergency';
  const fresh=sample && [sample.at,sample.freeDiskMiB,sample.treeMiB].every(amount) &&
    (amount(sample.swapMiBPerMinute) || (urgent && sample.swapMiBPerMinute===null)) &&
    sample.at<=now && now-sample.at<=maxAgeMs;
  const levels=['normal','warning','critical','emergency'];
  let level=fresh && levels.includes(sample.level) ? sample.level : 'unknown';
  if (level==='normal' && (sample.swapMiBPerMinute>=maxSwapMiBPerMinute ||
      sample.freeDiskMiB<minDiskMiB)) level='warning';
  return {level,paused:level!=='normal',checkpoint:level==='critical'||level==='emergency',
    localDisk:level!=='unknown' && sample.freeDiskMiB>=minDiskMiB};
}

const fields=['plan','conversation','gitPatch','completedTools'];
function encode(state) {
  check(state && Object.keys(state).length===fields.length);
  const values=fields.map(k=>state[k]);
  check(values.every(v=>typeof v==='string' && v.length<=262144 && v.isWellFormed()));
  const bytes=Buffer.from(JSON.stringify(values));
  check(bytes.length<=1048576);
  return bytes;
}

async function bounded(load,timeoutMs,signal,remaining) {
  check(Number.isInteger(timeoutMs) && timeoutMs>0 && timeoutMs<=30000);
  const duration=Math.min(timeoutMs,remaining);
  const deadline=performance.now()+duration;
  const controller=new AbortController();
  const stop=()=>controller.abort();
  const timer=setTimeout(stop,duration);
  signal?.addEventListener('abort',stop,{once:true});
  try {
    signal?.throwIfAborted();
    const cancelled=new Promise((_,reject)=>controller.signal.addEventListener('abort',
      ()=>reject(new Error('Checkpoint transfer cancelled')),{once:true}));
    // A synchronous adapter may abort the caller and throw in the same turn.
    // Attach both rejection handlers even when load throws before returning.
    const bytes=await Promise.race([cancelled,Promise.try(load,controller.signal)]);
    check(!controller.signal.aborted && performance.now()<deadline);
    return bytes;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort',stop);
  }
}

// One trusted SQLite authority. The host supplies the secret key, authorization
// and verified process-tree exit evidence. Claims remain external. Restored
// data is inert and never gives the consumer permission to run a command.
const hostTick=()=>Number(process.hrtime.bigint()/1000000n);
export function checkpointStore(db,{realm,project,key,authorize,stopped,now=Date.now,elapsed=hostTick}) {
  check(id(realm) && id(project) && key?.type==='secret' && key.symmetricKeySize===32);
  db.exec(`CREATE TABLE IF NOT EXISTS local_checkpoint(
    realm TEXT,project TEXT,task TEXT,attempt TEXT,source TEXT,target TEXT,
    ticket TEXT PRIMARY KEY,expires INTEGER NOT NULL,state TEXT NOT NULL,body BLOB NOT NULL,
    UNIQUE(realm,project,task,attempt)) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS local_checkpoint_pending
    ON local_checkpoint(realm,project,task) WHERE state='saved';
    CREATE TABLE IF NOT EXISTS checkpoint_clock(
      ticket TEXT PRIMARY KEY REFERENCES local_checkpoint(ticket), observed INTEGER NOT NULL, tick INTEGER, remaining INTEGER
    ) STRICT;
    CREATE TABLE IF NOT EXISTS checkpoint_assignment(
      ticket TEXT PRIMARY KEY REFERENCES local_checkpoint(ticket),
      sourceLease TEXT UNIQUE NOT NULL, destinationAttempt TEXT UNIQUE
    ) STRICT;`);
  const metadata=row=>Buffer.from(JSON.stringify(['checkpoint-v1',realm,project,
    row.task,row.attempt,row.source,row.target,row.ticket,row.expires]));
  // Never grant a pre-upgrade ticket a new lifetime on first use.
  const columns=()=>db.prepare('PRAGMA table_info(checkpoint_clock)').all().map(c=>c.name);
  const clockFields=['tick','remaining'];
  if (clockFields.some(name=>!columns().includes(name))) {
    db.exec('SAVEPOINT checkpoint_upgrade');
    try {
      for (const name of clockFields) if (!columns().includes(name))
        db.exec('ALTER TABLE checkpoint_clock ADD COLUMN '+name+' INTEGER');
      db.exec('RELEASE checkpoint_upgrade');
    } catch (error) {
      db.exec('ROLLBACK TO checkpoint_upgrade; RELEASE checkpoint_upgrade');
      throw error;
    }
  }
  const seed=db.prepare('INSERT INTO checkpoint_clock(ticket,observed,tick,remaining) VALUES (?,?,?,?)');
  // Atomic across controllers. Clamp both the absolute deadline and elapsed
  // budget. A backwards host tick is ambiguous after a reboot, so retire it.
  const advance=db.prepare(`UPDATE checkpoint_clock SET
    observed=min($expires,$time),
    remaining=CASE WHEN tick>$tick THEN 0
      ELSE max(0,min($expires-$time,remaining-($tick-tick))) END,
    tick=$tick WHERE ticket=$ticket AND observed BETWEEN 0 AND $time
      AND tick>=0 AND remaining>=0 RETURNING remaining`);
  function stamp(row,time) {
    const tick=elapsed();
    check(amount(time) && amount(tick));
    return {$ticket:row.ticket,$expires:row.expires,$time:time,$tick:tick};
  }
  function observe(row,time,history) {
    const point=stamp(row,time);
    history?.push(point);
    const result=advance.get(point);
    check(result?.remaining>0);
    return time;
  }
  function restoring(row,fn) {
    const history=[];
    const record=(scope,time)=>observe(scope,time,history);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('SAVEPOINT checkpoint_restore');
      let result;
      try {
        result=fn(permitted(row,'restore',record),()=>record(row,now()));
      } catch (error) {
        // Retain the write lock until the failed pin is undone and a later
        // observation made during exit verification is durable.
        db.exec('ROLLBACK TO checkpoint_restore');
        for (const point of history) advance.get(point);
        db.exec('COMMIT');
        throw error;
      }
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  function permitted(row,action,record=observe) {
    const {task,attempt,source,target,ticket,expires}=row;
    check(authorize(Object.freeze({realm,project,task,attempt,source,target,ticket,expires,action}))===true);
    const time=now();
    if (action!=='save') return record(row,time);
    check(amount(time) && time<expires);
    return time;
  }
  function save({task,attempt,source,target,expires},state,sourceLease,capture,signal) {
    check([task,attempt,source,target].every(id) && amount(expires));
    const ticket=randomUUID();
    const row={task,attempt,source,target,ticket,expires};
    function verifySource() {
      check(id(sourceLease) && source!==target);
      check(ownsWorkerHold(db,sourceLease,source,task,attempt));
      check(db.prepare(`SELECT 1 FROM worker_assignment a
        JOIN worker_reservation r USING(lease) JOIN local_claim c ON c.attempt=a.attempt
        WHERE a.lease=? AND a.attempt=? AND r.task=? AND r.device=? AND c.task=r.task
        AND r.state IN ('active','orphan') AND c.state='claimed'`)
        .get(sourceLease,attempt,task,source));
    }
    const initialTick=elapsed();
    check(amount(initialTick));
    const started=permitted(row,'save');
    if (capture!==undefined) {
      verifySource();
      signal?.throwIfAborted();
      state=capture();
      signal?.throwIfAborted();
    }
    const iv=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',key,iv);
    cipher.setAAD(metadata(row));
    const plain=encode(state);
    try {
      const body=Buffer.concat([iv,cipher.update(plain),cipher.final(),cipher.getAuthTag()]);
      db.exec('BEGIN IMMEDIATE');
      try {
        const at=permitted(row,'save');
        signal?.throwIfAborted();
        check(at>=started);
        // A replacement requires a new, authorized attempt. Keep all original
        // bytes and roll back the status change if the replacement fails.
        db.prepare(`UPDATE local_checkpoint SET state='expired'
          WHERE realm=? AND project=? AND task=? AND state='saved' AND expires<=?
            AND NOT EXISTS (SELECT 1 FROM checkpoint_assignment h
              WHERE h.ticket=local_checkpoint.ticket)`)
          .run(realm,project,task,at);
        db.prepare("INSERT INTO local_checkpoint VALUES (?,?,?,?,?,?,?,?,'saved',?)")
          .run(realm,project,task,attempt,source,target,ticket,expires,body);
        seed.run(ticket,started,initialTick,expires-started);
        observe(row,at);
        if (sourceLease!==undefined) {
          verifySource();
          db.prepare('INSERT INTO checkpoint_assignment(ticket,sourceLease) VALUES (?,?)')
            .run(ticket,sourceLease);
        }
        db.exec('COMMIT');
        return ticket;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } finally {plain.fill(0);}
  }
  const linked=db.prepare('SELECT * FROM checkpoint_assignment WHERE ticket=?');
  // Send only over the trusted control plane. The receiving supervisor
  // independently binds this pin to a client certificate and local policy.
  function replicaPin(ticket,target) {
    check(id(ticket) && id(target));
    const row=db.prepare(`SELECT p.* FROM local_checkpoint p JOIN checkpoint_assignment a USING(ticket)
      WHERE p.realm=? AND p.project=? AND p.ticket=? AND p.target=?
        AND p.state='saved' AND a.destinationAttempt IS NULL`).get(realm,project,ticket,target);
    check(row);
    permitted(row,'inspect');
    return Object.freeze({ticket,target,expires:row.expires,digest:createHash('sha256').update(row.body).digest('hex')});
  }
  async function read(ticket,target,{transfer,timeoutMs=5000,signal}={},assigned=false) {
    if (!assigned && transfer===undefined) transfer=bytes=>bytes;
    check(typeof transfer==='function');
    check(id(ticket) && id(target));
    const row=db.prepare("SELECT * FROM local_checkpoint WHERE realm=? AND project=? AND ticket=? AND target=? AND state='saved'")
      .get(realm,project,ticket,target);
    const assignment=linked.get(ticket);
    check(row && Boolean(assignment)===assigned && !assignment?.destinationAttempt);
    const started=permitted(row,row.source===target?'read':'transfer');
    const window=db.prepare('SELECT remaining FROM checkpoint_clock WHERE ticket=?').get(ticket);
    check(window?.remaining>0);
    let bytes;
    try {
      bytes=await bounded(abort=>transfer(row.body,abort,Object.freeze({ticket,target})),timeoutMs,signal,window.remaining);
    } catch (error) {
      // Keep the transport error, but persist elapsed time even on disconnect
      // or cancellation. Reopening must never extend a witnessed deadline.
      advance.get(stamp(row,now()));
      throw error;
    }
    // Sample before validating the reply so a malformed packet cannot skip
    // the same durable deadline check. Both restore paths share this gate.
    observe(row,now());
    check(bytes instanceof Uint8Array && bytes.length>=28 && bytes.length<=1048604);
    const sealed=Buffer.from(bytes);
    if (assigned) {
      decode(row,sealed,true);
      signal?.throwIfAborted();
      const preparedAt=permitted(row,'prepare');
      check(preparedAt>=started);
      signal?.throwIfAborted();
      // A concurrent controller can pin a successor while the transport
      // waits. An ambiguous launch leaves the checkpoint itself saved.
      check(db.prepare(`SELECT 1 FROM local_checkpoint p
        JOIN checkpoint_assignment a USING(ticket)
        WHERE p.ticket=? AND p.state='saved' AND a.destinationAttempt IS NULL`).get(ticket));
      const {body,...scope}=row;
      return prepared(scope,sealed,signal,preparedAt);
    }
    const state=decode(row,sealed);
    observe(row,now());
    check(stopped({realm,project,task:row.task,attempt:row.attempt,source:row.source})===true);
    return restoring(row,time=>{
      check(time>=started);
      signal?.throwIfAborted();
      // A delayed reply or a second controller cannot consume the same ticket.
      check(db.prepare("UPDATE local_checkpoint SET state='restored' WHERE ticket=? AND state='saved'")
        .run(ticket).changes===1);
      return state;
    });
  }
  function decode(row,sealed,verifyOnly=false) {
    const decipher=createDecipheriv('aes-256-gcm',key,sealed.subarray(0,12));
    decipher.setAAD(metadata(row));
    decipher.setAuthTag(sealed.subarray(-16));
    const plain=decipher.update(sealed.subarray(12,-16));
    try {
      decipher.final();
      if (verifyOnly) return;
      const values=JSON.parse(plain.toString('utf8'));
      return Object.fromEntries(fields.map((k,i)=>[k,values[i]]));
    } finally {plain.fill(0);}
  }
  // Verify a transferred replica before stopping the source. Neither the
  // plaintext nor an execution capability leaves this closure during staging.
  function prepared(row,sealed,signal,preparedAt) {
    const {ticket,task,attempt,source,target}=row;
    let used=false;
    return Object.freeze({
      launch({budget,claims,request,lease,destinationAttempt},spawn) {
        check(!used && typeof spawn==='function' && request.artifact===ticket &&
          request.task===task && request.target===target && id(destinationAttempt) &&
          destinationAttempt!==attempt && id(lease));
        signal?.throwIfAborted();
        // Pin one successor before any launch side effect. An ambiguous
        // launch must never permit a retry under another attempt.
        const pinnedAt=restoring(row,(time,sample)=>{
          check(time>=preparedAt && stopped({realm,project,task,attempt,source})===true);
          // Exit verification may take the last part of the lease. Do not
          // consume the successor slot if the checkpoint is already stale.
          const checked=sample();
          check(checked>=time);
          check(db.prepare(`SELECT 1 FROM checkpoint_assignment h
            JOIN local_checkpoint p USING(ticket)
            JOIN worker_reservation r ON r.lease=h.sourceLease
            JOIN worker_assignment a ON a.lease=r.lease
            JOIN local_claim c ON c.attempt=a.attempt
            WHERE h.ticket=? AND p.state='saved' AND a.attempt=? AND r.state='settled'
              AND c.state IN ('finished','cancelled')`).get(ticket,attempt));
          check(db.prepare(`SELECT 1 FROM worker_reservation r
            JOIN worker_assignment a USING(lease) JOIN local_claim c ON c.attempt=a.attempt
            WHERE a.lease=? AND a.attempt=? AND r.task=? AND r.device=? AND c.command=?
              AND r.state='active' AND r.expires>? AND c.state='claimed'`)
            .get(lease,destinationAttempt,task,target,request.command,checked));
          check(ownsWorkerHold(db,lease,target,task,destinationAttempt));
          check(db.prepare(`UPDATE checkpoint_assignment SET destinationAttempt=?
            WHERE ticket=? AND destinationAttempt IS NULL`).run(destinationAttempt,ticket).changes===1);
          signal?.throwIfAborted();
          return checked;
        });
        used=true;
        return budget.launchPreparedAssigned(lease,claims,request,destinationAttempt,(approved,owned,grant)=>{
          check(db.isTransaction && approved.artifact===ticket && owned===destinationAttempt &&
            linked.get(ticket)?.destinationAttempt===owned);
          const state=decode(row,sealed);
          const time=permitted(row,'restore');
          check(time>=pinnedAt && time<approved.expires && db.prepare(`SELECT 1 FROM worker_reservation
            WHERE lease=? AND state='active' AND expires>?`).get(lease,time));
          signal?.throwIfAborted();
          check(db.prepare(`UPDATE local_checkpoint SET state='restored'
            WHERE ticket=? AND state='saved'`).run(ticket).changes===1);
          return ()=>spawn(approved,owned,Object.freeze(state),grant);
        });
      }
    });
  }
  // The host may lose its ticket cache. Resolve the single pending handoff
  // from the same authority as the reservations; never return decoded state.
  function pendingAssigned(task,target) {
    check(id(task) && id(target));
    const row=db.prepare(`SELECT p.task,p.attempt,p.source,p.target,p.ticket,p.expires,
      h.sourceLease,h.destinationAttempt FROM local_checkpoint p
      JOIN checkpoint_assignment h USING(ticket)
      WHERE p.realm=? AND p.project=? AND p.task=? AND p.target=? AND p.state='saved'`)
      .get(realm,project,task,target);
    if (!row) return null;
    permitted(row,'inspect');
    const source=db.prepare(`SELECT r.state AS reservation,c.state AS claim
      FROM worker_reservation r JOIN worker_assignment a USING(lease)
      JOIN local_claim c ON c.attempt=a.attempt
      WHERE r.lease=? AND a.attempt=? AND r.task=? AND r.device=? AND c.task=r.task`)
      .get(row.sourceLease,row.attempt,task,row.source);
    check(source);
    const settled=source.reservation==='settled' && ['finished','cancelled'].includes(source.claim);
    const phase=row.destinationAttempt?'verify-successor':settled?'source-settled':'verify-source';
    return Object.freeze({...row,phase});
  }
  // Explicit reconciliation only. Never retire an ambiguous successor,
  // release a reservation or remove the saved ciphertext here.
  function retireAssigned(ticket,target) {
    check(id(ticket) && id(target));
    db.exec('BEGIN IMMEDIATE');
    try {
      const row=db.prepare(`SELECT p.task,p.attempt,p.source,p.target,p.ticket,p.expires
        FROM local_checkpoint p JOIN checkpoint_assignment h USING(ticket)
        JOIN worker_reservation r ON r.lease=h.sourceLease
        JOIN worker_assignment a ON a.lease=r.lease JOIN local_claim c ON c.attempt=a.attempt
        WHERE p.realm=? AND p.project=? AND p.ticket=? AND p.target=? AND p.state='saved'
          AND h.destinationAttempt IS NULL AND a.attempt=p.attempt AND r.task=p.task
          AND r.device=p.source AND c.task=p.task AND r.state='settled'
          AND c.state IN ('finished','cancelled')`).get(realm,project,ticket,target);
      check(row);
      const request=Object.freeze({realm,project,...row,action:'retire'});
      check(authorize(request)===true);
      const {task,attempt,source}=row;
      check(stopped({realm,project,task,attempt,source})===true);
      check(authorize(request)===true);
      const time=now();
      check(amount(time));
      const clock=advance.get(stamp(row,time));
      // Old tickets have no elapsed evidence. Only the original absolute
      // deadline permits retiring those after supervisor reconciliation.
      const expired=time>=row.expires || clock?.remaining===0;
      const retired=expired && db.prepare(`UPDATE local_checkpoint SET state='expired'
        WHERE ticket=? AND state='saved' AND NOT EXISTS (
          SELECT 1 FROM worker_reservation WHERE task=? AND state IN ('held','active','orphan'))
        AND EXISTS (SELECT 1 FROM checkpoint_assignment h WHERE h.ticket=?
          AND h.destinationAttempt IS NULL)`).run(ticket,task,ticket).changes===1;
      // A refused retirement must not roll back time already observed.
      db.exec('COMMIT');
      check(retired);
      return true;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  return Object.freeze({save,pendingAssigned,retireAssigned,replicaPin,
    captureAssigned:(task,capture,lease,signal)=>{
      check(id(lease) && typeof capture==='function');
      return save(task,undefined,lease,capture,signal);
    },
    saveAssigned:(task,state,lease)=>{check(id(lease));return save(task,state,lease);},
    restore:(ticket,target,options)=>read(ticket,target,options),
    prepareAssigned:(ticket,target,options)=>read(ticket,target,options,true)});
}

// The controller owns both destinations. Never wait for a cache transfer
// before making a critical checkpoint durable. No process control here.
export function handlePressure(sample,limits,{cache,spill,store,task,capture,signal,sourceLease}) {
  const gate=pressureGate(sample,limits);
  signal?.throwIfAborted();
  if (!gate.paused || gate.level==='unknown') return {gate};
  if (gate.checkpoint) {
    if (!gate.localDisk) return {gate,blocked:'insufficient-disk'};
    if (sourceLease!==undefined)
      return {gate,ticket:store.captureAssigned(task,capture,sourceLease,signal)};
    const state=capture();
    signal?.throwIfAborted();
    return {gate,ticket:store.save(task,state)};
  }
  // Only attempt eviction when the controller has supplied a placement policy.
  if (!spill) return {gate};
  return {gate,transfer:cache.spill({...spill,signal})};
}
