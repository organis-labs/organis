import {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,rmSync} from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {mobileOutbox} from '../packages/runtime/src/mobile-outbox.mjs';
import {mobileRoom} from '../packages/runtime/src/mobile-room.mjs';

function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'room-'));
  const scope={realmId:randomUUID(),logicalProjectId:randomUUID(),deviceId:randomUUID(),
    pairingId:randomUUID(),ownerHostId:randomUUID(),roomId:randomUUID(),participantId:randomUUID()};
  const connections=[];
  function open(name) {
    const db=new DatabaseSync(join(dir,name));
    connections.push(db);
    return db;
  }
  t.after(()=>{
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(dir,{recursive:true,force:true});
  });
  function host(change={},role=()=>'owner') {
    return mobileRoom(open('host'),{...scope,...change},role);
  }
  function phone(change={}) {
    return mobileOutbox(open('phone'),{...scope,...change},()=>true);
  }
  function compose(change={},id=randomUUID()) {
    const client=phone(change);
    client.draft(id,'synthetic text');
    return client.take(id);
  }
  return {host,phone,connections,compose,scope};
}
test('lost ACK survives closing both stores and lookup does not resend',t=>{
  const {host,phone,connections,compose}=setup(t);
  const room=host();
  assert.throws(()=>room.history());
  assert.equal(room.create(),true);
  const packet=compose();
  assert.equal(room.lookup(packet.commandId),null);
  const ack=room.accept(packet);
  connections.forEach(db=>db.close());
  const reopened=host();
  assert.equal(reopened.create(),false);
  assert.equal(phone().take(packet.commandId),null);
  assert.deepEqual(reopened.lookup(packet.commandId),ack);
  assert.equal(phone().reconcile(ack).state,'acknowledged');
  assert.deepEqual(reopened.accept(packet),ack);
  assert.equal(reopened.history().length,1);
});
test('two writers share one sequence and only see their own receipts',t=>{
  const {host,compose}=setup(t);
  const peer={participantId:randomUUID(),pairingId:randomUUID(),deviceId:randomUUID()};
  const first=host(), second=host(peer,()=>'writer');
  assert.throws(()=>second.create());
  first.create();
  const a=compose(), b=compose(peer);
  first.accept(a);
  assert.throws(()=>second.lookup(a.commandId));
  assert.throws(()=>second.accept(a));
  assert.equal(second.accept(b).sequence,2);
  assert.equal(first.accept(compose()).sequence,3);
  const [row]=second.history(1,1);
  assert.equal(row.messageId,b.messageId);
  assert.equal(row.commandId,undefined);
  assert.equal(row.deviceId,undefined);
  assert.deepEqual(first.history(2).map(r=>r.sequence),[3]);
  assert.throws(()=>second.history(-1));
  assert.throws(()=>second.history(0,101));
});
test('role changes and durable revocation fence old handles across rooms',t=>{
  const {host,compose}=setup(t);
  let role='owner';
  const room=host({},()=>role), other=host({roomId:randomUUID()});
  room.create();
  other.create();
  const packet=compose();
  role='reader';
  assert.throws(()=>room.accept(packet));
  assert.equal(room.history().length,0);
  role='writer';
  room.accept(packet);
  role=null;
  assert.throws(()=>room.lookup(packet.commandId));
  room.revokePairing();
  role='owner';
  for (const stale of [room,other,host()]) assert.throws(()=>stale.history());
  const fresh=host({pairingId:randomUUID()});
  assert.equal(fresh.history().length,1);
  assert.throws(()=>fresh.lookup(packet.commandId));
  assert.throws(()=>fresh.accept(packet));
});
test('foreign scopes, tampering and validly rehashed collisions cannot append',t=>{
  const {host,compose}=setup(t);
  const room=host(), packet=compose();
  room.create();
  for (const key of ['realmId','logicalProjectId','ownerHostId','roomId']) {
    const other=host({[key]:randomUUID()});
    other.create();
    assert.throws(()=>other.accept(packet));
    assert.equal(other.history().length,0);
  }
  assert.throws(()=>room.accept({...packet,body:'changed'}));
  room.accept(packet);
  const {digest,...original}=packet;
  for (const change of [{body:'changed'},{commandId:randomUUID()},{messageId:randomUUID()}]) {
    const altered={...original,...change};
    altered.digest=createHash('sha256').update(JSON.stringify(altered)).digest('hex');
    assert.throws(()=>room.accept(altered));
  }
  assert.equal(room.accept(compose()).sequence,2);
});

