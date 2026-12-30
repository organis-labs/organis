import {selection,reviewedDetails} from './mobile-details.mjs';
import {randomUUID,createHash} from 'node:crypto';
import {mobileScope,mobilePacket,uuid,validateBody} from './mobile-packet.mjs';
import {blobDigest,openMedia,partDigest,partSize,maxEnvelope} from './mobile-attachment.mjs';
import {RuntimeError} from './contracts.mjs';

function check(ok) {
  if (!ok) throw new RuntimeError('INVALID_ARGUMENT','Invalid room request.');
}
function allow(ok) {
  if (!ok) throw new RuntimeError('SCOPE_DENIED','Room access unavailable.');
}
// Synthetic plaintext only. Bind each handle to an authenticated host session,
// never to client-supplied packet fields. The host resolves current membership
// on each operation. Writing a message conveys no permission to run a task.
export function mobileRoom(db, session, resolveRole, control) {
  const scope=mobileScope(session);
  const {realmId,logicalProjectId,deviceId,pairingId,ownerHostId,roomId,participantId}=scope;
  const room=JSON.stringify([realmId,logicalProjectId,ownerHostId,roomId]);
  const pairing=JSON.stringify([realmId,ownerHostId,deviceId,pairingId]);
  const sender=JSON.stringify([pairing,participantId]);
  db.exec(`
    CREATE TABLE IF NOT EXISTS room_revocations(pairing TEXT PRIMARY KEY) STRICT;
    CREATE TABLE IF NOT EXISTS room_registry(room TEXT PRIMARY KEY) STRICT;
    CREATE TABLE IF NOT EXISTS room_run_notices(
      ticket TEXT PRIMARY KEY, room TEXT NOT NULL, sender TEXT NOT NULL,
      command TEXT NOT NULL, run TEXT NOT NULL, attempt TEXT NOT NULL,
      seq INTEGER NOT NULL, state TEXT NOT NULL, opened INTEGER NOT NULL DEFAULT 0,
      UNIQUE(room,sender,command,run,attempt,seq,state)) STRICT;
    CREATE TABLE IF NOT EXISTS room_entries(
      room TEXT NOT NULL REFERENCES room_registry(room), seq INTEGER NOT NULL,
      sender TEXT NOT NULL, participant TEXT NOT NULL, command TEXT NOT NULL,
      message TEXT NOT NULL, body TEXT NOT NULL, digest TEXT NOT NULL, created TEXT NOT NULL,
      PRIMARY KEY(room,seq), UNIQUE(room,command), UNIQUE(room,message)
    ) STRICT;
  `);
  db.exec(`CREATE TABLE IF NOT EXISTS room_media (
    room TEXT NOT NULL,sender TEXT NOT NULL,command TEXT NOT NULL,message TEXT NOT NULL,
    record TEXT NOT NULL,epoch INTEGER NOT NULL,digest TEXT NOT NULL,envelope TEXT NOT NULL,
    PRIMARY KEY(room,sender,command)) STRICT`);
  db.exec(`CREATE TABLE IF NOT EXISTS room_rejections (
    room TEXT NOT NULL,sender TEXT NOT NULL,command TEXT NOT NULL,
    message TEXT NOT NULL,digest TEXT NOT NULL,
    PRIMARY KEY(room,sender,command)) STRICT`);
  // Optional binding for senders that can compute the complete packet before
  // staging. Existing unbound uploads remain ineligible for explicit resume.
  db.exec(`CREATE TABLE IF NOT EXISTS room_upload_intent(
      room TEXT NOT NULL,sender TEXT NOT NULL,command TEXT NOT NULL,packet TEXT NOT NULL,
      PRIMARY KEY(room,sender,command)) STRICT;
    CREATE TRIGGER IF NOT EXISTS room_upload_removed AFTER DELETE ON room_media BEGIN
      DELETE FROM room_upload_intent WHERE room=OLD.room AND sender=OLD.sender AND command=OLD.command;
    END;`);
  db.exec(`CREATE TABLE IF NOT EXISTS room_upload_part(
    room TEXT NOT NULL,sender TEXT NOT NULL,command TEXT NOT NULL,message TEXT NOT NULL,
    packet TEXT NOT NULL,binding TEXT NOT NULL,total INTEGER NOT NULL,offset INTEGER NOT NULL,data TEXT NOT NULL,
    PRIMARY KEY(room,sender,command,offset)) STRICT`);
  const partial=db.prepare(`SELECT message,packet,binding,total,offset+length(data) AS next FROM room_upload_part
    WHERE room=? AND sender=? AND command=? ORDER BY offset DESC LIMIT 1`);
  const clearParts=db.prepare('DELETE FROM room_upload_part WHERE room=? AND sender=? AND command=?');
  const intent=db.prepare('SELECT packet FROM room_upload_intent WHERE room=? AND sender=? AND command=?');
  const rejected=db.prepare('SELECT * FROM room_rejections WHERE room=? AND sender=? AND command=?');
  const staged=db.prepare('SELECT record AS recordId,epoch,digest,message FROM room_media WHERE room=? AND sender=? AND command=?');
  const find=db.prepare('SELECT * FROM room_entries WHERE room=? AND command=?');
  db.exec(`CREATE TABLE IF NOT EXISTS room_owners(
      room TEXT PRIMARY KEY REFERENCES room_registry(room), sender TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS room_members(
      room TEXT NOT NULL REFERENCES room_owners(room), sender TEXT NOT NULL,
      participant TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('reader','writer','removed')),
      revision INTEGER NOT NULL CHECK(revision>0), PRIMARY KEY(room,sender)
    ) STRICT;`);
  const owner=db.prepare('SELECT sender FROM room_owners WHERE room=?');
  const member=db.prepare('SELECT role,revision FROM room_members WHERE room=? AND sender=?');
  function registered() {
    const exists=!!db.prepare('SELECT 1 FROM room_registry WHERE room=?').get(room);
    // Never take ownership of an existing externally governed room.
    if (exists) allow(owner.get(room)?.sender===sender);
    return exists;
  }
  function managedExists() { return access('create',registered); }
  function createManaged(initialReader) {
    return access('create',()=>{
      if (registered()) return false;
      db.prepare('INSERT INTO room_registry VALUES(?)').run(room);
      db.prepare('INSERT INTO room_owners VALUES(?,?)').run(room,sender);
      if (initialReader!==undefined) updateMember(initialReader,'reader',0);
      return true;
    });
  }
  // Host only. Resolve the selected account to an authenticated pairing before
  // calling this method. Neither the sender nor target can supply their own role.
  function setMember(target,role,revision) {
    return access('manage',()=>updateMember(target,role,revision));
  }
  function updateMember(target,role,revision) {
    check(['reader','writer','removed'].includes(role));
    check(Number.isSafeInteger(revision) && revision>=0 && revision<Number.MAX_SAFE_INTEGER);
    const next=mobileScope(target);
    allow(next.realmId===realmId && next.logicalProjectId===logicalProjectId &&
      next.ownerHostId===ownerHostId && next.roomId===roomId);
    const link=JSON.stringify([realmId,ownerHostId,next.deviceId,next.pairingId]);
    const key=JSON.stringify([link,next.participantId]);
    allow(link!==pairing && next.participantId!==participantId);
    const previous=member.get(room,key);
    allow((previous?.revision??0)===revision && previous?.role!=='removed');
    if (role==='removed') allow(previous);
    else {
      allow(!db.prepare('SELECT 1 FROM room_revocations WHERE pairing=?').get(link));
      allow(!db.prepare(`SELECT 1 FROM room_members WHERE room=? AND sender<>?
        AND ((role<>'removed' AND participant=?) OR json_extract(sender,'$[0]')=?)`).get(room,key,next.participantId,link));
      const ceiling=resolveRole(next);
      allow(ceiling==='owner' || ceiling==='writer' || (role==='reader' && ceiling==='reader'));
    }
    db.prepare(`INSERT INTO room_members VALUES(?,?,?,?,?)
      ON CONFLICT(room,sender) DO UPDATE SET role=excluded.role,revision=excluded.revision`)
      .run(room,key,next.participantId,role,revision+1);
    if (role!=='writer') {
      db.prepare('DELETE FROM room_upload_part WHERE room=? AND sender=?').run(room,key);
      db.prepare(`DELETE FROM room_media AS a WHERE room=? AND sender=?
        AND NOT EXISTS(SELECT 1 FROM room_entries e WHERE e.room=a.room AND e.command=a.command
          AND e.sender=a.sender AND e.message=a.message)`).run(room,key);
    }
    return {participantId:next.participantId,role,revision:revision+1};
  }
  function members() {
    return access('manage',()=>db.prepare(`SELECT participant AS participantId,role,revision
      FROM room_members WHERE room=? AND role<>'removed' ORDER BY participant`).all(room));
  }
  // Opaque aliases belong to an exact room and pairing. A new pairing for
  // the same participant must never inherit a draft or a previous inbox.
  db.exec(`CREATE TABLE IF NOT EXISTS room_aliases(
      room TEXT NOT NULL REFERENCES room_owners(room), recipient TEXT NOT NULL,
      alias TEXT NOT NULL UNIQUE, PRIMARY KEY(room,recipient)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS room_mentions(
      room TEXT NOT NULL, recipient TEXT NOT NULL, seq INTEGER NOT NULL,
      seen INTEGER NOT NULL DEFAULT 0 CHECK(seen IN (0,1)),
      PRIMARY KEY(room,recipient,seq),
      FOREIGN KEY(room,seq) REFERENCES room_entries(room,seq)
    ) STRICT;`);
  function available(key) {
    const [link,id]=JSON.parse(key);
    const [,,deviceId,pairingId]=JSON.parse(link);
    if (key===sender || db.prepare('SELECT 1 FROM room_revocations WHERE pairing=?').get(link)) return false;
    if (owner.get(room)?.sender!==key && !['writer','reader'].includes(member.get(room,key)?.role)) return false;
    const target=mobileScope({...scope,participantId:id,deviceId,pairingId});
    return ['owner','writer','reader'].includes(resolveRole(target));
  }
  function mentionTargets() {
    return access('write',()=>{
      const managed=owner.get(room);
      allow(managed);
      const rows=db.prepare("SELECT sender FROM room_members WHERE room=? AND role<>'removed' ORDER BY participant").all(room);
      const list=[];
      for (const {sender:key} of [managed,...rows]) {
        if (!available(key)) continue;
        let alias=db.prepare('SELECT alias FROM room_aliases WHERE room=? AND recipient=?').get(room,key)?.alias;
        if (!alias) {
          alias=randomUUID();
          db.prepare('INSERT INTO room_aliases VALUES(?,?,?)').run(room,key,alias);
        }
        list.push({participantId:JSON.parse(key)[1],token:`@[member:${alias}]`});
      }
      return list;
    });
  }
  function recordMentions(body,seq) {
    if (!body.includes('@[member:') || !owner.get(room)) return;
    const aliases=new Set();
    for (const piece of body.split('@[member:').slice(1)) {
      check(piece[36]===']');
      aliases.add(uuid(piece.slice(0,36)));
      check(aliases.size<=8);
    }
    for (const alias of aliases) {
      const key=db.prepare('SELECT recipient FROM room_aliases WHERE room=? AND alias=?').get(room,alias)?.recipient;
      allow(key && available(key));
      db.prepare('INSERT INTO room_mentions(room,recipient,seq) VALUES(?,?,?)').run(room,key,seq);
    }
  }
  function mentions(after=0,limit=50) {
    check(Number.isSafeInteger(after) && after>=0 && Number.isInteger(limit) && limit>0 && limit<=100);
    return access('read',()=>db.prepare(`SELECT e.seq AS sequence,e.message AS messageId,
      e.participant AS participantId,e.created AS createdAt,m.seen FROM room_mentions m
      JOIN room_entries e ON e.room=m.room AND e.seq=m.seq
      WHERE m.room=? AND m.recipient=? AND m.seq>? ORDER BY m.seq LIMIT ?`).all(room,sender,after,limit)
      .map(row=>({...row,seen:row.seen===1})));
  }
  function markMentionSeen(messageId) {
    return access('read',()=>db.prepare(`UPDATE room_mentions SET seen=1
      WHERE room=? AND recipient=? AND seen=0 AND seq=(
        SELECT seq FROM room_entries WHERE room=? AND message=?)`).run(room,sender,room,uuid(messageId)).changes===1);
  }
  function access(action, fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      allow(!db.prepare('SELECT 1 FROM room_revocations WHERE pairing=?').get(pairing));
      let role=resolveRole(scope);
      const managed=owner.get(room);
      if (action==='manage') allow(managed?.sender===sender && role==='owner');
      if (managed && managed.sender!==sender) {
        const local=member.get(room,sender)?.role;
        allow((local==='reader' || local==='writer') && ['owner','reader','writer'].includes(role));
        role=local==='reader' || role==='reader' ? 'reader' : 'writer';
      }
      allow(role==='owner' || (role==='writer' && action!=='create') ||
        (role==='reader' && action==='read'));
      if (action!=='create') allow(db.prepare('SELECT 1 FROM room_registry WHERE room=?').get(room));
      const result=fn();
      db.exec('COMMIT');
      return result;
    } catch(error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function receipt(row) {
    if (!row) return null;
    allow(row.sender===sender);
    return {...scope,commandId:row.command,messageId:row.message,digest:row.digest,
      state:'acknowledged',sequence:row.seq,createdAt:row.created};
  }
  function lookup(commandId) {
    const denial=rejected.get(room,sender,uuid(commandId));
    if (!denial) return receipt(find.get(room,commandId));
    return {...scope,commandId,messageId:denial.message,digest:denial.digest,
      state:'rejected',sequence:null,createdAt:null};
  }
  // Serialize cancellation with acceptance. Only the original sender can
  // withdraw a pending message. An accepted message cannot be recalled here.
  function cancel(request) {
    return access('write',()=>{
      allow(Object.entries(scope).every(([key,value])=>request?.[key]===value));
      const {commandId,messageId,digest}=request;
      uuid(messageId);
      check(typeof digest==='string' && /^[0-9a-f]{64}$/.test(digest));
      const prior=lookup(commandId);
      if (prior) {
        check(prior.messageId===messageId && prior.digest===digest);
        return prior;
      }
      const saved=staged.get(room,sender,commandId);
      check(!saved || saved.message===messageId);
      const part=partial.get(room,sender,commandId);
      check(!part || part.message===messageId);
      clearParts.run(room,sender,commandId);
      db.prepare('INSERT INTO room_rejections VALUES(?,?,?,?,?)')
        .run(room,sender,commandId,messageId,digest);
      db.prepare('DELETE FROM room_media WHERE room=? AND sender=? AND command=?')
        .run(room,sender,commandId);
      return lookup(commandId);
    });
  }
  function pendingAttachment(commandId,messageId) {
    return access('write',()=>{
      uuid(messageId);
      if (lookup(commandId)) return null;
      const saved=staged.get(room,sender,commandId);
      const bound=intent.get(room,sender,commandId);
      if (!saved || !bound || saved.message!==messageId) return null;
      const {envelope}=db.prepare('SELECT envelope FROM room_media WHERE room=? AND sender=? AND command=?')
        .get(room,sender,commandId);
      check(blobDigest(envelope)===saved.digest);
      return {commandId,messageId,roomId,packetDigest:bound.packet};
    });
  }
  function capacity() {
    const {n}=db.prepare(`SELECT count(*) AS n FROM (
      SELECT command FROM room_upload_part WHERE room=? AND sender=?
      UNION SELECT command FROM room_media a WHERE a.room=? AND a.sender=?
        AND NOT EXISTS(SELECT 1 FROM room_entries e WHERE e.room=a.room AND e.sender=a.sender
          AND e.command=a.command AND e.message=a.message))`).get(room,sender,room,sender);
    check(n<8);
  }
  function uploadProgress(commandId,messageId) {
    return access('write',()=>{
      uuid(messageId);
      if (lookup(commandId)) return null;
      const row=partial.get(room,sender,commandId);
      if (!row || row.message!==messageId) return null;
      return {commandId,messageId,roomId,packetDigest:row.packet,total:row.total,offset:row.next};
    });
  }
  function stagePart(input) {
    return access('write',()=>{
      allow(Object.entries(scope).every(([key,value])=>input?.[key]===value));
      const {commandId,messageId,recordId,epoch,digest,packetDigest,total,offset,data}=input;
      uuid(commandId); uuid(messageId); uuid(recordId);
      check(!lookup(commandId) && !staged.get(room,sender,commandId));
      check(Number.isSafeInteger(total) && total>0 && total<=maxEnvelope &&
        Number.isSafeInteger(offset) && offset>=0 && offset<total && offset%partSize===0 &&
        partDigest(data)===input.partDigest && data.length===Math.min(partSize,total-offset));
      check(Number.isSafeInteger(epoch) && epoch>0 &&
        [digest,packetDigest].every(v=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v)));
      const row=partial.get(room,sender,commandId);
      const binding=JSON.stringify([recordId,epoch,digest]);
      const next=row?.next ?? 0;
      check(offset<=next);
      if (row) check(row.message===messageId && row.packet===packetDigest && row.binding===binding && row.total===total);
      else capacity();
      if (offset<next) {
        check(db.prepare(`SELECT data FROM room_upload_part WHERE room=? AND sender=? AND command=?
          AND offset=?`).get(room,sender,commandId,offset)?.data===data);
      } else {
        db.prepare('INSERT INTO room_upload_part VALUES(?,?,?,?,?,?,?,?,?)')
          .run(room,sender,commandId,messageId,packetDigest,binding,total,offset,data);
      }
      const stored=Math.max(next,offset+data.length);
      if (stored<total) return {commandId,messageId,roomId,packetDigest,total,offset:stored};
      const envelope=db.prepare(`SELECT data FROM room_upload_part WHERE room=? AND sender=?
        AND command=? ORDER BY offset`).all(room,sender,commandId).map(row=>row.data).join('');
      check(envelope.length===total);
      // Rollback restores the prefix if validation or promotion fails.
      clearParts.run(room,sender,commandId);
      storeUpload({...scope,commandId,messageId,recordId,epoch,digest,envelope},packetDigest);
      return {commandId,messageId,roomId,packetDigest};
    });
  }
  function stage(upload,packetDigest=upload?.packetDigest) {
    return access('write',()=>storeUpload(upload,packetDigest));
  }
  function storeUpload(upload,packetDigest) {
    allow(Object.entries(scope).every(([key,value])=>upload?.[key]===value));
    const {commandId,messageId,recordId,epoch,digest,envelope}=upload;
    uuid(commandId); uuid(messageId); uuid(recordId);
    check(!partial.get(room,sender,commandId));
    check(upload.packetDigest===undefined || upload.packetDigest===packetDigest);
    check(packetDigest===undefined || (typeof packetDigest==='string' && /^[0-9a-f]{64}$/.test(packetDigest)));
    check(!rejected.get(room,sender,commandId));
    check(Number.isSafeInteger(epoch) && epoch>0 && blobDigest(envelope)===digest);
    const prior=staged.get(room,sender,commandId);
    if (prior) {
      check(intent.get(room,sender,commandId)?.packet===packetDigest);
      check(prior.recordId===recordId && prior.message===messageId &&
        prior.epoch===epoch && prior.digest===digest);
    } else {
      check(!find.get(room,commandId));
      capacity();
      db.prepare('INSERT INTO room_media VALUES(?,?,?,?,?,?,?,?)')
        .run(room,sender,commandId,messageId,recordId,epoch,digest,envelope);
      if (packetDigest) db.prepare('INSERT INTO room_upload_intent VALUES(?,?,?,?)')
        .run(room,sender,commandId,packetDigest);
    }
    return {...scope,commandId,messageId,recordId,epoch,digest};
  }
  async function download(messageId,vault,key) {
    const query=db.prepare(`SELECT a.*, e.participant FROM room_media a JOIN room_entries e
      USING(room,sender,command,message) WHERE a.room=? AND a.message=?`);
    const row=access('read',()=>query.get(room,uuid(messageId)));
    check(row);
    const result=await openMedia(scope,row,vault,key);
    return access('read',()=>{
      check(staged.get(room,row.sender,row.command)?.digest===row.digest);
      return result;
    });
  }
  function accept(packet) {
    return access('write',()=>{
      allow(Object.entries(scope).every(([key,value])=>packet?.[key]===value));
      const {commandId,messageId,body,digest}=packet;
      check(!rejected.get(room,sender,uuid(commandId)));
      const saved=staged.get(room,sender,commandId);
      check(!saved || saved.message===messageId);
      check(!partial.get(room,sender,commandId));
      const bound=intent.get(room,sender,commandId);
      check(!bound || bound.packet===digest);
      check(mobilePacket(scope,commandId,messageId,body,packet.attachment).digest===digest &&
        mobilePacket(scope,commandId,messageId,body,saved).digest===digest);
      const prior=find.get(room,commandId);
      if (prior) {
        allow(prior.sender===sender);
        check(prior.digest===digest);
        return receipt(prior);
      }
      check(!db.prepare('SELECT 1 FROM room_entries WHERE room=? AND message=?').get(room,messageId));
      const {seq}=db.prepare('SELECT coalesce(max(seq),0)+1 AS seq FROM room_entries WHERE room=?').get(room);
      check(Number.isSafeInteger(seq));
      db.prepare('INSERT INTO room_entries VALUES(?,?,?,?,?,?,?,?,?)')
        .run(room,seq,sender,participantId,commandId,messageId,body,digest,new Date().toISOString());
      recordMentions(body,seq);
      return receipt(find.get(room,commandId));
    });
  }
  // Host-only dependencies: the local runtime and a synchronous, current
  // grant check. Neither a room role nor a delivery receipt grants execution.
  // Only the command ID comes from the client. Host configuration selects the
  // target. Recheck the stored packet and grant under the room lock after
  // asynchronous workspace resolution, immediately before synchronous enqueue.
  async function startRun(commandId) {
    uuid(commandId);
    function approved() {
      const entry=find.get(room,commandId);
      allow(entry && entry.sender===sender && control?.launch);
      // Attachment delivery grants no permission to interpret its contents.
      allow(!staged.get(room,sender,commandId));
      const digest=mobilePacket(scope,commandId,entry.message,entry.body).digest;
      allow(entry.digest===digest);
      const {projectId,checkoutId,taskId,model,executable}=control.launch;
      const target=Object.freeze({commandId,messageId:entry.message,digest,
        projectId,checkoutId,taskId,model,executable,mode:'codex-read-only'});
      allow(control.authorize(scope,'read-run',target)===true &&
        control.authorize(scope,'start-run',target)===true);
      return {target,body:entry.body};
    }
    const {target,body}=access('write',approved);
    const {projectId,checkoutId,taskId,model,executable,digest}=target;
    await control.runtime.startRoomCodex({projectId,taskId,model,executable,commandId,
      roomId,participantId,prompt:body},digest,(binding,enqueue)=>access('write',()=>{
      const current=approved();
      allow(Object.keys(target).every(key=>target[key]===current.target[key]));
      allow(binding?.realmId===realmId && binding.logicalProjectId===logicalProjectId &&
        binding.hostId===ownerHostId && binding.checkoutId===checkoutId &&
        binding.registrationId===projectId && binding.taskId===taskId);
      return enqueue();
    }));
    return runStatus(commandId);
  }
  function inspectRun(commandId,action) {
    const entry=find.get(room,uuid(commandId));
    allow(entry && entry.sender===sender && control);
    const run=control.runtime.boundRoomRun(commandId,scope,entry.digest);
    allow(run);
    const {checkoutId,...status}=run;
    const target=Object.freeze({commandId,messageId:entry.message,digest:entry.digest,
      checkoutId,taskId:run.taskId,runId:run.runId,attemptId:run.attemptId});
    allow(control.authorize(scope,'read-run',target)===true);
    if (action!=='read-run') allow(control.authorize(scope,action,target)===true);
    return {commandId,...status};
  }
  function runStatus(commandId) {
    return access('read',()=>inspectRun(commandId,'read-run'));
  }
  function runProgress({commandId,runId,attemptId,after=0}) {
    return access('read',()=>{
      const current=inspectRun(commandId,'read-run');
      allow(current.runId===uuid(runId) && current.attemptId===uuid(attemptId));
      const timeline=control.runtime.roomProgress(runId,attemptId,after);
      check(timeline);
      return {...current,...timeline};
    });
  }
  // In-app only. The opaque ticket is a lookup key, never an action grant.
  // A separate OS delivery acknowledgement must not mark this ticket read.
  function noticeVersion(commandId) {
    const {runId,attemptId}=inspectRun(commandId,'read-notice');
    const page=control.runtime.roomProgress(runId,attemptId,0);
    check(page);
    if (!['awaiting_approval','completed','failed','cancelled','interrupted'].includes(page.state)) return null;
    if (page.state==='awaiting_approval' && !control.runtime.pendingApproval(runId)) return null;
    return {commandId,runId,attemptId,sequence:page.through,state:page.state};
  }
  function runNotice(commandId) {
    return access('read',()=>{
      const version=noticeVersion(commandId);
      if (!version) return null;
      const {runId,attemptId,sequence,state}=version;
      const key=[room,sender,commandId,runId,attemptId,sequence,state];
      db.prepare(`INSERT INTO room_run_notices(ticket,room,sender,command,run,attempt,seq,state)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(room,sender,command,run,attempt,seq,state) DO NOTHING`)
        .run(randomUUID(),...key);
      const {ticket,opened}=db.prepare(`SELECT ticket,opened FROM room_run_notices
        WHERE room=? AND sender=? AND command=? AND run=? AND attempt=? AND seq=? AND state=?`).get(...key);
      return {ticket,unread:!opened,...version};
    });
  }
  function openRunNotice(ticket) {
    return access('read',()=>{
      const row=db.prepare(`SELECT command,run,attempt,seq,state FROM room_run_notices
        WHERE ticket=? AND room=? AND sender=?`).get(uuid(ticket),room,sender);
      if (!row) return null;
      const current=noticeVersion(row.command);
      if (!current || current.runId!==row.run || current.attemptId!==row.attempt ||
          current.sequence!==row.seq || current.state!==row.state) return null;
      db.prepare('UPDATE room_run_notices SET opened=1 WHERE ticket=?').run(ticket);
      return {ticket,...current};
    });
  }
  async function runDetails({commandId,runId,attemptId}) {
    const inspect=()=>access('read',()=>{
      const current=inspectRun(commandId,'read-result');
      allow(current.state==='completed' && current.runId===uuid(runId) && current.attemptId===uuid(attemptId));
      const {digest}=find.get(room,commandId);
      const run=control.runtime.boundRoomRun(commandId,scope,digest);
      const target=Object.freeze({commandId,runId,attemptId,digest,taskId:run.taskId,
        projectId:control.launch?.projectId,checkoutId:run.checkoutId});
      allow(typeof control.reviewDetails==='function' && control.authorize(scope,'read-details',target)===true);
      return {target,review:selection(control.reviewDetails(scope,target))};
    });
    const before=inspect();
    const result=await reviewedDetails(control.registry,scope,before.target,before.review);
    allow(JSON.stringify(before)===JSON.stringify(inspect()));
    return {commandId,runId,attemptId,...result};
  }
  function runResult({commandId,runId,attemptId}) {
    return access('read',()=>{
      const current=inspectRun(commandId,'read-result');
      allow(current.runId===uuid(runId) && current.attemptId===uuid(attemptId));
      check(current.state==='completed');
      const answer=control.runtime.roomAnswer(runId,attemptId);
      return {commandId,runId,attemptId,answer};
    });
  }
  function steerStatus({commandId,runId,attemptId,steerId}) {
    return access('read',()=>{
      const current=inspectRun(commandId,'read-steer');
      allow(current.runId===uuid(runId) && current.attemptId===uuid(attemptId));
      return control.runtime.roomSteerStatus(runId,attemptId,uuid(steerId));
    });
  }
  function steerRun({commandId,runId,attemptId,steerId,text}) {
    validateBody(text);
    uuid(steerId);
    return access('write',()=>{
      const current=inspectRun(commandId,'read-run');
      allow(current.runId===uuid(runId) && current.attemptId===uuid(attemptId));
      const {digest}=find.get(room,commandId);
      const run=control.runtime.boundRoomRun(commandId,scope,digest);
      const target=Object.freeze({commandId,runId,attemptId,steerId,taskId:run.taskId,
        checkoutId:run.checkoutId,digest,
        inputDigest:createHash('sha256').update(text).digest('hex')});
      allow(control.authorize(scope,'steer-run',target)===true);
      return control.runtime.steerRoomTurn(target,text);
    });
  }
  async function stopRun({commandId,runId,attemptId,cancelId}) {
    uuid(cancelId);
    // LocalRuntime.cancel records the request synchronously before returning
    // its promise. The room lock serializes this decision with revocation.
    const request=access('write',()=>{
      const current=inspectRun(commandId,'stop-run');
      allow(current.runId===uuid(runId) && current.attemptId===uuid(attemptId));
      return control.runtime.cancel(runId,{commandId:cancelId});
    });
    await request;
    return runStatus(commandId);
  }
  // Command IDs are private to this sender. Shared history never carries them.
  function sent(after=0,limit=50) {
    check(Number.isSafeInteger(after) && after>=0 && Number.isInteger(limit) && limit>0 && limit<=100);
    return access('read',()=>db.prepare(`SELECT seq AS sequence, command AS commandId,
      message AS messageId,body,digest FROM room_entries
      WHERE room=? AND sender=? AND seq>? ORDER BY seq LIMIT ?`).all(room,sender,after,limit));
  }
  function history(after=0,limit=50) {
    check(Number.isSafeInteger(after) && after>=0 && Number.isInteger(limit) && limit>0 && limit<=100);
    return access('read',()=>db.prepare(`SELECT seq AS sequence, participant AS participantId,
      message AS messageId, body, created AS createdAt,
      EXISTS(SELECT 1 FROM room_media a WHERE a.room=e.room AND a.sender=e.sender
        AND a.command=e.command AND a.message=e.message) AS hasAttachment FROM room_entries e
      WHERE room=? AND seq>? ORDER BY seq LIMIT ?`).all(room,after,limit));
  }
  return Object.freeze({
    create:()=>access('create',()=>db.prepare('INSERT OR IGNORE INTO room_registry VALUES(?)').run(room).changes===1),
    createManaged,managedExists,setMember,members,mentionTargets,mentions,markMentionSeen,
    stage,stagePart,uploadProgress,pendingAttachment,download,accept,history,sent,cancel,startRun,runStatus,runProgress,runResult,runNotice,openRunNotice,runDetails,steerStatus,steerRun,stopRun,
    lookup:commandId=>access('read',()=>lookup(commandId)),
    // Host-only invalidation must also work after the role has disappeared.
    pairingRevoked:()=>!!db.prepare('SELECT 1 FROM room_revocations WHERE pairing=?').get(pairing),
    revokePairing:()=>{
      // The host can include its receipt and staging cleanup in the same commit.
      db.exec('SAVEPOINT room_unlink');
      try {
        const changed=db.prepare('INSERT OR IGNORE INTO room_revocations VALUES(?)').run(pairing).changes;
        db.prepare("DELETE FROM room_upload_part WHERE json_extract(sender,'$[0]')=?").run(pairing);
        db.prepare(`DELETE FROM room_media AS a WHERE json_extract(sender,'$[0]')=?
          AND NOT EXISTS(SELECT 1 FROM room_entries e WHERE e.room=a.room AND e.command=a.command
            AND e.sender=a.sender AND e.message=a.message)`).run(pairing);
        db.exec('RELEASE room_unlink');
        return changed===1;
      } catch(error) {
        db.exec('ROLLBACK TO room_unlink; RELEASE room_unlink');
        throw error;
      }
    }
  });
}
