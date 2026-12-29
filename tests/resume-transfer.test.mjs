import {claimControl} from '../packages/runtime/src/local-claim.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID as id} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {reviewTransfer,transferAuthority} from '../packages/runtime/src/resume-transfer.mjs';

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'transfer-'));
  const connections=[];
  t.after(()=>{
    // Windows keeps the fixture directory locked until every handle closes.
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(root,{recursive:true,force:true});
  });
  const shared={realmId:id(),logicalProjectId:id()};
  const a={...shared,hostId:id(),checkoutId:id()}, b={...shared,hostId:id(),checkoutId:id()};
  const task=id(),commit='a'.repeat(40),changes='sha256:'+'b'.repeat(64);
  const snapshot={complete:true,conflicts:0,dirty:true,commit,changes};
  const live={source:{...snapshot},target:{...snapshot},sourceStopped:true,currentEvent:true,
    allowed:true,sourceUnsent:0,targetUnsent:0};
  const approved=new Set();
  function send(from=a,to=b,taskId=task) {
    const provider=from===a?'codex':'claude';
    const history={binding:from,tasks:[{taskId}],runs:[{taskId,checkoutId:from.checkoutId,
      state:'completed',session:{provider:from===a?'claude':'codex',sessionId:'PRIVATE'}}],
      memory:[{taskId,comparison:'same-changes',latest:{eventId:id(),goal:'synthetic',next:['test'],
        commit,changes,files:['PRIVATE'],decision:'PRIVATE',verification:{command:'PRIVATE',result:'pass'}}}]};
    const bytes=reviewTransfer(history,{taskId,target:to.hostId,checkout:to.checkoutId,generation:1,provider,
      command:id(),expires:100});
    assert.ok(!bytes.includes('PRIVATE'));
    approved.add(bytes);
    return bytes;
  }
  function connect(binding=b,source=a,resolveDirectory=()=>'1:42') {
    const db=new DatabaseSync(join(root,'control.db'));
    connections.push(db);
    const control=claimControl(db,binding.hostId);
    if (!control.current()) control.enroll(source.hostId);
    return transferAuthority(db,{binding,resolveDirectory,generation:1,verifyExit:()=>true,controller:source.hostId,inspect:()=>live,
      approved:bytes=>approved.has(bytes),now:()=>10}).receive;
  }
  return {a,b,live,approved,send,connect};
}

test('synthetic handoff in both directions survives lost replies and holds the checkout until exit',t=>{
  const {a,b,send,connect}=fixture(t);
  const bytes=send(), first=connect()(bytes).start();
  assert.equal(first.route,'new-session');
  assert.equal(first.provider,'codex');
  assert.deepEqual(first.context,{goal:'synthetic',next:['test']});
  const restored=connect()(bytes);
  assert.deepEqual(restored.start(),{acquired:false,state:'claimed'});
  const reverse=connect(a,b)(send(b,a));
  const competing=connect()(send(a,b,id()));
  assert.throws(()=>reverse.start(),/UNIQUE/);
  assert.throws(()=>competing.start(),/UNIQUE/);
  assert.equal(restored.revoke().state,'cancelling');
  assert.equal(restored.stopped(id()).state,'cancelling');
  assert.throws(()=>competing.start(),/UNIQUE/);
  assert.equal(restored.stopped(first.attempt).state,'cancelled');
  assert.equal(reverse.start().provider,'claude');
  assert.equal(competing.start().acquired,true);
  assert.deepEqual(restored.start(),{acquired:false,state:'cancelled'});
});

test('exact approval, both snapshots, queue and live permissions are required at acquisition',t=>{
  const {b,send,connect,approved,live}=fixture(t);
  const bytes=send(), receive=connect();
  assert.throws(()=>connect({...b,realmId:id()})(bytes),/destination/);
  assert.throws(()=>receive(JSON.stringify({...JSON.parse(bytes),session:'PRIVATE'})),/destination/);
  assert.throws(()=>receive(bytes.replace('synthetic','edited')).start(),/exact transfer/);
  const request=receive(bytes);
  for(const [obj,key,value] of [[live,'sourceStopped',false],[live,'currentEvent',false],
    [live,'allowed',false],[live,'sourceUnsent',1],[live,'targetUnsent',undefined],
    [live.source,'complete',false],[live.target,'conflicts',1],[live.source,'changes','clean'],
    [live.target,'commit','e'.repeat(40)]]) {
    const previous=obj[key];
    obj[key]=value;
    assert.throws(()=>request.start(),/Confirm|Reconcile|Restore/);
    obj[key]=previous;
  }
  approved.clear();
  assert.throws(()=>request.start(),/exact transfer/);
  approved.add(bytes);
  assert.equal(request.start().acquired,true);
});

import {generateKeyPair} from 'jose';
import {transferChannel} from '../packages/vault/src/transfer.mjs';
import {deliverTransfer} from '../packages/runtime/src/resume-transfer.mjs';