async function mediaSetup(t,bytes=Buffer.from('PRIVATE_IMAGE_FIXTURE'),managed=false) {
  const fixture=setup(t);
  const {scope,host,phone}=fixture;
  const {generateKeyPair}=await import('jose');
  const {createVault}=await import('@organis/vault');
  const [writer,reader,recovery]=await Promise.all([
    generateKeyPair('EdDSA'),generateKeyPair('RSA-OAEP-256'),generateKeyPair('RSA-OAEP-256')]);
  const vault=await createVault({realmId:scope.realmId,logicalProjectId:scope.logicalProjectId,
    epoch:1,writer:writer.publicKey,devices:[reader.publicKey],recovery:recovery.publicKey});
  const room=host(),client=phone(),id=randomUUID();
  if (!managed) room.create();
  client.draft(id,'synthetic');
  const attach=(type='application/octet-stream')=>client.attach(id,vault,1,writer.privateKey,type,bytes);
  return {...fixture,room,client,id,bytes,attach,vault,key:reader.privateKey};
}

test('interrupted uploads survive restart without sending; readers only see committed media',async t=>{
  const {room,client,id,bytes,attach,vault,key,connections,phone,host}=await mediaSetup(t);
  const preparing=attach('image/png');
  assert.throws(()=>phone().take(id));
  await preparing;
  const upload=client.upload(id);
  assert.ok(!JSON.stringify(upload).includes('PRIVATE_IMAGE'));
  assert.throws(()=>room.stage({...upload,envelope:upload.envelope.slice(0,-5)}));
  assert.throws(()=>client.take(id));
  assert.equal(client.status(id).state,'unsent');
  const receipt=room.stage(upload);
  assert.equal(room.history().length,0);
  await assert.rejects(room.download(upload.messageId,vault,key));
  connections.forEach(db=>db.close());
  const retry=phone(),reopened=host();
  assert.deepEqual(retry.drafts(),{items:[{commandId:id,attachment:'sealed'}],next:null});
  assert.equal(retry.status(id).attachment,'sealed');
  assert.deepEqual(reopened.stage(retry.upload(id)),receipt);
  assert.throws(()=>retry.take(id,{...receipt,epoch:2}));
  const packet=retry.take(id,receipt);
  assert.throws(()=>reopened.accept({...packet,attachment:undefined}));
  const ack=reopened.accept(packet);
  assert.deepEqual(reopened.accept(packet),ack);
  assert.equal(retry.take(id,receipt),null);
  assert.equal(retry.reconcile(reopened.lookup(id)).state,'acknowledged');
  assert.equal(reopened.history()[0].hasAttachment,1);
  const peer=host({participantId:randomUUID(),pairingId:randomUUID()},()=>'reader');
  assert.deepEqual(await peer.download(packet.messageId,vault,key),{type:'image/png',bytes});
  assert.throws(()=>peer.stage(upload));
  const reading=peer.download(packet.messageId,vault,key);
  peer.revokePairing();
  await assert.rejects(reading,/access unavailable/);
});

test('failed media preparation stays unsent and revocation removes unpublished attachments',async t=>{
  const {room,client,id,attach,host,phone,connections}=await mediaSetup(t);
  await assert.rejects(attach('text/html'));
  assert.equal(phone().status(id).attachment,'preparing');
  assert.throws(()=>phone().take(id));
  await attach();
  const upload=client.upload(id);
  const other=host({roomId:randomUUID()});
  other.create();
  assert.throws(()=>other.stage(upload));
  room.stage(upload);
  room.revokePairing();
  client.revoke();
  assert.throws(()=>room.stage(upload));
  assert.throws(()=>client.upload(id));
  for (const [i,table] of ['room_media','mobile_media'].entries()) {
    assert.equal(connections[i].prepare('SELECT count(*) AS n FROM '+table).get().n,0);
  }
});

