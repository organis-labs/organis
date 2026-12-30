import { randomUUID } from 'node:crypto';
import { RuntimeError, RUN_STATES, TERMINAL_STATES } from './contracts.mjs';

const states = new Set([...RUN_STATES, 'action_required', 'approval_expired']);
const silent = new Set(['running', 'queued', 'cancelling']);
function check(ok) {
  if (!ok) throw new RuntimeError('INVALID_ARGUMENT', 'Invalid alert metadata or event order.');
}
function uuid(value) {
  check(typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value));
  return value;
}
function positive(n) {
  check(Number.isSafeInteger(n) && n > 0);
  return n;
}

// One durable feed per explicitly selected attempt on its requesting device.
// The trusted producer supplies a dense per-attempt sequence, never the global
// SQLite events.sequence (which interleaves runs). No raw event bodies here.
export function alertOutbox(db, { realmId, logicalProjectId, deviceId, registrationId, checkoutId, authorize, now = Date.now,
  repairTimeoutMs = 10000 }) {
  check(positive(repairTimeoutMs)<=2147483647);
  const local = registrationId !== undefined || checkoutId !== undefined
    ? { registrationId: uuid(registrationId), checkoutId: uuid(checkoutId) } : {};
  const scope = Object.freeze({ realmId:uuid(realmId), logicalProjectId:uuid(logicalProjectId),
    deviceId:uuid(deviceId), ...local });
  const owner = JSON.stringify(scope);
  function allowed(action) {
    if (authorize(scope, action) !== true) throw new RuntimeError('SCOPE_DENIED', 'Alerts unavailable.');
  }
  allowed('read');
  db.exec(`
    CREATE TABLE IF NOT EXISTS alert_watch (
      owner TEXT NOT NULL, run TEXT NOT NULL, attempt TEXT NOT NULL, due INTEGER NOT NULL,
      PRIMARY KEY(owner,run,attempt)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS alert_event (
      owner TEXT NOT NULL, run TEXT NOT NULL, attempt TEXT NOT NULL,
      seq INTEGER NOT NULL, state TEXT NOT NULL, expires INTEGER,
      PRIMARY KEY(owner,run,attempt,seq)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS alert_expiry (
      owner TEXT NOT NULL, run TEXT NOT NULL, attempt TEXT NOT NULL, seq INTEGER NOT NULL,
      PRIMARY KEY(owner,run,attempt,seq),
      FOREIGN KEY(owner,run,attempt,seq) REFERENCES alert_event(owner,run,attempt,seq) ON DELETE CASCADE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS alert_tail (
      owner TEXT NOT NULL, run TEXT NOT NULL, attempt TEXT NOT NULL, through INTEGER NOT NULL,
      PRIMARY KEY(owner,run,attempt),
      FOREIGN KEY(owner,run,attempt) REFERENCES alert_watch(owner,run,attempt)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS alert_delivery (
      owner TEXT NOT NULL, run TEXT NOT NULL, attempt TEXT NOT NULL,
      seq INTEGER NOT NULL, state TEXT NOT NULL, ticket TEXT UNIQUE NOT NULL, ack INTEGER NOT NULL,
      PRIMARY KEY(owner,run,attempt,seq,state)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS alert_local_only (
      owner TEXT NOT NULL, run TEXT NOT NULL, attempt TEXT NOT NULL,
      PRIMARY KEY(owner,run,attempt),
      FOREIGN KEY(owner,run,attempt) REFERENCES alert_watch(owner,run,attempt)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS alert_inbox_read (
      ticket TEXT PRIMARY KEY REFERENCES alert_delivery(ticket)
    ) STRICT;
  `);
  const watchRow = db.prepare('SELECT due FROM alert_watch WHERE owner=? AND run=? AND attempt=?');
  const latest = db.prepare('SELECT seq,state,expires FROM alert_event WHERE owner=? AND run=? AND attempt=? ORDER BY seq DESC LIMIT 1');
  const tail = db.prepare('SELECT through FROM alert_tail WHERE owner=? AND run=? AND attempt=?');
  const localOnly = db.prepare('SELECT 1 FROM alert_local_only WHERE owner=? AND run=? AND attempt=?');
  const getNotice = db.prepare('SELECT ticket,ack FROM alert_delivery WHERE owner=? AND run=? AND attempt=? AND seq=? AND state=?');
  const ref = ({runId,attemptId}) => [owner,uuid(runId),uuid(attemptId)];
  function transaction(action, fn) {
    allowed(action);
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function watch(ids, deadline) {
    const key = ref(ids);
    transaction('watch',()=>{
      db.prepare('INSERT OR IGNORE INTO alert_watch VALUES (?,?,?,?)').run(...key,positive(deadline));
      check(watchRow.get(...key).due === deadline);
    });
  }
  // Expiry is a one-way observation for a single approval, not a mutable
  // producer event or an OS delivery receipt. Pre-upgrade delivery rows
  // are also evidence that this exact approval was already expired.
  const markExpired=db.prepare('INSERT OR IGNORE INTO alert_expiry VALUES (?,?,?,?)');
  const wasExpired=db.prepare('SELECT 1 FROM alert_expiry WHERE owner=? AND run=? AND attempt=? AND seq=?');
  function expired(key,seq,deadline,time) {
    if (wasExpired.get(...key,seq)) return true;
    if (time<deadline && !getNotice.get(...key,seq,'approval_expired')) return false;
    markExpired.run(...key,seq);
    return true;
  }
  function append(key, event) {
    const {runId,attemptId,sequence,state,expiresAt=null} = event;
    check(Object.keys(event).every(k=>['runId','attemptId','sequence','state','expiresAt'].includes(k)));
    check(runId===key[1] && attemptId===key[2] && states.has(state));
    positive(sequence);
    if (state==='awaiting_approval') positive(expiresAt);
    else check(expiresAt===null);
    check(watchRow.get(...key));
    const prior = db.prepare('SELECT state,expires FROM alert_event WHERE owner=? AND run=? AND attempt=? AND seq=?').get(...key,sequence);
    if (prior) {
      check(prior.state===state && prior.expires===expiresAt);
      if (state==='awaiting_approval') expired(key,sequence,expiresAt,positive(now()));
      return false;
    }
    const last = latest.get(...key);
    if (last && sequence>last.seq && TERMINAL_STATES.includes(last.state)) return false;
    if (TERMINAL_STATES.includes(state)) check(sequence >= (tail.get(...key)?.through ?? 0));
    check(!last || sequence>last.seq || !TERMINAL_STATES.includes(state));
    db.prepare('INSERT INTO alert_event VALUES (?,?,?,?,?,?)').run(...key,sequence,state,expiresAt);
    if (state==='awaiting_approval') expired(key,sequence,expiresAt,positive(now()));
    return true;
  }
  function ingest(event) {
    return transaction('ingest',()=>append(ref(event),event));
  }
  // Only a trusted producer may advertise a per-attempt high-water mark.
  // Commit it before network I/O so a restart cannot resurrect an old approval.
  function advertise(key,through) {
    transaction('ingest',()=>{
      allowed('read');
      positive(through);
      check(watchRow.get(...key) && !localOnly.get(...key));
      const last=latest.get(...key);
      check(!last || !TERMINAL_STATES.includes(last.state) || through<=last.seq);
      db.prepare(`INSERT INTO alert_tail VALUES (?,?,?,?)
        ON CONFLICT(owner,run,attempt) DO UPDATE SET through=max(through,excluded.through)`)
        .run(...key,through);
    });
  }
  function gap(key) {
    let through=Math.max(tail.get(...key)?.through ?? 0,latest.get(...key)?.seq ?? 0);
    let from = 1;
    for (const {seq} of db.prepare('SELECT seq FROM alert_event WHERE owner=? AND run=? AND attempt=? ORDER BY seq').iterate(...key)) {
      if (seq>from) { through=Math.min(through,seq-1); break; }
      from++;
    }
    return from>through ? null : {from,to:Math.min(through,from+99)};
  }
  // One page per attempt per pass. Include gaps discovered by out-of-order
  // delivery even when the last producer announcement never arrived.
  function pendingRepairs() {
    allowed('read');
    const result=[];
    for (const {run,attempt} of db.prepare(`SELECT run,attempt FROM alert_watch
      WHERE owner=? ORDER BY rowid`).iterate(owner)) {
      const key=[owner,run,attempt];
      if (!localOnly.get(...key) && gap(key)) result.push({runId:run,attemptId:attempt});
    }
    return result;
  }
  async function repair(ids, through, readPage) {
    const key=ref(ids);
    if (through!==undefined) advertise(key,through);
    allowed('read');
    allowed('ingest');
    check(watchRow.get(...key) && !localOnly.get(...key));
    const page=gap(key);
    if (!page) return 0;
    const {from,to}=page;
    // Race only the transport. Even a reader that ignores cancellation
    // cannot commit a late page after the caller has moved on.
    const controller=new AbortController();
    const timeout=new RuntimeError('WAIT_TIMEOUT','Alert page timed out.');
    const deadline=performance.now()+repairTimeoutMs;
    let timer,rows;
    try {
      const limit=new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(timeout),repairTimeoutMs);
      });
      const request={...scope,runId:key[1],attemptId:key[2],from,to};
      rows=await Promise.race([limit,readPage(request,{signal:controller.signal})]);
      if (performance.now()>=deadline) throw timeout;
    } catch (error) {
      if (error===timeout) controller.abort();
      throw error;
    } finally {
      clearTimeout(timer);
    }
    return transaction('ingest',()=>{
      allowed('read');
      check(Array.isArray(rows) && rows.length===to-from+1);
      let count=0;
      for (let i=0;i<rows.length;i++) {
        check(rows[i]?.sequence===from+i);
        if (append(key,rows[i])) count++;
      }
      return count;
    });
  }
  async function resumeRepairs(readPage) {
    let inserted=0,failed=0;
    for (const ids of pendingRepairs()) {
      try {
        inserted+=await repair(ids,undefined,readPage);
      } catch (error) {
        if (error?.code==='SCOPE_DENIED') throw new RuntimeError('SCOPE_DENIED','Alerts unavailable.');
        // A disconnected producer must not starve other attempts. Do not
        // forward transport errors, which can contain private endpoint data.
        allowed('read');
        allowed('ingest');
        failed++;
      }
    }
    if (failed) throw new Error('Some alert pages could not be recovered. Retry pending updates.');
    return inserted;
  }
  function current(key,time) {
    const watch = watchRow.get(...key);
    check(watch);
    const last = latest.get(...key);
    const through=tail.get(...key)?.through ?? 0;
    if (through > (last?.seq ?? 0)) {
      // Bind the notice to this announced tail, not to each partial page.
      // Status still reports only the last sequence actually received.
      return {state:'unconfirmed',sequence:last?.seq ?? 0,ticketSequence:through,notify:time>=watch.due};
    }
    let state=last?.state ?? 'unconfirmed';
    if (state==='awaiting_approval' && expired(key,last.seq,last.expires,time)) state='approval_expired';
    if (time>=watch.due && silent.has(state)) state='delayed';
    return {state,sequence:last?.seq ?? 0,notify:!silent.has(state) && (last!==undefined || time>=watch.due)};
  }
  function status(ids) {
    allowed('read');
    const {state,sequence,notify}=current(ref(ids),positive(now()));
    return {state,sequence,notify};
  }
  // Both channels use the same durable ticket for a state transition. OS
  // delivery receipts and explicit in-app reads are independent. Only the
  // current state of each attempt is visible after an offline interval.
  // A local journal projection never opts the user into OS notifications.
  // A live watched attempt already has its own sequence and is not replaced.
  function localTerminal(attempts) {
    check(Array.isArray(attempts) && attempts.length<=100);
    return transaction('local-terminal',()=>{
      const watch=db.prepare('INSERT OR IGNORE INTO alert_watch VALUES (?,?,?,?)');
      const local=db.prepare('INSERT INTO alert_local_only VALUES (?,?,?)');
      for (const {runId,attemptId,state} of attempts) {
        check(TERMINAL_STATES.includes(state));
        const key=ref({runId,attemptId});
        if (!watch.run(...key,Number.MAX_SAFE_INTEGER).changes) continue;
        local.run(...key);
        append(key,{runId,attemptId,state,sequence:1});
      }
    });
  }
  function notices(inApp) {
    return transaction('deliver',()=>{
      if (inApp) allowed('read');
      const time=positive(now()), result=[];
      const insert=db.prepare('INSERT OR IGNORE INTO alert_delivery VALUES (?,?,?,?,?,?,0)');
      const seen=db.prepare('SELECT 1 FROM alert_inbox_read WHERE ticket=?');
      for (const {run,attempt} of db.prepare('SELECT run,attempt FROM alert_watch WHERE owner=? ORDER BY rowid').all(owner)) {
        const key=[owner,run,attempt];
        if (!inApp && localOnly.get(...key)) continue;
        const {state,sequence,notify,ticketSequence=sequence}=current(key,time);
        if (!notify) continue;
        const identity=[...key,ticketSequence,state];
        insert.run(...identity,randomUUID());
        const {ticket,ack}=getNotice.get(...identity);
        if (inApp) result.push({ticket,state,unread:!seen.get(ticket)});
        else if (!ack) result.push({ticket,title:'Organis',body:'Open Organis to view an update.'});
      }
      return result;
    });
  }
  // The OS adapter must replace by ticket on retry, and acknowledge only
  // after accepting delivery. Never send the in-app state to the lock screen.
  const pending=()=>notices(false);
  const inbox=()=>notices(true);
  function acknowledge(ticket) {
    return transaction('deliver',()=>db.prepare('UPDATE alert_delivery SET ack=1 WHERE owner=? AND ticket=? AND ack=0')
      .run(owner,uuid(ticket)).changes===1);
  }
  function open(ticket) {
    allowed('read');
    const row=db.prepare('SELECT run,attempt,seq,state FROM alert_delivery WHERE owner=? AND ticket=?').get(owner,uuid(ticket));
    if (!row) return null;
    const {state,sequence,notify,ticketSequence=sequence}=current([owner,row.run,row.attempt],positive(now()));
    if (!notify || ticketSequence!==row.seq || state!==row.state) return null;
    return {runId:row.run,attemptId:row.attempt,sequence,state};
  }
  function openInApp(ticket) {
    return transaction('deliver',()=>{
      // Recheck scope, sequence and expiry under the same lock as the read
      // receipt. A stale click must not clear a replacement notice.
      const event=open(ticket);
      if (event) db.prepare('INSERT OR IGNORE INTO alert_inbox_read VALUES (?)').run(ticket);
      return event;
    });
  }
  return Object.freeze({watch,ingest,repair,resumeRepairs,status,pending,acknowledge,open,inbox,openInApp,localTerminal});
}
