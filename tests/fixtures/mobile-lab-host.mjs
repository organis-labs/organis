// Loopback only. No provider login, file uploads, arbitrary host or command options.
import {createServer} from 'node:http';
import {randomUUID,randomBytes,createHash,generateKeyPairSync,sign,createPublicKey,verify} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {readFileSync,writeFileSync,existsSync,renameSync} from 'node:fs';
import {ProjectRegistry} from '../../packages/runtime/src/projects.mjs';
import {LocalRuntime} from '../../packages/runtime/src/execution.mjs';
import {mobileRoom} from '../../packages/runtime/src/mobile-room.mjs';
import {generateKeyPair,exportJWK,importJWK} from 'jose';
import {createVault} from '@organis/vault';
import {sealMedia,partSize,partDigest} from '../../packages/runtime/src/mobile-attachment.mjs';
import {mobilePacket} from '../../packages/runtime/src/mobile-packet.mjs';

const root=process.env.HOME;
if (!root || root!==process.env.ORGANIS_LAB_ROOT || !['complete','wait','approval','continuity'].includes(process.env.ORGANIS_TEST_CODEX_SCENARIO))
  throw new Error('Use the isolated simulator launcher.');
await import('./codex-run-preload.mjs');
const stateDir=join(root,'state'),workspace=join(root,'project');
const dbFile=join(root,'room.sqlite');
const resume=process.argv[2]==='--resume';
if (resume!==existsSync(dbFile)) throw Error('Missing or unexpected simulator database.');
const host=new DatabaseSync(dbFile);
host.exec('PRAGMA synchronous=FULL');
const registry=new ProjectRegistry(stateDir);
const runtime=new LocalRuntime({stateDir});
async function initialize() {
  if (resume) {
    const row=host.prepare('SELECT identity FROM lab_identity WHERE id=1').get();
    const identity=JSON.parse(row.identity);
    const {id,scope,taskId,checkoutId}=identity;
    const {binding,tasks}=await registry.projectTasks(id);
    if (binding.realmId!==scope.realmId || binding.logicalProjectId!==scope.logicalProjectId ||
        binding.hostId!==scope.ownerHostId || binding.checkoutId!==checkoutId ||
        !tasks.some(task=>task.taskId===taskId)) throw Error('Simulator binding changed.');
    return identity;
  }
  const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key))),
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(root,'empty'),GIT_TERMINAL_PROMPT:'0'};
  execFileSync('git',['init','-q','-b','main',workspace],{env});
  const {id}=await registry.addProject(workspace);
  const link=await registry.bindCheckout(id,randomUUID());
  const {taskId}=await registry.projectTasks(id,'create',['Simulator']);
  const scope={realmId:link.realmId,logicalProjectId:link.logicalProjectId,ownerHostId:link.hostId,
    deviceId:randomUUID(),pairingId:randomUUID(),roomId:randomUUID(),participantId:randomUUID()};
  const peer={...scope,deviceId:randomUUID(),participantId:randomUUID(),pairingId:randomUUID()};
  let details=null;
  if (['complete','continuity'].includes(process.env.ORGANIS_TEST_CODEX_SCENARIO)) {
    const title='모바일 결과 확인';
    const child=await registry.projectTasks(id,'create',[title]);
    await registry.projectTasks(id,'link',[taskId,child.taskId,'parent']);
    const other=await registry.projectTasks(id,'create',['HIDDEN_CHILD']);
    await registry.projectTasks(id,'link',[taskId,other.taskId,'parent']);
    const git=(...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=test@example.invalid',
      '-c','commit.gpgSign=false','-c','core.hooksPath=.no-hooks',...args],{cwd:workspace,encoding:'utf8',env}).trim();
    git('commit','--allow-empty','-qm','fixture base');
    const base=git('rev-parse','HEAD');
    writeFileSync(join(workspace,'Sample.swift'),'// sample');
    writeFileSync(join(workspace,'hidden.txt'),'HIDDEN_TEXT');
    git('add','Sample.swift','hidden.txt');
    git('commit','-qm','fixture changes');
    details={children:[child],range:{base,head:git('rev-parse','HEAD'),paths:['Sample.swift']}};
  }
  return {id,scope,taskId,peer,checkoutId:link.checkoutId,details,
    reserved:process.env.ORGANIS_LAB_QR==='1' && process.env.ORGANIS_LAB_RESERVE==='1'};
}
const identity=await initialize();
const {id,scope,taskId,checkoutId}=identity;
// Disposable, single-room adapter. Only the built-in simulator samples cross
// loopback. The host holds both roles, so this does not model end-to-end secrecy.
const samples=new Map([
  ['image/png','iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='],
  ['application/octet-stream','AAECA/8=']
]);
async function fixtureKeys() {
  const path=join(root,'sample-keys.json');
  const algorithms=['EdDSA','EdDSA','RSA-OAEP-256','RSA-OAEP-256','RSA-OAEP-256'];
  if (!existsSync(path)) {
    if (host.prepare('SELECT 1 FROM room_media').get()) throw Error();
    const [w,r,b]=await Promise.all([0,2,4].map(i=>generateKeyPair(algorithms[i],{extractable:true})));
    const keys=await Promise.all([w.publicKey,w.privateKey,r.publicKey,r.privateKey,b.publicKey].map(k=>exportJWK(k)));
    writeFileSync(path,JSON.stringify(keys),{flag:'wx',mode:0o600});
  }
  const data=JSON.parse(readFileSync(path,'utf8'));
  const [writer,sign,device,read,recovery]=await Promise.all(algorithms.map((a,i)=>importJWK(data[i],a)));
  const vault=await createVault({realmId:scope.realmId,logicalProjectId:scope.logicalProjectId,
    epoch:1,writer,devices:[device],recovery});
  return {vault,sign,read};
}
let keys;
const commands=new Map();
const ceiling=target=>target.participantId===scope.participantId?'owner':
  target.participantId===identity.peer?.participantId?'writer':null;