test('a valid sealed file cannot be opened under a different room or command',async t=>{
  const {room,client,id,attach,vault,key,host,bytes}=await mediaSetup(t);
  await attach();
  const upload=client.upload(id);
  const receipt=room.stage(upload);
  room.accept(client.take(id,receipt));
  assert.deepEqual(await room.download(upload.messageId,vault,key),{type:'application/octet-stream',bytes});
  const {mobilePacket,mobileScope}=await import('../packages/runtime/src/mobile-packet.mjs');
  for (const change of [{roomId:randomUUID()},{commandId:randomUUID(),messageId:randomUUID()}]) {
    const replay={...upload,...change};
    const other=host(change);
    other.create();
    other.stage(replay);
    other.accept(mobilePacket(mobileScope(replay),replay.commandId,replay.messageId,'fixture',replay));
    await assert.rejects(other.download(replay.messageId,vault,key),/Invalid room attachment/);
  }
});

test('cancellation wins before delivery and survives losing both the packet and cancel receipt',t=>{
  const {host,phone,connections,compose}=setup(t);
  const room=host();
  room.create();
  const packet=compose(),id=packet.commandId;
  assert.deepEqual(phone().unresolved(),[{commandId:id,cancelPending:false}]);
  const request=phone().cancel(id);
  assert.equal(JSON.stringify(request).includes(packet.body),false);
  assert.equal(room.lookup(id),null);
  const denial=room.cancel(request);
  assert.equal(denial.state,'rejected');
  connections.forEach(db=>db.close());
  const client=phone(),owner=host();
  assert.deepEqual(client.unresolved(),[{commandId:id,cancelPending:true}]);
  assert.deepEqual(client.cancel(id),request);
  assert.equal(client.status(id).cancelPending,true);
  assert.equal(client.take(id),null);
  assert.throws(()=>owner.accept(packet));
  assert.throws(()=>owner.cancel({...request,digest:'0'.repeat(64)}));
  assert.deepEqual(owner.cancel(request),denial);
  assert.equal(client.reconcile(owner.lookup(id)).state,'rejected');
  assert.deepEqual(client.unresolved(),[]);
  assert.equal(client.cancel(id),null);
  assert.deepEqual(owner.history(),[]);
  assert.equal(host({participantId:randomUUID()}).lookup(id),null);
});

test('receipt wins when a delayed cancellation reaches a published message',t=>{
  const {host,phone,compose}=setup(t);
  const room=host();
  room.create();
  const packet=compose(),id=packet.commandId;
  const request=phone().cancel(id);
  const ack=room.accept(packet);
  assert.deepEqual(room.cancel(request),ack);
  assert.equal(phone().reconcile(ack).state,'acknowledged');
  assert.equal(phone().status(id).cancelPending,undefined);
  assert.equal(room.history().length,1);
  assert.throws(()=>host({participantId:randomUUID()}).cancel(request));
  assert.throws(()=>host({},()=>'reader').cancel(request));
  room.revokePairing();
  assert.throws(()=>room.cancel(request));
});

test('withdrawing staged media frees both copies and rejects late upload and send',async t=>{
  const {room,client,id,attach,connections,host,phone}=await mediaSetup(t);
  await attach();
  const upload=client.upload(id),staged=room.stage(upload);
  const request=client.cancel(id);
  assert.throws(()=>client.upload(id));
  assert.equal(client.take(id,staged),null);
  assert.equal(room.cancel(request).state,'rejected');
  assert.throws(()=>host().stage(upload));
  assert.equal(phone().reconcile(room.lookup(id)).state,'rejected');
  for (const [i,table] of ['room_media','mobile_media'].entries()) {
    assert.equal(connections[i].prepare('SELECT count(*) AS n FROM '+table).get().n,0);
  }
  assert.deepEqual(room.history(),[]);
});

test('discard during encryption prevents a late seal from restoring the draft',async t=>{
  const {client,id,attach,phone}=await mediaSetup(t);
  const preparing=attach();
  assert.equal(phone().cancel(id),null);
  await assert.rejects(preparing);
  assert.equal(client.status(id).state,'discarded');
  assert.equal(client.status(id).body,null);
  assert.equal(client.take(id),null);
  assert.deepEqual(client.unresolved(),[]);
});

