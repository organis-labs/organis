import {createHash, randomUUID} from 'node:crypto';
import {RuntimeError} from './contracts.mjs';

function check(ok) {
  if (!ok) throw new RuntimeError('INVALID_ARGUMENT', 'Invalid mobile message or receipt.');
}
function uuid(id) {
  check(typeof id==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id));
  return id;
}
function permitted(ok) {
  if (!ok) throw new RuntimeError('SCOPE_DENIED','Room access unavailable.');
}

// Offline rehearsal only. Use a private database and synthetic plaintext drafts.
// The trusted host supplies a fresh pairing ID after re-enrollment. The synchronous
// authorize callback checks current membership, role and action grants. A local
// label never grants authority. No credentials, approval proofs or uploads here.
export function mobileOutbox(db, input, authorize) {
  const {realmId,logicalProjectId,deviceId,pairingId,ownerHostId,roomId,participantId}=input;
  const scope=Object.freeze({realmId:uuid(realmId),logicalProjectId:uuid(logicalProjectId),
    deviceId:uuid(deviceId),pairingId:uuid(pairingId),ownerHostId:uuid(ownerHostId),
    roomId:uuid(roomId),participantId:uuid(participantId)});
  const owner=JSON.stringify(scope);
  const pairing=JSON.stringify([realmId,deviceId,pairingId]);
  db.exec(`
    CREATE TABLE IF NOT EXISTS mobile_revoked (pairing TEXT PRIMARY KEY) STRICT;
    CREATE TABLE IF NOT EXISTS mobile_messages (
      command TEXT PRIMARY KEY, owner TEXT NOT NULL, pairing TEXT NOT NULL,
      message TEXT UNIQUE NOT NULL, body TEXT, state TEXT NOT NULL,
      digest TEXT, sequence INTEGER, created TEXT,
      UNIQUE(owner,sequence)
    ) STRICT;
  `);
  const revoked=db.prepare('SELECT 1 FROM mobile_revoked WHERE pairing=?');
  const find=db.prepare('SELECT * FROM mobile_messages WHERE owner=? AND command=?');
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result=fn();
      db.exec('COMMIT');
      return result;
    } catch(error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function allow(action, commandId) {
    permitted(!revoked.get(pairing) && authorize(scope,action,commandId)===true);
  }
  function read(commandId) {
    allow('read',uuid(commandId));
    const row=find.get(owner,commandId);
    permitted(row);
    return row;
  }
  function view(row) {
    return {roomId,participantId,commandId:row.command,messageId:row.message,
      body:row.body,state:row.state,sequence:row.sequence,createdAt:row.created};
  }
  // The client creates one stable commandId per compose operation, before any taps.
  function draft(commandId,body) {
    check(typeof body==='string' && body.trim() && body.isWellFormed() &&
      !body.includes('\0') && Buffer.byteLength(body)<=16384);
    return transaction(()=>{
      allow('read',uuid(commandId));
      allow('draft',commandId);
      const current=find.get(owner,commandId);
      if (current) {
        check(current.body===body);
        return view(current);
      }
      db.prepare("INSERT INTO mobile_messages(command,owner,pairing,message,body,state) VALUES(?,?,?,?,?,'unsent')")
        .run(commandId,owner,pairing,randomUUID(),body);
      return view(read(commandId));
    });
  }
  // Only an explicit user action calls take. Persist uncertainty BEFORE allowing
  // a packet to leave. Reopening the app or refreshing a room never returns one.
  function take(commandId) {
    return transaction(()=>{
      const row=read(commandId);
      allow('send',commandId);
      if (row.state!=='unsent') return null;
      const packet={...scope,commandId,messageId:row.message,body:row.body};
      const digest=createHash('sha256').update(JSON.stringify(packet)).digest('hex');
      db.prepare("UPDATE mobile_messages SET state='uncertain',digest=? WHERE command=?").run(digest,commandId);
      return Object.freeze({...packet,digest});
    });
  }
  // Only the authenticated room-owner adapter may supply a receipt. An empty
  // lookup, timeout or missing ACK is never evidence that a packet was rejected.
  // A terminal rejection requires a new compose operation, never an auto-retry.
  function reconcile(receipt) {
    return transaction(()=>{
      const {commandId,messageId,digest,state,sequence,createdAt}=receipt;
      const row=read(commandId);
      allow('receipt',commandId);
      check(Object.entries(scope).every(([k,v])=>receipt[k]===v) &&
        row.message===messageId && row.digest && row.digest===digest);
      check(state==='acknowledged' ? Number.isSafeInteger(sequence) && sequence>0 &&
        typeof createdAt==='string' && Number.isFinite(Date.parse(createdAt)) &&
        new Date(createdAt).toISOString()===createdAt :
        state==='rejected' && sequence===null && createdAt===null);
      if (row.state!=='uncertain') {
        check(row.state===state && row.sequence===sequence && row.created===createdAt);
        return view(row);
      }
      db.prepare('UPDATE mobile_messages SET state=?,sequence=?,created=? WHERE command=?')
        .run(state,sequence,createdAt,commandId);
      return view(read(commandId));
    });
  }
  function revoke() {
    return transaction(()=>{
      db.prepare('INSERT OR IGNORE INTO mobile_revoked VALUES(?)').run(pairing);
      db.prepare("UPDATE mobile_messages SET body=NULL,state='revoked' WHERE pairing=?").run(pairing);
    });
  }
  return Object.freeze({draft,take,reconcile,revoke,
    status:commandId=>transaction(()=>view(read(commandId)))});
}