test('only ciphertext crosses the relay and source consent is checked again after sealing',async t=>{
  const {a,b,live,approved,send,connect}=fixture(t);
  const [writer,recipient,other]=await Promise.all([
    generateKeyPair('EdDSA'),generateKeyPair('RSA-OAEP-256'),generateKeyPair('RSA-OAEP-256')
  ]);
  const bytes=send(), selection=JSON.parse(bytes);
  const history={binding:a,tasks:[{taskId:selection.taskId}],runs:[],
    memory:[{taskId:selection.taskId,comparison:'same-changes',
      latest:{...selection,verification:{result:'pass'}}}]};
  const controller=new AbortController();
  const keys={realmId:a.realmId,logicalProjectId:a.logicalProjectId,source:a.hostId,
    target:b.hostId,epoch:1,writer:writer.publicKey,recipient:recipient.publicKey,signal:controller.signal};
  const channel=transferChannel(keys);
  const gate={approved:text=>approved.has(text),inspect:()=>live,now:()=>10};
  const relay=[];
  const deliver=read=>deliverTransfer(read,selection,gate,channel,writer.privateKey,
    (host,packet)=>{assert.equal(host,b.hostId);relay.push(packet);});
  await deliver(()=>history);
  const [packet]=relay;
  assert.equal(typeof packet,'string');
  assert.ok(!packet.includes(selection.goal) && !packet.includes(selection.taskId));
  const received=await channel.open(packet,recipient.privateKey);
  assert.equal(received,bytes);
  assert.equal(connect()(received).start().acquired,true);
  assert.equal(connect()(await channel.open(packet,recipient.privateKey)).start().acquired,false);
  await assert.rejects(channel.open(packet,other.privateKey));
  await assert.rejects(transferChannel({...keys,recipient:other.publicKey}).open(packet,recipient.privateKey));
  await assert.rejects(transferChannel({...keys,epoch:2}).open(packet,recipient.privateKey));
  await assert.rejects(transferChannel({...keys,target:id()}).open(packet,recipient.privateKey));
  let reads=0;
  await assert.rejects(deliver(()=>{
    if(++reads===2) live.sourceUnsent=1;
    return history;
  }),/Reconcile/);
  live.sourceUnsent=0;
  reads=0;
  await assert.rejects(deliver(()=>{
    if(++reads===2) controller.abort();
    return history;
  }),/changed/);
  assert.equal(relay.length,1);
  await assert.rejects(channel.open(packet,recipient.privateKey));
});

import {ProjectRegistry} from '../packages/runtime/src/projects.mjs';
import {mkdirSync,renameSync} from 'node:fs';

test('unlink and re-register never release a running physical checkout',async t=>{
  const {a,send,connect}=fixture(t);
  const root=mkdtempSync(join(tmpdir(),'transfer-registry-'));
  const registry=new ProjectRegistry(join(root,'state'));
  t.after(()=>{ registry.close(); rmSync(root,{recursive:true,force:true}); });
  const folder=join(root,'work');
  mkdirSync(folder);
  const resolve=registry.directoryIdentity.bind(registry);
  const relink=async()=>{
    const reg=await registry.addProject(folder);
    return registry.bindCheckout(reg.id,a.realmId,a.logicalProjectId);
  };
  const first=await relink();
  const receive=binding=>connect(binding,a,resolve)(send(a,binding,id()));
  const writer=receive(first);
  const claim=writer.start();
  let launches=0;
  const launch=()=>({pid:++launches});
  writer.launch(claim.attempt,launch);
  registry.unlinkCheckout(first.registrationId,first.checkoutId);
  assert.throws(()=>resolve(first.checkoutId,first.hostId));
  const second=await relink();
  assert.notEqual(first.checkoutId,second.checkoutId);
  assert.throws(()=>receive(second).start(),/UNIQUE/);
  registry.removeProject(second.registrationId);
  const third=await relink();
  const later=receive(third);
  writer.revoke();
  assert.throws(()=>later.start(),/UNIQUE/);
  assert.equal(launches,1);
  writer.stopped(claim.attempt);
  const acquired=later.start();
  assert.equal(acquired.acquired,true);
  renameSync(folder,join(root,'previous'));
  mkdirSync(folder);
  assert.throws(()=>later.launch(acquired.attempt,launch),/replaced/);
  assert.equal(launches,1);
});

test('missing directory identity or a changed identity at launch blocks spawning',t=>{
  const {a,b,send,connect}=fixture(t);
  let identity;
  const target=connect(b,a,()=>identity)(send());
  assert.throws(()=>target.start(),/claim/);
  identity='1:22';
  const claimed=target.start();
  identity='1:23';
  assert.throws(()=>target.launch(claimed.attempt,()=>assert.fail('launched')),/claim/);
});