test('host and phone agree on packet identity regardless of scope field order',async t=>{
  const {host,scope}=setup(t);
  const {mobilePacket}=await import('../packages/runtime/src/mobile-packet.mjs');
  const room=host();
  room.create();
  const command=randomUUID(),message=randomUUID();
  const original=mobilePacket(scope,command,message,'fixture');
  const reversed=Object.fromEntries(Object.entries(scope).reverse());
  const alternate=mobilePacket({...reversed,ignored:'local'},command,message,'fixture');
  assert.deepEqual(alternate,original);
  assert.equal(room.accept(alternate).digest,original.digest);
});

test('sender recovery pages survive restart without sharing commands across rooms or pairings',t=>{
  const {host,compose,connections}=setup(t);
  const owner=host(),peer={participantId:randomUUID(),deviceId:randomUUID(),pairingId:randomUUID()};
  owner.create();
  const a=compose(),b=compose(peer),c=compose();
  owner.accept(a);
  host(peer,()=>'writer').accept(b);
  owner.accept(c);
  const alternate={roomId:randomUUID()};
  const other=host(alternate);
  other.create();
  other.accept(compose(alternate));
  connections.forEach(db=>db.close());
  const restored=host();
  const [first]=restored.sent(0,1);
  assert.equal(first.commandId,a.commandId);
  assert.deepEqual(restored.sent(first.sequence).map(item=>item.commandId),[c.commandId]);
  assert.deepEqual(host(peer).sent().map(item=>item.commandId),[b.commandId]);
  assert.deepEqual(host({pairingId:randomUUID()}).sent(),[]);
  assert.ok(restored.history().every(item=>!('commandId' in item)));
  assert.throws(()=>restored.sent(-1));
  assert.throws(()=>restored.sent(0,101));
  restored.revokePairing();
  assert.throws(()=>host().sent());
});

test('explicit resume after losing the stage receipt sends no blob and respects role changes',async t=>{
  const {room,client,id,attach,host,phone,connections}=await mediaSetup(t);
  await attach();
  const upload=client.upload(id,{bindPacket:true});
  room.stage(upload);
  assert.throws(()=>room.stage({...upload,packetDigest:undefined}));
  assert.throws(()=>room.stage(upload,'0'.repeat(64)));
  for (const db of connections) db.close();
  const reopened=host(),sender=phone();
  const query=target=>target.pendingAttachment(id,upload.messageId);
  assert.throws(()=>query(host({},()=>'reader')));
  assert.equal(query(host({pairingId:randomUUID()})),null);
  const receipt=query(reopened);
  assert.deepEqual(Object.keys(receipt).sort(),['commandId','messageId','packetDigest','roomId']);
  for (const change of [{roomId:randomUUID()},{packetDigest:'0'.repeat(64)},{messageId:randomUUID()}]) {
    assert.throws(()=>sender.take(id,{...receipt,...change}));
  }
  assert.equal(sender.status(id).state,'unsent');
  assert.equal(reopened.history().length,0);
  const packet=sender.take(id,receipt);
  assert.ok(!JSON.stringify(packet).includes(upload.envelope));
  assert.equal(sender.take(id,receipt),null);
  assert.equal(reopened.accept(packet).state,'acknowledged');
  assert.equal(query(reopened),null);
  assert.equal(sender.reconcile(reopened.lookup(id)).state,'acknowledged');
});

test('revocation removes the pending attachment binding and invalidates saved receipts',async t=>{
  const {room,client,id,attach,connections}=await mediaSetup(t);
  await attach();
  const upload=client.upload(id,{bindPacket:true});
  room.stage(upload,upload.packetDigest);
  const saved=room.pendingAttachment(id,upload.messageId);
  room.revokePairing();
  assert.throws(()=>room.pendingAttachment(id,upload.messageId));
  assert.throws(()=>room.accept(client.take(id,saved)));
  assert.equal(connections[0].prepare('SELECT count(*) AS n FROM room_upload_intent').get().n,0);
});

async function largeUpload(t,size=131072) {
  const fixture=await mediaSetup(t,Buffer.alloc(size,42));
  await fixture.attach();
  return {...fixture,first:fixture.client.uploadPart(fixture.id)};
}

