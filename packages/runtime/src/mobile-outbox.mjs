import {mobileScope,mobilePacket,uuid,validateBody} from './mobile-packet.mjs';
import {sealMedia,partSize,partDigest,maxEnvelope} from './mobile-attachment.mjs';
import {randomUUID} from 'node:crypto';
import {RuntimeError} from './contracts.mjs';

function check(ok) {
  if (!ok) throw new RuntimeError('INVALID_ARGUMENT', 'Invalid mobile message or receipt.');
}
function permitted(ok) {
  if (!ok) throw new RuntimeError('SCOPE_DENIED','Room access unavailable.');
}

// Offline rehearsal only. Use a private database and synthetic plaintext drafts.
// The trusted host supplies a fresh pairing ID after re-enrollment. The synchronous
// authorize callback checks current membership, role and action grants. A local
// label never grants authority. Only sealed media is staged. No credentials or approval proofs are stored.
export function mobileOutbox(db, input, authorize) {
  const scope=mobileScope(input);
  const {realmId,deviceId,pairingId,roomId,participantId}=scope;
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
    CREATE INDEX IF NOT EXISTS mobile_drafts_by_owner ON mobile_messages(owner) WHERE state='unsent';
  `);
  db.exec(`CREATE TABLE IF NOT EXISTS mobile_media (
    command TEXT PRIMARY KEY REFERENCES mobile_messages(command),record TEXT NOT NULL,
    epoch INTEGER NOT NULL,digest TEXT NOT NULL,envelope TEXT NOT NULL) STRICT`);
  db.exec(`CREATE TABLE IF NOT EXISTS mobile_preparing (
    command TEXT PRIMARY KEY REFERENCES mobile_messages(command),token TEXT NOT NULL) STRICT`);
  db.exec(`CREATE TABLE IF NOT EXISTS mobile_cancelling (
    command TEXT PRIMARY KEY REFERENCES mobile_messages(command)) STRICT`);
  const cancelling=db.prepare('SELECT 1 FROM mobile_cancelling WHERE command=?');
  const pending=db.prepare('SELECT token FROM mobile_preparing WHERE command=?');
  const media=db.prepare('SELECT record AS recordId,epoch,digest,envelope FROM mobile_media WHERE command=?');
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
  async function attach(commandId,vault,epoch,key,type,bytes) {
    function writable() {
      const row=read(commandId);
      allow('attach',commandId);
      check(row.state==='unsent' && !media.get(commandId));
    }
    const token=randomUUID();
    transaction(()=>{
      writable();
      db.prepare('INSERT OR REPLACE INTO mobile_preparing VALUES(?,?)').run(commandId,token);
    });
    const saved=await sealMedia(scope,commandId,vault,epoch,key,type,bytes);
    return transaction(()=>{
      writable();
      check(pending.get(commandId)?.token===token);
      db.prepare('DELETE FROM mobile_preparing WHERE command=?').run(commandId);
      db.prepare('INSERT INTO mobile_media VALUES(?,?,?,?,?)')
        .run(commandId,saved.recordId,saved.epoch,saved.digest,saved.envelope);
      return saved.digest;
    });
  }
  function upload(commandId,{bindPacket=false}={}) {
    return transaction(()=>{
      const row=read(commandId);
      allow('send',commandId);
      check(row.state==='unsent');
      const saved=media.get(commandId);
      check(saved);
      const upload={...scope,commandId,messageId:row.message,...saved};
      if (bindPacket) upload.packetDigest=mobilePacket(scope,commandId,row.message,row.body,saved).digest;
      return upload;
    });
  }
  // A checkpoint is advisory. No bytes are returned without a fresh local grant.
  function uploadPart(commandId,checkpoint=null) {
    return transaction(()=>{
      const row=read(commandId);
      allow('send',commandId);
      check(row.state==='unsent' && !cancelling.get(commandId));
      const offset=checkpoint===null ? 0 : checkpoint.offset;
      check(Number.isSafeInteger(offset) && offset>=0 && offset<maxEnvelope && offset%partSize===0);
      const saved=db.prepare(`SELECT record AS recordId,epoch,digest,length(envelope) AS total,
        substr(envelope,?,?) AS data FROM mobile_media WHERE command=?`).get(offset+1,partSize,commandId);
      check(saved && offset<saved.total && saved.total<=maxEnvelope);
      const packetDigest=mobilePacket(scope,commandId,row.message,row.body,saved).digest;
      if (checkpoint!==null) check(checkpoint.roomId===roomId && checkpoint.commandId===commandId &&
        checkpoint.messageId===row.message && checkpoint.packetDigest===packetDigest && checkpoint.total===saved.total);
      return {...scope,commandId,messageId:row.message,...saved,offset,packetDigest,partDigest:partDigest(saved.data)};
    });
  }
  const sealed=db.prepare('SELECT 1 FROM mobile_media WHERE command=?');
  const attachmentState=command=>pending.get(command)?'preparing':sealed.get(command)?'sealed':null;
  function view(row) {
    const attachment=attachmentState(row.command);
    return {...(cancelling.get(row.command)?{cancelPending:true}:{}),...(attachment?{attachment}:{}),roomId,participantId,commandId:row.command,messageId:row.message,
      body:row.body,state:row.state,sequence:row.sequence,createdAt:row.created};
  }
  // The client creates one stable commandId per compose operation, before any taps.
  function draft(commandId,body) {
    validateBody(body);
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
  function take(commandId,uploadReceipt) {
    return transaction(()=>{
      const row=read(commandId);
      allow('send',commandId);
      if (row.state!=='unsent') return null;
      check(!pending.get(commandId));
      const saved=media.get(commandId);
      const packet=mobilePacket(scope,commandId,row.message,row.body,saved);
      if (uploadReceipt?.packetDigest!==undefined) {
        // A recovered receipt carries no attachment bytes. The immutable packet
        // digest already covers every scope field, both IDs, caption and blob.
        check(Object.keys(uploadReceipt).length===4 && saved && uploadReceipt.packetDigest===packet.digest && uploadReceipt.roomId===roomId &&
          uploadReceipt.commandId===commandId && uploadReceipt.messageId===row.message);
      } else if (saved) check(uploadReceipt?.commandId===commandId && uploadReceipt.messageId===row.message &&
        uploadReceipt.digest===saved.digest && uploadReceipt.recordId===saved.recordId &&
        uploadReceipt.epoch===saved.epoch && Object.entries(scope).every(([k,v])=>uploadReceipt[k]===v));
      db.prepare("UPDATE mobile_messages SET state='uncertain',digest=? WHERE command=?").run(packet.digest,commandId);
      return packet;
    });
  }
  function verifyAttempt(packet) {
    return transaction(()=>{
      const row=read(packet.commandId);
      allow('send',row.command);
      check(row.state==='uncertain' && !cancelling.get(row.command) &&
        row.message===packet.messageId && row.digest===packet.digest &&
        Object.entries(scope).every(([k,v])=>packet[k]===v) &&
        mobilePacket(scope,row.command,row.message,packet.body,packet.attachment).digest===row.digest);
      return true;
    });
  }
  // Persist intent before network I/O. Even an unsent sealed attachment may
  // already be staged on the host. Never treat a lost response as success.
  function cancel(commandId) {
    return transaction(()=>{
      const row=read(commandId);
      allow('cancel',commandId);
      if (!['uncertain','unsent'].includes(row.state)) return null;
      let digest=row.digest;
      if (row.state==='unsent') {
        const saved=media.get(commandId);
        if (!saved) {
          db.prepare('DELETE FROM mobile_preparing WHERE command=?').run(commandId);
          db.prepare("UPDATE mobile_messages SET state='discarded',body=NULL WHERE command=?").run(commandId);
          return null;
        }
        digest=mobilePacket(scope,commandId,row.message,row.body,saved).digest;
        db.prepare("UPDATE mobile_messages SET state='uncertain',digest=? WHERE command=?").run(digest,commandId);
      }
      db.prepare('INSERT OR IGNORE INTO mobile_cancelling VALUES(?)').run(commandId);
      return {...scope,commandId,messageId:row.message,digest};
    });
  }
  // The cursor is a scoped command ID. Terminal rows remain in the ledger,
  // so cancelling or sending the last item on a page does not skip its successor.
  function drafts({after=null,limit=25}={}) {
    check(Number.isSafeInteger(limit) && limit>=1 && limit<=100);
    return transaction(()=>{
      permitted(!revoked.get(pairing));
      let start=0;
      if (after!==null) {
        const anchor=db.prepare('SELECT rowid AS position FROM mobile_messages WHERE owner=? AND command=?')
          .get(owner,uuid(after));
        permitted(anchor);
        allow('read',after);
        start=anchor.position;
      }
      const rows=db.prepare(`SELECT command FROM mobile_messages
        WHERE owner=? AND state='unsent' AND rowid>? ORDER BY rowid LIMIT ?`).all(owner,start,limit+1);
      // Check the lookahead as well. Even a next-page hint reveals a draft.
      for (const row of rows) allow('read',uuid(row.command));
      const items=rows.slice(0,limit).map(({command})=>({
        commandId:command,attachment:attachmentState(command)
      }));
      return {items,next:rows.length>limit?items.at(-1).commandId:null};
    });
  }
  // Discover pending work after process death without returning packet contents.
  function unresolved() {
    return transaction(()=>{
      permitted(!revoked.get(pairing));
      const rows=db.prepare(`SELECT command FROM mobile_messages
        WHERE owner=? AND state='uncertain' ORDER BY rowid`).all(owner);
      return rows.map(({command})=>{
        allow('read',command);
        return {commandId:command,cancelPending:Boolean(cancelling.get(command))};
      });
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
      db.prepare('DELETE FROM mobile_cancelling WHERE command=?').run(commandId);
      if (state==='rejected') db.prepare('DELETE FROM mobile_media WHERE command=?').run(commandId);
      db.prepare('UPDATE mobile_messages SET state=?,sequence=?,created=? WHERE command=?')
        .run(state,sequence,createdAt,commandId);
      return view(read(commandId));
    });
  }
  function revoke() {
    return transaction(()=>{
      db.prepare('INSERT OR IGNORE INTO mobile_revoked VALUES(?)').run(pairing);
      db.prepare('DELETE FROM mobile_cancelling WHERE command IN (SELECT command FROM mobile_messages WHERE pairing=?)').run(pairing);
      db.prepare('DELETE FROM mobile_preparing WHERE command IN (SELECT command FROM mobile_messages WHERE pairing=?)').run(pairing);
      db.prepare('DELETE FROM mobile_media WHERE command IN (SELECT command FROM mobile_messages WHERE pairing=?)').run(pairing);
      db.prepare("UPDATE mobile_messages SET body=NULL,state='revoked' WHERE pairing=?").run(pairing);
    });
  }
  return Object.freeze({draft,drafts,attach,upload,uploadPart,take,verifyAttempt,cancel,unresolved,reconcile,revoke,
    status:commandId=>transaction(()=>view(read(commandId)))});
}
