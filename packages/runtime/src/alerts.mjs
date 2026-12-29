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
export function alertOutbox(db, { realmId, logicalProjectId, deviceId, authorize, now = Date.now }) {
  const scope = Object.freeze({ realmId:uuid(realmId), logicalProjectId:uuid(logicalProjectId), deviceId:uuid(deviceId) });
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
    CREATE TABLE IF NOT EXISTS alert_delivery (
      owner TEXT NOT NULL, run TEXT NOT NULL, attempt TEXT NOT NULL,
      seq INTEGER NOT NULL, state TEXT NOT NULL, ticket TEXT UNIQUE NOT NULL, ack INTEGER NOT NULL,
      PRIMARY KEY(owner,run,attempt,seq,state)
    ) STRICT;
  `);
  const watchRow = db.prepare('SELECT due FROM alert_watch WHERE owner=? AND run=? AND attempt=?');
  const latest = db.prepare('SELECT seq,state,expires FROM alert_event WHERE owner=? AND run=? AND attempt=? ORDER BY seq DESC LIMIT 1');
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
      return false;
    }
    const last = latest.get(...key);
    if (last && sequence>last.seq && TERMINAL_STATES.includes(last.state)) return false;
    check(!last || sequence>last.seq || !TERMINAL_STATES.includes(state));
    db.prepare('INSERT INTO alert_event VALUES (?,?,?,?,?,?)').run(...key,sequence,state,expiresAt);
    return true;
  }
  function ingest(event) {
    return transaction('ingest',()=>append(ref(event),event));
  }
  // Repair one bounded gap per call. An advertised tail detects missing final
  // events. The callback is injected by a trusted adapter, outside the write lock.
  async function repair(ids, through, readPage) {
    const key = ref(ids);
    allowed('read');
    check(watchRow.get(...key));
    positive(through);
    let from = 1;
    for (const {seq} of db.prepare('SELECT seq FROM alert_event WHERE owner=? AND run=? AND attempt=? ORDER BY seq').iterate(...key)) {
      if (seq>from) { through=Math.min(through,seq-1); break; }
      from++;
    }
    if (from>through) return 0;
    const to = Math.min(through,from+99);
    const rows = await readPage({...scope,runId:key[1],attemptId:key[2],from,to});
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
  function current(key,time) {
    const watch = watchRow.get(...key);
    check(watch);
    const last = latest.get(...key);
    let state=last?.state ?? 'unconfirmed';
    if (state==='awaiting_approval' && time>=last.expires) state='approval_expired';
    if (time>=watch.due && silent.has(state)) state='delayed';
    return {state,sequence:last?.seq ?? 0,notify:!silent.has(state) && (last!==undefined || time>=watch.due)};
  }
  function status(ids) {
    allowed('read');
    return current(ref(ids),positive(now()));
  }
  // The OS adapter must replace by ticket on retry, and acknowledge only
  // after accepting delivery. Only current notices survive an offline interval.
  function pending() {
    return transaction('deliver',()=>{
      const time=positive(now()), result=[];
      for (const {run,attempt} of db.prepare('SELECT run,attempt FROM alert_watch WHERE owner=?').all(owner)) {
        const key=[owner,run,attempt];
        const {state,sequence,notify}=current(key,time);
        if (!notify) continue;
        const identity=[...key,sequence,state];
        db.prepare('INSERT OR IGNORE INTO alert_delivery VALUES (?,?,?,?,?,?,0)').run(...identity,randomUUID());
        const row=getNotice.get(...identity);
        if (!row.ack) result.push({ticket:row.ticket,title:'Organis',body:'Open Organis to view an update.'});
      }
      return result;
    });
  }
  function acknowledge(ticket) {
    return transaction('deliver',()=>db.prepare('UPDATE alert_delivery SET ack=1 WHERE owner=? AND ticket=? AND ack=0')
      .run(owner,uuid(ticket)).changes===1);
  }
  function open(ticket) {
    allowed('read');
    const row=db.prepare('SELECT run,attempt,seq,state FROM alert_delivery WHERE owner=? AND ticket=?').get(owner,uuid(ticket));
    if (!row) return null;
    const {state,sequence}=current([owner,row.run,row.attempt],positive(now()));
    if (sequence!==row.seq || state!==row.state) return null;
    return {runId:row.run,attemptId:row.attempt,sequence,state};
  }
  return Object.freeze({watch,ingest,repair,status,pending,acknowledge,open});
}