test('resume ciphertext at the stored byte count after both databases reopen',async t=>{
  const {first,room,client,id,host,phone,connections,vault,key,bytes}=await largeUpload(t);
  const {mobilePacket}=await import('../packages/runtime/src/mobile-packet.mjs');
  const {partDigest}=await import('../packages/runtime/src/mobile-attachment.mjs');
  const {messageId}=first;
  assert.equal(first.data.length,65536);
  assert.ok(!('envelope' in first));
  const cursor=room.stagePart(first);
  assert.throws(()=>client.take(id,cursor));
  assert.throws(()=>room.stage(client.upload(id)));
  assert.throws(()=>room.accept(mobilePacket(first,id,messageId,'text')));
  assert.equal(room.pendingAttachment(id,messageId),null);
  for (const db of connections) db.close();
  const receiver=host(),sender=phone();
  const status=()=>receiver.uploadProgress(id,messageId);
  assert.deepEqual(status(),cursor);
  assert.equal(host({pairingId:randomUUID()}).uploadProgress(id,messageId),null);
  assert.throws(()=>host({},()=>'reader').uploadProgress(id,messageId));
  assert.throws(()=>sender.uploadPart(id,{...cursor,packetDigest:'0'.repeat(64)}));
  assert.deepEqual(receiver.stagePart(first),cursor);
  const different='X'+first.data.slice(1);
  assert.throws(()=>receiver.stagePart({...first,data:different,partDigest:partDigest(different)}));
  const second=sender.uploadPart(id,cursor);
  assert.throws(()=>receiver.stagePart({...second,offset:second.offset*2}));
  for (const change of [{messageId:randomUUID()},{recordId:randomUUID()},{epoch:2},{digest:'0'.repeat(64)}]) {
    assert.throws(()=>receiver.stagePart({...second,...change}));
  }
  let transferred=0,receipt;
  for (let next=status(); next; next=status()) {
    const part=sender.uploadPart(id,next);
    assert.equal(part.offset,first.data.length+transferred);
    if (part.offset+part.data.length===part.total) {
      const data=(part.data[0]==='A'?'B':'A')+part.data.slice(1);
      assert.throws(()=>receiver.stagePart({...part,data,partDigest:partDigest(data)}));
      assert.deepEqual(status(),next);
    }
    receipt=receiver.stagePart(part);
    transferred+=part.data.length;
    assert.ok(transferred<=first.total);
  }
  assert.equal(transferred,first.total-first.data.length);
  assert.deepEqual(receiver.pendingAttachment(id,messageId),receipt);
  assert.equal(receiver.history().length,0);
  assert.throws(()=>receiver.stagePart(first));
  const packet=sender.take(id,receipt);
  assert.equal(receiver.accept(packet).state,'acknowledged');
  assert.deepEqual((await receiver.download(messageId,vault,key)).bytes,bytes);
});

test('partial uploads share the staging limit and cannot survive withdrawal or revocation',async t=>{
  const {first,client,room,connections,id}=await largeUpload(t);
  const cursor=room.stagePart(first);
  const next=client.uploadPart(id,cursor);
  for (let i=1;i<8;i++) room.stagePart({...first,commandId:randomUUID(),messageId:randomUUID()});
  const extra={...client.upload(id),commandId:randomUUID(),messageId:randomUUID()};
  assert.throws(()=>room.stage(extra));
  assert.throws(()=>room.stagePart({...first,commandId:randomUUID()}));
  const request=client.cancel(id);
  assert.throws(()=>client.uploadPart(id,cursor));
  assert.equal(room.cancel(request).state,'rejected');
  assert.throws(()=>room.stagePart(next));
  assert.ok(room.stage(extra));
  room.revokePairing();
  assert.equal(connections[0].prepare('SELECT count(*) n FROM room_upload_part').get().n,0);
});