const qr=process.env.ORGANIS_LAB_QR==='1';
if (identity.reserved && !qr) throw Error('Reserved rooms require QR pairing.');
let approvalKey;
const pendingStarts=new Map();
const pendingStops=new Map();
const pendingSteers=new Map();
const channel=grant=>mobileRoom(host,scope,ceiling,{runtime,registry,reviewDetails:()=>identity.details,
  launch:{projectId:id,checkoutId,taskId,executable:process.execPath},
  authorize:(_,action,target)=>['start-run','read-run','stop-run','read-result','read-notice','read-details','read-steer','steer-run'].includes(action) &&
    target.checkoutId===checkoutId && target.taskId===taskId &&
    commands.get(target.commandId)?.digest===target.digest &&
    (action!=='stop-run' || !qr || (approvalKey && grant?.key===approvalKey &&
      grant.commandId===target.commandId && grant.runId===target.runId && grant.attemptId===target.attemptId &&
      grant.cancelId && performance.now()<grant.deadline && Date.now()<grant.expires)) &&
    (action!=='steer-run' || (qr && approvalKey && grant?.key===approvalKey &&
      grant.commandId===target.commandId && grant.runId===target.runId &&
      grant.attemptId===target.attemptId && grant.steerId===target.steerId &&
      grant.inputDigest===target.inputDigest && performance.now()<grant.deadline && Date.now()<grant.expires)) &&
    (action!=='start-run' || !qr || (grant && grant.key===approvalKey &&
      grant.commandId===target.commandId && grant.digest===target.digest &&
      grant.projectId===target.projectId && grant.checkoutId===target.checkoutId &&
      grant.taskId===target.taskId && target.mode==='codex-read-only' &&
      performance.now()<grant.deadline && Date.now()<grant.expires))});
const room=channel();
function steerAction(input) {
  const {action,commandId,runId,attemptId,steerId,text,nonce,signature}=input;
  const args={commandId,runId,attemptId,steerId};
  const keys=Object.keys(input).sort().join(',');
  if (action==='steerStatus') {
    if (keys!=='action,attemptId,commandId,runId,steerId') throw Error();
    return room.steerStatus(args);
  }
  if (!approvalKey || typeof text!=='string' || !text.trim() || !text.isWellFormed() ||
      text.includes('\0') || Buffer.byteLength(text)>16384) throw Error();
  const inputDigest=createHash('sha256').update(text).digest('hex');
  if (action==='reviewSteer') {
    if (keys!=='action,attemptId,commandId,runId,steerId,text' ||
        room.steerStatus(args).status!=='unseen' || room.runStatus(commandId).state!=='running') throw Error();
    if (!runtime.events(runId).some(event=>event.type==='codex_turn_started')) throw Error();
    const expires=Date.now()+60000, challenge=randomUUID();
    const bytes=Buffer.from(['organis-lab-codex-steer-v1',scope.ownerHostId,scope.roomId,
      commandId,runId,attemptId,steerId,inputDigest,id,checkoutId,taskId,challenge,String(expires)].join('/'));
    pendingSteers.set(commandId,{...args,inputDigest,key:approvalKey,bytes,nonce:challenge,
      deadline:performance.now()+60000,expires});
    return {projectId:id,checkoutId,taskId,nonce:challenge,expires};
  }
  const grant=pendingSteers.get(commandId);
  if (keys!=='action,attemptId,commandId,nonce,runId,signature,steerId,text' ||
      !grant || grant.nonce!==nonce || grant.key!==approvalKey || typeof signature!=='string' ||
      !/^[A-Za-z0-9+/]{86}==$/.test(signature) ||
      !verify(null,grant.bytes,grant.key,Buffer.from(signature,'base64'))) throw Error();
  pendingSteers.delete(commandId);
  return channel(grant).steerRun({...args,text});
}
function reviewStop(input) {
  const {commandId,runId,attemptId,cancelId}=input;
  if (!approvalKey || Object.keys(input).sort().join(',')!=='action,attemptId,cancelId,commandId,runId' ||
      typeof cancelId!=='string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(cancelId)) throw Error();
  const current=room.runStatus(commandId);
  if (runId!==current.runId || attemptId!==current.attemptId ||
      !['queued','running','awaiting_approval'].includes(current.state)) throw Error();
  const nonce=randomUUID(),expires=Date.now()+(process.env.ORGANIS_LAB_DROP==='expired-stop'?0:60000);
  const bytes=Buffer.from(['organis-lab-codex-stop-v1',scope.ownerHostId,scope.roomId,
    commandId,runId,attemptId,cancelId,id,checkoutId,taskId,nonce,expires].join('/'));
  pendingStops.set(commandId,{commandId,runId,attemptId,cancelId,nonce,expires,
    deadline:performance.now()+60000,bytes,key:approvalKey});
  return {projectId:id,checkoutId,taskId,nonce,expires};
}
function consumeStop(input) {
  const {commandId,runId,attemptId,cancelId,nonce,signature}=input;
  const grant=pendingStops.get(commandId);
  if (Object.keys(input).sort().join(',')!=='action,attemptId,cancelId,commandId,nonce,runId,signature' ||
      !grant || grant.runId!==runId || grant.attemptId!==attemptId || grant.cancelId!==cancelId ||
      grant.key!==approvalKey || grant.nonce!==nonce || typeof signature!=='string' ||
      !/^[A-Za-z0-9+/]{86}==$/.test(signature) ||
      !verify(null,grant.bytes,grant.key,Buffer.from(signature,'base64'))) throw Error();
  pendingStops.delete(commandId);
  return grant;
}
function reviewStart(commandId) {
  const packet=commands.get(commandId);
  if (!approvalKey || !packet || packet.attachment || room.lookup(commandId)?.state!=='acknowledged' ||
      runtime.boundRoomRun(commandId,scope,packet.digest)) throw Error();
  const nonce=randomUUID(), expires=Date.now()+(process.env.ORGANIS_LAB_DROP==='expired-start'?0:60000);
  const bodyHash=createHash('sha256').update(packet.body).digest('hex');
  const fields=[scope.ownerHostId,scope.roomId,commandId,packet.messageId,bodyHash,id,checkoutId,taskId,nonce,String(expires)];
  const bytes=Buffer.from(['organis-lab-codex-read-only-v1',...fields].join('/'));
  pendingStarts.set(commandId,{commandId,digest:packet.digest,key:approvalKey,bytes,nonce,
    expires,deadline:performance.now()+60000,projectId:id,checkoutId,taskId});
  return {projectId:id,checkoutId,taskId,nonce,expires};
}
function consumeStart({commandId,nonce,signature}) {
  const request=pendingStarts.get(commandId);
  if (!request || request.nonce!==nonce || request.key!==approvalKey ||
      typeof signature!=='string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature) ||
      !verify(null,request.bytes,request.key,Buffer.from(signature,'base64'))) throw Error();
  pendingStarts.delete(commandId);
  return request;
}
// The test host prepares a fixed ciphertext for the simulator. Keep only
// the manifest here so each incoming part must actually cross loopback.
const large=Buffer.alloc(128*1024,42);
host.exec('CREATE TABLE IF NOT EXISTS lab_manifest(command TEXT PRIMARY KEY,message TEXT NOT NULL,info TEXT NOT NULL) STRICT');
const manifest=host.prepare('SELECT info FROM lab_manifest WHERE command=? AND message=?');
const media=host.prepare('SELECT record AS recordId,epoch,digest FROM room_media WHERE command=? AND message=?');
host.exec('CREATE TABLE IF NOT EXISTS lab_receipts(pairing TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT');
const savedReceipt=()=>host.prepare('SELECT body FROM lab_receipts WHERE pairing=?').get(scope.pairingId)?.body;
if (room.pairingRevoked()) {
  // The restart path only exports the already committed proof. No access
  // token, recovery credential, private signing key or listener is needed.
  const proof=savedReceipt();
  if (proof) {
    const next=join(root,'receipt-'+randomUUID()+'.tmp');
    writeFileSync(next,proof,{mode:0o600,flag:'wx'});
    renameSync(next,join(root,'revoked.json'));
  }
  // Never mint a replacement credential on restart for a revoked identity.
  await runtime.close();
  registry.close();
  host.close();
  process.exit(56);
}
if (resume) {
  // The room journal is authoritative even if the process died before the
  // in-memory projection or the HTTP response was written.
  const entries=identity.reserved && !room.managedExists()?[]:room.sent(0,21);
  if (entries.length>20) throw Error('Unexpected simulator history.');
  for (const entry of entries) {
    const packet=mobilePacket(scope,entry.commandId,entry.messageId,entry.body,media.get(entry.commandId,entry.messageId));
    if (packet.digest!==entry.digest) throw Error('Invalid simulator history.');
    commands.set(packet.commandId,packet);
  }
  console.log('restored messages',commands.size,'runs',runtime.listRuns().length);
} else {
  if (!identity.reserved) room.createManaged(identity.peer);
  host.exec('CREATE TABLE lab_identity(id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL) STRICT');
  host.prepare('INSERT INTO lab_identity VALUES(1,?)').run(JSON.stringify(identity));
}
const peer=identity.peer && mobileRoom(host,identity.peer,ceiling);
let token=randomBytes(32).toString('hex');
const unlink=randomBytes(32).toString('hex');
const receiptKey=qr?generateKeyPairSync('ed25519'):null;
const verifyKey=qr?Buffer.from(receiptKey.publicKey.export({format:'jwk'}).x,'base64url').toString('base64'):null;
function revokeAndRecord() {
  host.exec('BEGIN IMMEDIATE');
  try {
    const changed=room.revokePairing();
    if (changed) {
      const {ownerHostId:hostId,roomId}=scope;
      const message=Buffer.from('organis-lab-unlink-v1/'+hostId+'/'+roomId);
      const signature=sign(null,message,receiptKey.privateKey).toString('base64');
      host.prepare('INSERT INTO lab_receipts VALUES(?,?)').run(scope.pairingId,
        JSON.stringify({host:hostId,room:roomId,revoked:true,signature}));
      host.exec('DELETE FROM lab_manifest');
    }
    const proof=savedReceipt();
    if (!proof) throw Error('Missing unlink receipt');
    host.exec('COMMIT');
    return {changed,proof};
  } catch (error) {
    host.exec('ROLLBACK');
    throw error;
  }
}
let invitation,deadline;

function snapshot() {
  runtime.reconcile();
  return [...commands.values()].map(({commandId,messageId,body,digest,attachment})=>{
    const {state}=room.lookup(commandId);
    const run=runtime.boundRoomRun(commandId,scope,digest);
    const progress=run?room.runProgress({commandId,runId:run.runId,attemptId:run.attemptId}):{};
    const notice=run?room.runNotice(commandId):null;
    if (notice && (notice.sequence!==progress.through || notice.state!==progress.state)) throw Error();
    return {commandId,messageId,body,state,hasAttachment:!!attachment,...progress,notice};
  });
}
let mismatch=resume && process.env.ORGANIS_LAB_DROP==='wrong-result';
async function perform(input) {
  const {action,commandId,messageId,body,runId,attemptId,cancelId,after,sample,data,packetDigest,offset}=input;
  if (action==='openNotice') {
    if (Object.keys(input).sort().join(',')!=='action,ticket') throw Error();
    runtime.reconcile();
    const opened=room.openRunNotice(input.ticket);
    return {opened};
  }
  if (qr && ['steer','reviewSteer','steerStatus'].includes(action)) return steerAction(input);
  if (qr && action==='reviewStart') return reviewStart(commandId);
  if (action==='prepare') {
    mobilePacket(scope,commandId,messageId,body);
    if (data!==undefined || sample!=='fixture-large' || room.lookup(commandId)) throw Error();
    const {vault,sign}=await (keys??=fixtureKeys());
    const {envelope,...meta}=await sealMedia(scope,commandId,vault,1,sign,'application/octet-stream',large);
    const packet=mobilePacket(scope,commandId,messageId,body,meta);
    const hashes=[];
    for (let i=0;i<envelope.length;i+=partSize) hashes.push(partDigest(envelope.slice(i,i+partSize)));
    const info={...meta,packetDigest:packet.digest,total:envelope.length,hashes};
    if (commands.size>=20 || room.lookup(commandId) ||
        host.prepare('SELECT count(*) n FROM lab_manifest').get().n>=8) throw Error();
    host.prepare('INSERT INTO lab_manifest VALUES(?,?,?)').run(commandId,messageId,JSON.stringify(info));
    return {commandId,messageId,roomId:scope.roomId,envelope,packetDigest:packet.digest};
  }
  if (action==='part') {
    const {hashes,...meta}=JSON.parse(manifest.get(commandId,messageId).info);
    const start=Number(offset);
    if (String(start)!==offset || meta.packetDigest!==packetDigest ||
        hashes[start/partSize]!==partDigest(data)) throw Error();
    const next=room.stagePart({...scope,commandId,messageId,...meta,offset:start,data,partDigest:hashes[start/partSize]});
    console.log('chunk',start,data.length,meta.total);
    if (!resume && process.env.ORGANIS_LAB_DROP==='part' && start===0) process.exit(55);
    return next;
  }
  if (action==='download') {
    const packet=commands.get(commandId);
    if (!packet?.attachment || packet.messageId!==messageId) throw Error();
    const {vault,read}=await (keys??=fixtureKeys());
    const opened=await room.download(messageId,vault,read);
    const bytes=opened.bytes.toString('base64');
    if (opened.type==='application/octet-stream' && opened.bytes.equals(large))
      return {items:snapshot(),sample:'fixture-large',data:bytes,messageId};
    if (samples.get(opened.type)!==bytes) throw Error();
    return {items:snapshot(),sample:opened.type,data:bytes,messageId};
  }
  if (action==='progress') {
    if (!Number.isSafeInteger(after) || after<1) throw Error();
    return room.runProgress({commandId,runId,attemptId,after});
  }
  if (action==='withdraw') {
    if (body!==undefined) throw Error();
    const prior=room.lookup(commandId);
    if (prior && prior.messageId!==messageId) throw Error();
    // No content is retransmitted. Reserve a terminal rejection for this
    // command only when the host has no earlier delivery or withdrawal.
    const digest=createHash('sha256').update(JSON.stringify(['withdraw',scope,commandId,messageId])).digest('hex');
    const receipt=prior ?? room.cancel({...scope,commandId,messageId,digest});
    host.prepare('DELETE FROM lab_manifest WHERE command=?').run(commandId);
    return {items:snapshot(),receipt};
  }
  if (action==='resume') {
    if (data!==undefined || sample!==undefined || commands.size>=20) throw Error();
    const pending=room.pendingAttachment(commandId,messageId);
    if (!pending || pending.packetDigest!==packetDigest) throw Error();
    const packet=mobilePacket(scope,commandId,messageId,body,media.get(commandId,messageId));
    const receipt=room.accept(packet);
    commands.set(commandId,packet);
    host.prepare('DELETE FROM lab_manifest WHERE command=?').run(commandId);
    return {items:snapshot(),receipt};
  }
  if (action==='send') {
    if (host.prepare('SELECT 1 FROM lab_manifest WHERE command=?').get(commandId)) throw Error();
    if (commands.size>=20 && !commands.has(commandId)) throw Error();
    let packet=mobilePacket(scope,commandId,messageId,body);
    if (sample!==undefined || data!==undefined) {
      if (!samples.has(sample) || samples.get(sample)!==data) throw Error();
      const {vault,sign,read}=await (keys??=fixtureKeys());
      const saved=media.get(commandId,messageId);
      if (saved) {
        const prior=commands.get(commandId);
        if (!prior || prior.messageId!==messageId || prior.body!==body ||
            (await room.download(messageId,vault,read)).type!==sample) throw Error();
        packet=mobilePacket(scope,commandId,messageId,body,saved);
      } else {
        const blob=await sealMedia(scope,commandId,vault,1,sign,sample,Buffer.from(data,'base64'));
        if (commands.size>=20) throw Error();
        packet=mobilePacket(scope,commandId,messageId,body,blob);
        room.stage({...scope,commandId,messageId,...blob},packet.digest);
        if (process.env.ORGANIS_LAB_DROP==='staged') process.exit(54);
      }
    }
    const receipt=room.accept(packet);
    if (process.env.ORGANIS_LAB_DROP==='exit') {
      // Deliberately stop after the SQLite commit, before projecting or replying.
      console.log('exit after commit');
      process.exit(51);
    }
    if (receipt.state==='acknowledged') commands.set(commandId,packet);
    return {items:snapshot(),receipt};
  } else if (action==='start') {
    if (qr && Object.keys(input).sort().join(',')!=='action,commandId,nonce,signature') throw Error();
    const authorized=qr?channel(consumeStart(input)):room;
    await authorized.startRun(commandId);
  } else if (qr && action==='reviewStop') {
    return reviewStop(input);
  } else if (action==='stop') {
    const authorized=qr?channel(consumeStop(input)):room;
    await authorized.stopRun({commandId,runId,attemptId,cancelId});
    if (qr && process.env.ORGANIS_LAB_DROP==='lost-stop') return {lostStop:true};
  } else if (action==='details') {
    if (Object.keys(input).sort().join(',')!=='action,attemptId,commandId,runId') throw Error();
    const details=await room.runDetails({commandId,runId,attemptId});
    return {items:snapshot(),details};
  } else if (action==='result') {
    if (Object.keys(input).sort().join(',')!=='action,attemptId,commandId,runId') throw Error();
    const result=room.runResult({commandId,runId,attemptId});
    if (mismatch) {
      mismatch=false;
      return {items:snapshot(),result:{...result,attemptId:randomUUID(),answer:'WRONG_ATTEMPT'}};
    }
    return {items:snapshot(),result};
  } else if (action!=='refresh') throw Error();
  const receipt=commandId?room.lookup(commandId):null;
  const staged=!receipt && commandId && messageId ? room.pendingAttachment(commandId,messageId) : null;
  const progress=!receipt && !staged && commandId && messageId ? room.uploadProgress(commandId,messageId) : null;
  return {items:snapshot(),receipt,staged,upload:progress};
}
let unavailable=0,missingPhase=false,seeded=false,pageLost=false;
const server=createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Content-Type','application/json');
  if (qr) console.log('fixture request');
  const exchange=qr && req.url==='/pair';
  const disconnect=qr && req.url==='/unlink';
  const validSession=()=>token!==null && req.headers.authorization==='Bearer '+token;
  if (req.method!=='POST' || (!exchange && !disconnect && req.url!=='/room') || req.headers.origin!==undefined ||
      req.headers.host!=='127.0.0.1:'+server.address().port ||
      (!exchange && (disconnect ? req.headers.authorization!=='Bearer '+unlink : !validSession())) || req.headers['content-type']!=='application/json') {
    res.writeHead(403).end('{}');
    return;
  }
  try {
    const chunks=[];
    let total=0;
    for await(const chunk of req) {
      total+=chunk.length;
      if(total>((exchange || disconnect)?256:102400)) throw Error();
      chunks.push(chunk);
    }
    const input=JSON.parse(Buffer.concat(chunks));
    if (disconnect) {
      if (Object.keys(input).sort().join(',')!=='host,room' || input.host!==scope.ownerHostId ||
          input.room!==scope.roomId || invitation) {
        res.writeHead(403).end('{}');
        return;
      }
      const {changed,proof}=revokeAndRecord();
      token=null;
      approvalKey=undefined;
      pendingStarts.clear();
      pendingStops.clear();
      pendingSteers.clear();
      if (changed) {
        console.log('pairing revoked');
        if (process.env.ORGANIS_LAB_DROP==='unlink-exit') process.exit(57);
        if (process.env.ORGANIS_LAB_DROP==='unlink') {
          res.destroy();
          return;
        }
      }
      res.end(proof);
      return;
    }
    if (exchange) {
      // Recheck after the last byte and consume before replying, without yielding.
      if (!invitation || performance.now()>=deadline ||
          req.headers.authorization!=='Bearer '+invitation ||
          !['host,room','approval,host,room'].includes(Object.keys(input).sort().join(',')) ||
          input.host!==scope.ownerHostId || input.room!==scope.roomId) {
        res.writeHead(403).end('{}');
        return;
      }
      if (input.approval!==undefined) {
        if (typeof input.approval!=='string' || !/^[A-Za-z0-9+/]{43}=$/.test(input.approval)) throw Error();
        approvalKey=createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',
          x:Buffer.from(input.approval,'base64').toString('base64url')}});
      }
      invitation=undefined;
      console.log('paired once');
      res.end(JSON.stringify({port:server.address().port,token,unlink,verifyKey,room:scope.roomId,host:scope.ownerHostId}));
      return;
    }
    if (!validSession()) { res.writeHead(403).end('{}'); return; }
    if (input.action==='createRoom') {
      if (!identity.reserved || !qr || Object.keys(input).sort().join(',')!=='action,host,room' ||
          input.host!==scope.ownerHostId || input.room!==scope.roomId) throw Error();
      if (room.createManaged(identity.peer)) {
        console.log('room created');
        if (process.env.ORGANIS_LAB_CREATE_LOST==='1') { res.destroy(); return; }
      }
      input.action='refresh';
    } else if (identity.reserved && !room.managedExists()) {
      if (input.action!=='refresh' || Object.keys(input).length!==1) throw Error();
      res.end(JSON.stringify({items:[],reserved:{host:scope.ownerHostId,room:scope.roomId}}));
      return;
    }
    const fault=process.env.ORGANIS_LAB_DROP;
    if (input.action==='send' && fault==='before') {
      console.log('drop before messages',commands.size);
      res.destroy();
      return;
    }
    if (input.action==='refresh' && unavailable>0) {
      unavailable--;
      console.log('refresh unavailable');
      res.writeHead(503).end('{}');
      return;
    }
    // Only the disposable waiting fixture gets an extended synthetic journal.
    if (fault==='pages' && !seeded && input.action==='refresh' &&
        process.env.ORGANIS_TEST_CODEX_SCENARIO==='wait') {
      const [run]=runtime.listRuns();
      if (run?.state==='running') {
        const log=new DatabaseSync(join(stateDir,'runtime.sqlite'));
        try {
          log.exec('BEGIN IMMEDIATE');
          const add=log.prepare('INSERT INTO events(run_id,type,at,data) VALUES(?,?,?,?)');
          for (let i=0;i<150;i++) {
            for (const type of ['approval_requested','approval_denied']) {
              add.run(run.id,type,new Date().toISOString(),'{}');
            }
          }
          log.exec('COMMIT');
          seeded=true;
        } finally { log.close(); }
      }
    }
    let response;
    if (input.action==='role') {
      if (!peer || Object.keys(input).sort().join(',')!=='action,participantId,revision,role' ||
          input.participantId!==identity.peer.participantId || !['reader','writer'].includes(input.role) ||
          typeof input.revision!=='string' || !/^[1-9][0-9]{0,15}$/.test(input.revision)) throw Error();
      const current=room.members().find(m=>m.participantId===input.participantId);
      if (!current || current.role===input.role) throw Error();
      const updated=room.setMember(identity.peer,input.role,Number(input.revision));
      console.log('assigned',updated.role,updated.revision);
      if (fault==='role' && updated.revision===2) {
        console.log('lost role response');
        res.destroy();
        return;
      }
      response={items:snapshot()};
    } else response=await perform(input);
    if (response.lostStop) { res.destroy(); return; }
    if (!validSession()) { res.writeHead(403).end('{}'); return; }
    if (peer && response.items) {
      response.member=room.members().find(m=>m.participantId===identity.peer.participantId);
      response.mentionToken=room.mentionTargets().find(t=>t.participantId===identity.peer.participantId)?.token;
      response.mentioned=peer.mentions().map(m=>m.messageId);
    }
    if (fault==='pages' && input.action==='progress') {
      if (input.after===200 && !pageLost) {
        pageLost=true;
        console.log('page lost');
        res.destroy();
        return;
      }
      console.log('range',input.after+1,response.progress.at(-1).sequence);
    }
    if (fault==='lost-steer' && input.action==='steer') {
      res.destroy();
      return;
    }
    if (fault==='retry') {
      if (input.action==='send' || input.action==='start') console.log('received',input.action);
      if (input.action===process.env.ORGANIS_LAB_LOST_ACTION) {
        unavailable=1;
        missingPhase=input.action==='start';
        console.log('lost response',input.action,'messages',commands.size,'runs',runtime.listRuns().length);
        res.destroy();
        return;
      }
      if (input.action==='refresh' && missingPhase && response.items[0]?.state==='completed') {
        response.items[0].progress.splice(1,1);
        missingPhase=false;
        console.log('omitted phase');
      } else if (input.action==='refresh' && commands.size) console.log('refresh restored');
    }
    if (input.action==='send' && fault==='after') {
      console.log('drop after messages',commands.size);
      res.destroy();
      return;
    }
    if(input.action!=='refresh') console.log(input.action,'messages',commands.size,'runs',runtime.listRuns().length);
    res.end(JSON.stringify(response));
  } catch { res.writeHead(409).end('{}'); }
});
server.listen(0,'127.0.0.1',()=>{
  const next=join(root,'lab-'+randomUUID()+'.tmp');
  if (qr) {
    invitation=randomBytes(32).toString('hex');
    const ttl=process.env.ORGANIS_LAB_DROP==='expired'?0:120000;
    deadline=performance.now()+ttl;
    writeFileSync(next,JSON.stringify({kind:'organis-simulator-v1',port:server.address().port,
      host:scope.ownerHostId,room:scope.roomId,invite:invitation,expires:Date.now()+ttl}),{mode:0o600,flag:'wx'});
    renameSync(next,join(root,'invite.json'));
    return;
  }
  writeFileSync(next,JSON.stringify({port:server.address().port,token,room:scope.roomId}),
    {mode:0o600,flag:'wx'});
  renameSync(next,join(root,'lab.json'));
});
// Test-only fault injection. Exit without runtime.close after a confirmed turn.
if (!resume && process.env.ORGANIS_LAB_DROP==='owner') {
  process.once('SIGUSR2',()=>{
    const runs=runtime.listRuns();
    if (runs.length!==1 || runs[0].state!=='running' ||
        !runtime.events(runs[0].id).some(event=>event.type==='codex_turn_started')) process.exit(53);
    process.exit(52);
  });
}
process.once('SIGTERM',async()=>{
  server.close();
  server.closeAllConnections();
  await runtime.close();
  registry.close();
  host.close();

});