test('2 MiB loopback transfer loses an HTTP response, resumes and reconciles before writer handoff',
  {timeout:60000},async t=>{
    const {createServer}=await import('node:http');
    const {once}=await import('node:events');
    const {mobileDelivery}=await import('../packages/runtime/src/mobile-cutover.mjs');
    const {first,id,scope,host,phone,room,client,connections,vault,key,bytes}=await largeUpload(t,2*1024*1024);
    const auth=randomUUID();
    let received=0,receiver=room;
    const server=createServer(async(req,res)=>{
      if (req.method!=='POST' || req.url!=='/' || req.headers.origin ||
          req.headers.authorization!=='Bearer '+auth) return res.writeHead(403).end();
      try {
        const chunks=[];
        let size=0;
        for await (const part of req) {
          size+=part.length;
          if (size>70000) throw Error();
          chunks.push(part);
        }
        const input=JSON.parse(Buffer.concat(chunks));
        if (input.query) {
          return res.end(JSON.stringify(receiver.uploadProgress(input.commandId,input.messageId)));
        }
        const reply=receiver.stagePart(input);
        received+=input.data.length;
        if (received===first.data.length) return res.destroy();
        res.end(JSON.stringify(reply));
      } catch { res.writeHead(409).end(); }
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(()=>{ server.close(); server.closeAllConnections(); });
    async function send(input) {
      const response=await fetch('http://127.0.0.1:'+server.address().port+'/',{
        method:'POST',headers:{authorization:'Bearer '+auth},redirect:'error',
        signal:AbortSignal.timeout(5000),body:JSON.stringify(input)});
      assert.equal(response.status,200);
      return response.json();
    }
    await assert.rejects(send(first));
    assert.equal(client.status(id).state,'unsent');
    for (const db of connections) db.close();
    receiver=host();
    const sender=phone();
    let cursor=await send({query:true,commandId:id,messageId:first.messageId});
    assert.equal(cursor.offset,first.data.length);
    while (cursor.offset!==undefined) {
      cursor=await send(sender.uploadPart(id,cursor));
      assert.ok(received<=first.total);
    }
    assert.equal(received,first.total);
    assert.equal(receiver.history().length,0);
    const authority=new DatabaseSync(':memory:');
    t.after(()=>authority.close());
    const {cutover}=await import('../packages/runtime/src/cutover.mjs');
    const witness=new DatabaseSync(':memory:');
    t.after(()=>witness.close());
    cutover(authority,{...scope,feature:'control'},witness);
    const delivery=mobileDelivery(authority,scope,sender,receiver,witness);
    const packet=sender.take(id,cursor);
    const grant={writer:'legacy',epoch:1,decision:'approved'};
    assert.equal(delivery.begin(packet,grant).dispatch,true);
    receiver.accept(packet);
    assert.equal(delivery.begin(packet,grant).dispatch,false);
    assert.deepEqual(delivery.recover(id),{state:'acknowledged',outcome:'applied'});
    assert.equal(receiver.history().length,1);
    assert.deepEqual((await receiver.download(first.messageId,vault,key)).bytes,bytes);
  });

test('managed room roles survive reopening and cannot exceed the host grant',t=>{
  const {host,scope,compose,connections}=setup(t);
  const peer={...scope,deviceId:randomUUID(),participantId:randomUUID(),pairingId:randomUUID()};
  let grant='writer';
  const resolve=s=>s.participantId===scope.participantId?'owner':grant;
  const owner=host({},resolve), writer=host(peer,resolve);
  assert.equal(owner.createManaged(),true);
  assert.throws(()=>writer.history());
  assert.throws(()=>writer.createManaged());
  const first=owner.setMember(peer,'writer',0);
  assert.equal(first.revision,1);
  assert.throws(()=>writer.members());
  assert.throws(()=>writer.setMember(scope,'removed',0));
  const message=compose(peer);
  writer.accept(message);
  assert.throws(()=>owner.setMember(peer,'reader',0));
  grant='reader';
  assert.throws(()=>writer.accept(compose(peer)));
  assert.throws(()=>owner.setMember(peer,'writer',1));
  owner.setMember(peer,'reader',1);
  grant='owner';
  assert.throws(()=>writer.accept(compose(peer)));
  assert.throws(()=>writer.setMember(peer,'writer',2));
  connections.forEach(db=>db.close());
  const reopened=host({},resolve), reader=host(peer,resolve);
  assert.equal(reopened.createManaged(),false);
  assert.equal(reader.history().length,1);
  assert.throws(()=>reader.accept(compose(peer)));
  assert.deepEqual({...reopened.members()[0]},{participantId:peer.participantId,role:'reader',revision:2});
  reopened.setMember(peer,'removed',2);
  assert.throws(()=>reader.history());
  assert.throws(()=>reader.lookup(message.commandId));
  assert.throws(()=>reopened.setMember(peer,'reader',3));
  assert.throws(()=>reopened.setMember({...peer,participantId:randomUUID()},'writer',0));
  assert.equal(reopened.members().length,0);
  assert.equal(reopened.history().length,1);
});

test('membership is room-specific and bound to one active participant and pairing',t=>{
  const {host,scope}=setup(t);
  const peer={...scope,deviceId:randomUUID(),participantId:randomUUID(),pairingId:randomUUID()};
  const a=host(), b=host({roomId:randomUUID()});
  a.createManaged();
  b.createManaged();
  assert.throws(()=>b.setMember(peer,'reader',0));
  assert.throws(()=>a.setMember(scope,'writer',0));
  assert.throws(()=>a.setMember(peer,'owner',0));
  assert.throws(()=>a.setMember({...peer,realmId:randomUUID()},'reader',0));
  a.setMember(peer,'reader',0);
  const replacement={...peer,pairingId:randomUUID()};
  assert.throws(()=>a.setMember(replacement,'writer',0));
  assert.throws(()=>a.setMember({...peer,participantId:randomUUID()},'writer',0));
  assert.throws(()=>host(replacement).history());
  host(peer).revokePairing();
  assert.throws(()=>host(peer).history());
  assert.throws(()=>a.setMember(peer,'reader',1));
  a.setMember(peer,'removed',1);
  a.setMember(replacement,'writer',0);
  assert.equal(host(replacement).history().length,0);
});

test('external rooms cannot be claimed and owners lose management on host downgrade',t=>{
  const {host,scope}=setup(t);
  const external=host();
  external.create();
  assert.throws(()=>external.createManaged());
  assert.throws(()=>external.members());
  const change={roomId:randomUUID()};
  let grant='owner';
  const owner=host(change,()=>grant);
  owner.createManaged();
  grant='writer';
  assert.throws(()=>owner.members());
  assert.throws(()=>owner.setMember({...scope,...change,participantId:randomUUID(),
    deviceId:randomUUID(),pairingId:randomUUID()},'reader',0));
});

test('downgrade erases both unfinished and staged unpublished media across role changes',async t=>{
  const {host,scope,room,client,attach,id}=await mediaSetup(t,Buffer.alloc(131072,42),true);
  const owner=host({deviceId:randomUUID(),pairingId:randomUUID(),participantId:randomUUID()});
  owner.createManaged();
  owner.setMember(scope,'writer',0);
  await attach();
  const first=client.uploadPart(id);
  room.stagePart(first);
  assert.equal(room.uploadProgress(id,first.messageId).offset,65536);
  owner.setMember(scope,'reader',1);
  assert.throws(()=>room.stagePart(first));
  owner.setMember(scope,'writer',2);
  assert.equal(room.uploadProgress(id,first.messageId),null);
  room.stage(client.upload(id,{bindPacket:true}));
  assert.ok(room.pendingAttachment(id,first.messageId));
  owner.setMember(scope,'reader',3);
  owner.setMember(scope,'writer',4);
  assert.equal(room.pendingAttachment(id,first.messageId),null);
});

function mentionFixture(t) {
  const base=setup(t);
  const {scope,host,phone}=base;
  const peer=()=>({...scope,participantId:randomUUID(),deviceId:randomUUID(),pairingId:randomUUID()});
  const reader=peer(), writer=peer();
  const denied=new Set();
  const open=(change={})=>host(change,s=>denied.has(s.pairingId)?null:'owner');
  const room=open();
  room.createManaged();
  room.setMember(reader,'reader',0);
  room.setMember(writer,'writer',0);
  function packet(body,change={}) {
    const client=phone(change), id=randomUUID();
    client.draft(id,body);
    return client.take(id);
  }
  const pick=(target,handle=room)=>handle.mentionTargets().find(x=>x.participantId===target.participantId)?.token;
  return {...base,room,open,reader,writer,peer,denied,packet,pick};
}

test('mentions bind to the packet, deduplicate across restart and keep seen state per recipient',t=>{
  const {open,room,reader,writer,pick,packet,scope,connections}=mentionFixture(t);
  const a=pick(reader),b=pick(writer);
  assert.deepEqual(Object.keys(room.mentionTargets()[0]),['participantId','token']);
  assert.ok(a && b && a!==b);
  assert.throws(()=>open(reader).mentionTargets());
  const first=packet(`Hello ${a} ${a} ${b}`);
  assert.throws(()=>room.accept({...first,body:b}));
  const ack=room.accept(first);
  assert.equal(room.markMentionSeen(first.messageId),false);
  assert.equal(open(reader).markMentionSeen(first.messageId),true);
  assert.equal(open(reader).markMentionSeen(first.messageId),false);
  connections.forEach(db=>db.close());
  const next=open();
  assert.equal(pick(reader,next),a);
  assert.deepEqual(next.accept(first),ack);
  const expected={sequence:1,messageId:first.messageId,participantId:scope.participantId,createdAt:ack.createdAt};
  assert.deepEqual(open(reader).mentions(),[{...expected,seen:true}]);
  assert.deepEqual(open(writer).mentions(),[{...expected,seen:false}]);
  assert.deepEqual(next.mentions(),[]);
  const answer=packet(pick(scope,open(writer)),writer);
  open(writer).accept(answer);
  assert.equal(next.mentions()[0].sequence,2);
  next.accept(packet(a));
  assert.equal(open(reader).mentions(0,1).length,1);
  assert.equal(open(reader).mentions(1,1)[0].sequence,3);
  assert.throws(()=>next.mentions(-1));
  assert.throws(()=>next.mentions(0,101));
});

test('new pairings never inherit mention tokens, inbox or stale drafts',t=>{
  const {room,open,reader,pick,packet,writer}=mentionFixture(t);
  const old=pick(reader);
  const queued=packet(old), delivered=packet(old);
  const ack=room.accept(delivered);
  room.setMember(reader,'removed',1);
  assert.throws(()=>open(reader).mentions());
  assert.throws(()=>open(reader).markMentionSeen(delivered.messageId));
  const replacement={...reader,pairingId:randomUUID()};
  room.setMember(replacement,'reader',0);
  assert.notEqual(pick(replacement),old);
  assert.deepEqual(open(replacement).mentions(),[]);
  assert.deepEqual(room.accept(delivered),ack);
  assert.throws(()=>room.accept(queued));
  assert.throws(()=>room.accept(packet(pick(writer)+old)));
  assert.deepEqual(open(writer).mentions(),[]);
  assert.equal(room.history().length,1);
  assert.equal(room.accept(packet(pick(replacement))).sequence,2);
});

test('mention grants are checked at commit and scoped to one managed room',t=>{
  const {room,reader,writer,denied,open,packet,pick,peer}=mentionFixture(t);
  const token=pick(reader);
  const other={roomId:randomUUID()};
  open(other).createManaged();
  assert.throws(()=>open(other).accept(packet(token,other)));
  assert.throws(()=>open(reader).accept(packet(token,reader)));
  assert.throws(()=>open(writer).accept(packet(pick(writer),writer)));
  denied.add(reader.pairingId);
  assert.equal(pick(reader),undefined);
  assert.throws(()=>room.accept(packet(token)));
  denied.clear();
  open(reader).revokePairing();
  assert.throws(()=>room.accept(packet(token)));
  for (const text of ['@[member:', '@[member:invalid]',`@[member:${randomUUID()}]`]) {
    assert.throws(()=>room.accept(packet(text)));
  }
  for (let i=0;i<8;i++) room.setMember(peer(),'reader',0);
  const targets=room.mentionTargets();
  assert.equal(targets.length,9);
  assert.throws(()=>room.accept(packet(targets.map(x=>x.token).join(' '))));
  assert.equal(room.history().length,0);
  room.accept(packet(targets.slice(0,8).map(x=>x.token).join(' ')));
  assert.equal(room.accept(packet('@everyone plain text')).sequence,2);
});

test('managed room and initial reader commit together or roll back together',t=>{
  const {host,scope}=setup(t);
  const peer={...scope,deviceId:randomUUID(),participantId:randomUUID(),pairingId:randomUUID()};
  const owner=host();
  assert.throws(()=>owner.createManaged({...peer,roomId:randomUUID()}));
  assert.equal(owner.managedExists(),false);
  assert.equal(owner.createManaged(peer),true);
  assert.equal(owner.managedExists(),true);
  assert.equal(owner.members()[0].role,'reader');
  assert.throws(()=>host(peer).managedExists());
  owner.setMember(peer,'removed',1);
  assert.equal(owner.createManaged(peer),false);
  assert.deepEqual(owner.members(),[]);
});
