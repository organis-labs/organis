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
      memory:[{recordedHere:true,taskId,comparison:'same-changes',latest:{eventId:id(),unresolved:[],goal:'synthetic',next:['test'],
        commit,changes,files:['PRIVATE'],decision:'PRIVATE',verification:{command:'PRIVATE',result:'pass'}}}]};
    const bytes=reviewTransfer(history,{taskId,target:to.hostId,checkout:to.checkoutId,generation:1,provider,
      command:id(),expires:100});
    assert.ok(!bytes.includes('PRIVATE'));
    approved.add(bytes);
    return bytes;
  }
  function authority(binding=b,source=a,resolveDirectory=()=>'1:42',options={}) {
    const db=new DatabaseSync(join(root,'control.db'));
    connections.push(db);
    const control=claimControl(db,binding.hostId);
    if (!control.current()) control.enroll(source.hostId);
    // Unit-only registry double for the channel tests. Integration tests below
    // use two actual registries and real Git worktrees.
    const destination=options.channel?{withTransferEvidence:(_id,_bytes,act)=>act(()=>{}),releaseTransferWorkspace(){}}:undefined;
    return transferAuthority(db,{destination,binding,resolveDirectory,generation:1,verifyExit:()=>true,controller:source.hostId,inspect:()=>live,
      approved:bytes=>approved.has(bytes),now:()=>10,elapsed:()=>0,...options});
  }
  const connect=(target,source,resolve)=>authority(target,source,resolve,{localRehearsal:true}).receive;
  return {a,b,live,approved,send,connect,authority,root};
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
    memory:[{recordedHere:true,taskId:selection.taskId,comparison:'same-changes',
      latest:{...selection,unresolved:[],verification:{result:'pass'}}}]};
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
import {LocalRuntime} from '../packages/runtime/src/execution.mjs';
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

test('encrypted receiver retains live authority through launch and allows confirmed cleanup after revocation', async t=>{
  const {a,b,send,authority}=fixture(t);
  const [writer,recipient]=await Promise.all([generateKeyPair('EdDSA'),generateKeyPair('RSA-OAEP-256')]);
  const keyset={realmId:a.realmId,logicalProjectId:a.logicalProjectId,source:a.hostId,
    target:b.hostId,epoch:1,writer:writer.publicKey,recipient:recipient.publicKey};
  function endpoint(resolveDirectory,options={}) {
    const abort=new AbortController();
    const channel=transferChannel({...keyset,signal:abort.signal});
    const receiver=authority(b,a,resolveDirectory,{channel,recipientKey:recipient.privateKey,...options});
    assert.equal(receiver.receive,undefined);
    return {abort,receiver,seal:bytes=>channel.seal(bytes,writer.privateKey)};
  }
  assert.throws(()=>authority(),/Incomplete/);
  assert.throws(()=>authority(b,a,undefined,{localRehearsal:true,channel:{}}),/Mixed/);
  assert.throws(()=>authority(b,a,undefined,{recipientKey:recipient.privateKey}),/Incomplete/);
  const first=endpoint();
  const bytes=send(), packet=await first.seal(bytes);
  await assert.rejects(first.receiver.receiveEncrypted(bytes));
  const pending=await first.receiver.receiveEncrypted(packet);
  first.abort.abort();
  assert.throws(()=>pending.start(),/revoked/);
  await assert.rejects(first.receiver.receiveEncrypted(packet),/revoked/);

  let resolutions=0;
  const second=endpoint(()=>{
    if (++resolutions===2) second.abort.abort();
    return '1:42';
  });
  const request=await second.receiver.receiveEncrypted(packet);
  const claim=request.start();
  assert.equal(claim.acquired,true);
  const other=endpoint();
  const replacement=await other.receiver.receiveEncrypted(await other.seal(send()));
  let launches=0;
  assert.throws(()=>request.launch(claim.attempt,()=>{launches++; return {};}),/revoked/);
  assert.equal(launches,0);
  assert.throws(()=>replacement.start());
  request.revoke();
  assert.throws(()=>replacement.start());
  request.stopped(claim.attempt);
  const next=replacement.start();
  assert.equal(next.acquired,true);
  const handle=replacement.launch(next.attempt,input=>{launches++;return input;});
  assert.equal(handle.route,'new-session');
  assert.equal(launches,1);
  assert.equal((await other.receiver.receiveEncrypted(packet)).start().acquired,false);
});

test('channel revoked during asynchronous opening or consent cannot authorize a claim',async t=>{
  const {send,authority,live}=fixture(t);
  const bytes=send();
  for (const revokeAt of ['open','consent','inspect']) {
    let active=true;
    const channel={active:()=>active,async open(){
      await Promise.resolve();
      if (revokeAt==='open') active=false;
      return bytes;
    }};
    const receiver=authority(undefined,undefined,undefined,{channel,recipientKey:{},
      approved:()=>{if (revokeAt==='consent') active=false;return true;},
      inspect:()=>{active=false;return live;}});
    if (revokeAt==='open') await assert.rejects(receiver.receiveEncrypted('synthetic'),/revoked/);
    else {
      const request=await receiver.receiveEncrypted('synthetic');
      assert.throws(()=>request.start(),/revoked/);
    }
  }
});

import {execFileSync,spawn,fork} from 'node:child_process';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {once} from 'node:events';
import {compareTransfer} from '../packages/runtime/src/resume-transfer.mjs';

// These integration fixtures read real Git worktrees under a real deadline.
// Drive expiry explicitly at the same boundary on either simulated clock.
const registryStart=10, registryLifetime=30_000;
const registryExpires=registryStart+registryLifetime;

async function independentRegistries(t,supervisor,unresolved=[]) {
  const root=mkdtempSync(join(tmpdir(),'link-inbox-'));
  const source=new ProjectRegistry(join(root,'source-state'));
  const target=new ProjectRegistry(join(root,'target-state'));
  const db=new DatabaseSync(join(root,'authority.sqlite'));
  t.after(()=>{
    db.close();
    source.close();
    target.close();
    rmSync(root,{recursive:true,force:true,maxRetries:5});
  });
  const first=join(root,'first'),second=join(root,'second');
  const git=(...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=test@example.invalid',
    '-c','commit.gpgSign=false','-c','core.hooksPath=.no-hooks',...args],{cwd:root,windowsHide:true,
    env:{...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(root,'empty')},encoding:'utf8'}).trim();
  git('init','-q','-b','main',first);
  writeFileSync(join(first,'tracked.txt'),'synthetic');
  git('-C',first,'add','tracked.txt');
  git('-C',first,'commit','-qm','fixture');
  git('clone','-q','--no-local',first,second);
  const commit=git('-C',first,'rev-parse','HEAD');
  const a=await source.bindCheckout((await source.addProject(first)).id,id());
  const b=await target.bindCheckout((await target.addProject(second)).id,a.realmId,a.logicalProjectId);
  assert.notEqual(a.hostId,b.hostId);
  assert.notEqual(a.checkoutId,b.checkoutId);
  const {taskId}=await source.projectTasks(a.registrationId,'create',['SOURCE_PRIVATE']);
  const note={eventId:id(),goal:'selected goal',next:['verify'],status:'reassigned',assignee:'codex',
    commit,changes:'clean',decision:'SOURCE_PRIVATE',rationale:'SOURCE_PRIVATE',files:[],unresolved,
    verification:{command:'SOURCE_PRIVATE',result:'pass'}};
  await source.projectTasks(a.registrationId,'record',[taskId,note]);
  const selection={command:id(),taskId,checkout:b.checkoutId,target:b.hostId,generation:1,provider:'codex',expires:registryExpires,includeUnresolved:true};
  const history=async()=>(await source.taskPreview(a.registrationId)).history;
  const bytes=reviewTransfer(await history(),selection);
  assert.ok(!bytes.includes('SOURCE_PRIVATE'));
  const [writer,recipient]=await Promise.all([generateKeyPair('EdDSA'),generateKeyPair('RSA-OAEP-256')]);
  const abort=new AbortController();
  const channel=transferChannel({realmId:a.realmId,logicalProjectId:a.logicalProjectId,source:a.hostId,
    target:b.hostId,epoch:1,writer:writer.publicKey,recipient:recipient.publicKey,signal:abort.signal});
  const control=claimControl(db,b.hostId);
  control.enroll(a.hostId);
  const snapshot={complete:true,conflicts:0,dirty:false,commit,changes:'clean'};
  const live={allowed:true,currentEvent:true,sourceStopped:true,sourceUnsent:0,targetUnsent:0,
    source:snapshot,target:snapshot};
  const policy={time:registryStart,tick:0,exited:null,approved:text=>text===bytes};
  const gate={now:()=>policy.time,elapsed:()=>policy.tick,approved:text=>policy.approved(text),inspect:()=>live};
  const authority=transferAuthority(db,{...gate,destination:target,binding:b,controller:a.hostId,generation:1,
    ...(supervisor ? {supervisor} : {verifyExit:(_req,attempt)=>attempt===policy.exited}),resolveDirectory:target.directoryIdentity.bind(target),channel,recipientKey:recipient.privateKey});
  const packet=await deliverTransfer(history,selection,gate,channel,writer.privateKey,(_to,body)=>body);
  const receiver=await authority.receiveEncrypted(packet);
  const preview=()=>target.taskPreview(b.registrationId);
  const link=(request=receiver)=>target.linkTransferredTask(b.registrationId,request);
  const record=async(eventId,changes={})=>{
    const reviewed=JSON.parse(bytes);
    return target.projectTasks(b.registrationId,'record',[taskId,{eventId,
      goal:reviewed.goal,next:reviewed.next,commit:reviewed.commit,changes:reviewed.changes,
      status:'reassigned',assignee:reviewed.provider,decision:'Review the checked file',rationale:'Local comparison',
      verification:{command:'check fixture content',result:'pass'},files:['tracked.txt'],unresolved:[],...changes}]);
  };
  return {source,target,a,b,db,receiver,preview,link,bytes,abort,control,live,policy,taskId,note,second,packet,authority,
    stateDir:join(root,'target-state'),record,
    reopen:()=>authority.receiveEncrypted(packet)};
}

test('encrypted intake links one task across independent checkouts without importing private history',async t=>{
  const {target,b,preview,link,bytes,taskId,note,second,reopen}=await independentRegistries(t);
  assert.ok(compareTransfer(bytes,await preview(),10).blockers.includes('link-task'));
  await assert.rejects(link(JSON.parse(bytes)),/authenticated transfer/);
  writeFileSync(join(second,'tracked.txt'),'local work');
  await assert.rejects(link(),/clean matching checkout/);
  assert.deepEqual((await preview()).history.tasks,[]);
  writeFileSync(join(second,'tracked.txt'),'synthetic');
  const first=await link();
  const {verificationId}=first;
  assert.match(verificationId,/^[0-9a-f-]{36}$/);
  assert.notEqual(verificationId,note.eventId);
  assert.deepEqual(first,{taskId,verificationId,duplicate:false,writeAllowed:false});
  assert.deepEqual(await link(await reopen()),{...first,duplicate:true});
  const incoming=await preview();
  assert.deepEqual(incoming.history.tasks.map(row=>row.taskId),[taskId]);
  assert.equal(incoming.history.memory.length,0);
  assert.doesNotMatch(JSON.stringify(incoming.history),/SOURCE_PRIVATE|selected goal/);
  const compared=compareTransfer(bytes,incoming,10);
  assert.equal(compared.writeAllowed,false);
  assert.ok(compared.blockers.includes('verify-task-evidence'));
  assert.ok(!compared.blockers.includes('link-task'));
  assert.ok(!compared.blockers.includes('reconcile-task-history'));
  const other=JSON.stringify({...JSON.parse(bytes),command:id()});
  assert.ok(compareTransfer(other,incoming,10).blockers.includes('reconcile-task-history'));
  await target.projectTasks(b.registrationId,'record',[taskId,{...note,eventId:id(),decision:'local evidence'}]);
  await assert.rejects(link(),/existing task history/);
  assert.ok(compareTransfer(bytes,await preview(),10).blockers.includes('reconcile-task-history'));
  assert.equal((await preview()).history.memory[0].latest.decision,'local evidence');
});

test('intake rolls back if consent changes and rejects stale controllers or pending records',async t=>{
  const {preview,link,bytes,abort,control,policy,live}=await independentRegistries(t);
  let approvals=0;
  policy.approved=text=>text===bytes && ++approvals===1;
  await assert.rejects(link(),/exact transfer/);
  assert.equal(approvals,2);
  assert.deepEqual((await preview()).history.tasks,[]);
  policy.approved=text=>text===bytes;
  live.targetUnsent=1;
  await assert.rejects(link(),/unsent records/);
  live.targetUnsent=0;
  policy.time=registryExpires;
  await assert.rejects(link(),/expiry/);
  policy.time=registryStart;
  control.replace(control.current(),id());
  await assert.rejects(link(),/controller/);
  abort.abort();
  await assert.rejects(link(),/revoked/);
  assert.deepEqual((await preview()).history.tasks,[]);
});

test('local verification precedes a single new process in the destination checkout',{timeout:30000},async t=>{
  const {link,target,b,taskId,preview,bytes,receiver,reopen,second,policy,record}=await independentRegistries(t);
  const {verificationId:eventId}=await link();
  const {goal,next,provider}=JSON.parse(bytes);
  assert.notEqual(eventId,JSON.parse(bytes).eventId);
  const file=join(second,'tracked.txt');
  assert.equal(readFileSync(file,'utf8'),'synthetic');
  await record(eventId);
  const decision=compareTransfer(bytes,await preview(),policy.time);
  assert.ok(!decision.blockers.includes('verify-task-evidence'));
  assert.ok(!decision.blockers.includes('reconcile-task-history'));
  assert.equal(decision.writeAllowed,false);
  const reference={...b,taskId,eventId,assignee:provider};
  assert.equal((await target.resumeEvidence(b.registrationId,reference)).decision,'Review the checked file');
  const claim=await receiver.start();
  assert.equal(claim.acquired,true);
  assert.equal(claim.route,'new-session');
  const retry=await reopen();
  assert.equal((await retry.start()).acquired,false);
  const child=await receiver.launch(claim.attempt,grant=>{
    assert.deepEqual(grant.context,{goal,next});
    assert.equal(grant.provider,'codex');
    // Execute only this fixed fixture. No input from the transfer is executable.
    return spawn(process.execPath,['-e',`
      const text=require('node:fs').readFileSync('tracked.txt','utf8');
      process.exit(text==='synthetic'?0:1);
    `],{cwd:second,windowsHide:true,stdio:'ignore',timeout:5000});
  });
  const exit=once(child,'exit');
  await assert.rejects(retry.launch(claim.attempt,()=>assert.fail('replayed launch')),/previous local run/);
  assert.deepEqual(await exit,[0,null]);
  policy.exited=claim.attempt;
  assert.equal(receiver.stopped(claim.attempt).state,'finished');
  assert.deepEqual(await (await reopen()).start(),{acquired:false,state:'finished'});
});

test('a fresh receiver cannot claim from a receipt or a verification for another provider',async t=>{
  const {link,record,receiver,reopen}=await independentRegistries(t);
  await assert.rejects(receiver.start(),/exact reviewed transfer/);
  const {verificationId}=await link();
  await assert.rejects(receiver.start(),/latest local assignment/);
  await record(verificationId,{assignee:'claude'});
  await assert.rejects((await reopen()).start(),/selected task and provider/);
});

test('a new local decision or a changed file blocks launch despite cached supervisor observations',async t=>{
  const {link,record,receiver,second,reopen}=await independentRegistries(t);
  const {verificationId}=await link();
  await record(verificationId);
  const file=join(second,'tracked.txt');
  writeFileSync(file,'changed before claim');
  await assert.rejects(receiver.start(),/clean matching checkout/);
  writeFileSync(file,'synthetic');
  const claim=await receiver.start();
  assert.ok(claim.acquired);
  let launches=0;
  const launch=()=>receiver.launch(claim.attempt,()=>({pid:++launches}));
  rmSync(file);
  await assert.rejects(launch(),/clean matching checkout/);
  writeFileSync(file,'synthetic');
  await record(id(),{assignee:'claude'});
  await assert.rejects(launch(),/latest local assignment/);
  await assert.rejects((await reopen()).start(),/latest local assignment/);
  assert.equal(launches,0);
  assert.equal(receiver.revoke().state,'cancelling');
});

test('a local run taking the checkout after claim blocks the transfer until confirmed exit',
  {timeout:30000},async t=>{
    const {link,record,receiver,second,stateDir,policy}=await independentRegistries(t);
    const {verificationId}=await link();
    await record(verificationId);
    const claim=await receiver.start();
    const runtime=new LocalRuntime({stateDir});
    let launches=0;
    const launch=()=>receiver.launch(claim.attempt,()=>({pid:++launches}));
    try {
      const {run}=await runtime.startFixture({workspace:second,mode:'wait'});
      await assert.rejects(launch(),/previous local run/);
      assert.equal(launches,0);
      await runtime.cancel(run.id);
      assert.equal((await runtime.wait(run.id,{timeoutMs:15000})).state,'cancelled');
      assert.equal((await launch()).pid,1);
      policy.exited=claim.attempt;
      assert.equal(receiver.stopped(claim.attempt).state,'finished');
    } finally { await runtime.close(); }
  });

test('lost transfer launch reply fences local writers across restart until the exact exit is confirmed',
  {timeout:30000},async t=>{
    const {link,record,receiver,second,stateDir,policy,reopen,target,bytes}=await independentRegistries(t);
    const {verificationId}=await link();
    await record(verificationId);
    const claim=await receiver.start();
    await assert.rejects(receiver.launch(claim.attempt,()=>{throw Error('lost reply');}),/lost reply/);
    const recovered=await reopen();
    const fake={command:JSON.parse(bytes).command,attempt:claim.attempt,state:'finished'};
    assert.throws(()=>target.releaseTransferWorkspace(fake),/Confirm exit/);
    const blocked=async()=>{
      const local=new LocalRuntime({stateDir});
      try {
        await assert.rejects(local.startFixture({workspace:second}),{code:'WORKSPACE_BUSY'});
      } finally { await local.close(); }
    };
    await blocked();
    assert.equal(recovered.revoke().state,'cancelling');
    assert.equal(recovered.stopped(id()).state,'cancelling');
    assert.throws(()=>recovered.stopped(claim.attempt),/claim/);
    await blocked();
    policy.exited=claim.attempt;
    assert.equal(recovered.stopped(claim.attempt).state,'cancelled');
    const local=new LocalRuntime({stateDir});
    try {
      const {run}=await local.startFixture({workspace:second,mode:'wait'});
      assert.equal(recovered.stopped(claim.attempt).state,'cancelled');
      await assert.rejects(local.startFixture({workspace:second}),{code:'WORKSPACE_BUSY'});
      await local.cancel(run.id);
      assert.equal((await local.wait(run.id,{timeoutMs:15000})).state,'cancelled');
    } finally { await local.close(); }
  });

test('only the destination can consume its reserved verification and launch rechecks origin',async t=>{
  const {link,record,receiver,target,second,b,taskId,note,stateDir,preview,bytes,policy,reopen}=await independentRegistries(t);
  const {verificationId:eventId}=await link();
  const sibling=join(second,'..','side');
  execFileSync('git',['-c','core.hooksPath=.no-hooks','-C',second,'worktree','add','-q','--detach',sibling]);
  const other=await target.bindCheckout((await target.addProject(sibling)).id,b.realmId,b.logicalProjectId);
  await assert.rejects(target.projectTasks(other.registrationId,'record',[taskId,{...note,eventId}]),/reserved/);
  assert.equal((await record(eventId)).duplicate,false);
  const claim=await receiver.start();
  assert.equal(claim.acquired,true);
  // Simulate a registry with history but no evidence of where this check ran.
  forgetFixtureOrigin(stateDir,eventId);
  assert.equal((await target.projectTasks(b.registrationId,'evidence',[taskId,eventId])).eventId,eventId);
  await assert.rejects(record(eventId),/fresh event/);
  assert.ok(compareTransfer(bytes,await preview(),policy.time).blockers.includes('verify-in-checkout'));
  await assert.rejects(receiver.launch(claim.attempt,()=>assert.fail('unexpected launch')),/latest local assignment/);
  await assert.rejects((await reopen()).start(),/latest local assignment/);
});

function forgetFixtureOrigin(stateDir,eventId) {
  const db=new DatabaseSync(join(stateDir,'projects.sqlite'));
  try { assert.equal(db.prepare('DELETE FROM handoff_locations WHERE event=?').run(eventId).changes,1); }
  finally { db.close(); }
}

test('renew only a reviewed legacy receipt and require fresh verification before claiming',async t=>{
  const {link,target,b,taskId,receiver,reopen,record,preview,bytes,policy,stateDir,live}=await independentRegistries(t);
  const {verificationId:old}=await link();
  const renew=(request=receiver,prior=old)=>target.linkTransferredTask(b.registrationId,request,prior);
  await record(old);
  await assert.rejects(renew(),/legacy verification/);
  forgetFixtureOrigin(stateDir,old);
  await assert.rejects(link(),/existing task history/);
  await assert.rejects(renew(receiver,id()),/legacy verification/);
  await assert.rejects(renew(JSON.parse(bytes)),/authenticated transfer/);
  live.targetUnsent=1;
  await assert.rejects(renew(),/unsent records/);
  live.targetUnsent=0;
  let calls=0;
  policy.approved=text=>text===bytes && ++calls===1;
  await assert.rejects(renew(),/exact transfer/);
  assert.equal((await preview()).history.transferReceipts[0].verificationId,old);
  policy.approved=text=>text===bytes;
  const retry=await reopen();
  const [first,next]=await Promise.all([renew(),renew(retry)]);
  assert.equal(first.verificationId,next.verificationId);
  assert.notEqual(first.verificationId,old);
  assert.equal(first.writeAllowed,false);
  assert.notEqual(first.duplicate,next.duplicate);
  assert.equal((await target.projectTasks(b.registrationId,'evidence',[taskId,old])).eventId,old);
  await assert.rejects(record(old),/fresh event/);
  await assert.rejects(receiver.start(),/latest local assignment/);
  const pending=compareTransfer(bytes,await preview(),policy.time);
  assert.ok(pending.blockers.includes('verify-task-evidence'));
  assert.ok(!pending.blockers.includes('reconcile-task-history'));
  await record(first.verificationId);
  await assert.rejects(renew(),/legacy verification/);
  assert.equal((await target.projectTasks(b.registrationId,'summary',[taskId])).count,2);
  assert.equal((await (await reopen()).start()).acquired,true);
  await assert.rejects(renew(),/existing command/);
});

test('legacy receipt renewal never skips a newer local decision',async t=>{
  const {link,target,b,receiver,record,stateDir,preview}=await independentRegistries(t);
  const {verificationId}=await link();
  await record(verificationId);
  forgetFixtureOrigin(stateDir,verificationId);
  await record(id(),{decision:'keep local work'});
  await assert.rejects(target.linkTransferredTask(b.registrationId,receiver,verificationId),/legacy verification/);
  assert.equal((await preview()).history.transferReceipts[0].verificationId,verificationId);
});

function returnSender({taskId,live,a,db,policy}) {
  return async function send(origin,from,destination,to,row,prior,supervisor) {
    const selection={command:id(),taskId,target:to.hostId,checkout:to.checkoutId,provider:row.assignee,
      generation:1,expires:registryExpires,returnToEvent:prior.eventId};
    const history=async()=>(await origin.taskPreview(from.registrationId)).history;
    const reviewed=reviewTransfer(await history(),selection);
    const gate={now:()=>registryStart,elapsed:()=>0,approved:bytes=>bytes===reviewed,inspect:()=>live};
    const [writer,recipient]=await Promise.all([generateKeyPair('EdDSA'),generateKeyPair('RSA-OAEP-256')]);
    const channel=transferChannel({realmId:a.realmId,logicalProjectId:a.logicalProjectId,source:from.hostId,
      target:to.hostId,epoch:1,writer:writer.publicKey,recipient:recipient.publicKey,signal:new AbortController().signal});
    const authority=transferAuthority(db,{...gate,destination,binding:to,controller:from.hostId,generation:1,
      ...(supervisor?{supervisor}:{verifyExit:(_req,attempt)=>attempt===policy.exited}),
      resolveDirectory:destination.directoryIdentity.bind(destination),
      channel,recipientKey:recipient.privateKey});
    await assert.rejects(deliverTransfer(history,{...selection,returnToEvent:id()},gate,channel,writer.privateKey,
      ()=>assert.fail('altered review')),/exact transfer/);
    const packet=await deliverTransfer(history,selection,gate,channel,writer.privateKey,(_to,body)=>body);
    const opened=await authority.receiveEncrypted(packet);
    return {opened,accept:()=>destination.linkTransferredTask(to.registrationId,opened),
      compare:async()=>compareTransfer(reviewed,await destination.taskPreview(to.registrationId),10)};
  };
}

test('an encrypted round trip preserves both local histories and requires the reviewed destination event',async t=>{
  const {source,target,a,b,link,receiver,record,taskId,note,policy,db,live,stateDir}=await independentRegistries(t);
  const initial=await link();
  await record(initial.verificationId);
  const running=await receiver.start();
  const verify=async(registry,where,assignee,goal)=> {
    const row={...note,eventId:id(),assignee,goal};
    await registry.projectTasks(where.registrationId,'record',[taskId,row]);
    return row;
  };
  const returning=await verify(target,b,'claude','Review first result');
  const cli=JSON.parse(execFileSync(process.execPath,['apps/cli/src/main.mjs','project','review-transfer',
    b.registrationId,taskId,a.hostId,a.checkoutId,'claude','1','--return-to-event',note.eventId,
    '--state-dir',stateDir],{encoding:'utf8'}));
  assert.equal(cli.returnToEvent,note.eventId);
  assert.equal(cli.eventId,returning.eventId);
  claimControl(db,a.hostId).enroll(b.hostId);
  const send=returnSender({taskId,live,a,db,policy});
  const back=await send(target,b,source,a,returning,note);
  assert.ok((await back.compare()).blockers.includes('confirm-return-event'));
  await assert.rejects(back.accept(),/previous writer/);
  policy.exited=running.attempt;
  receiver.stopped(running.attempt);
  const returned=await back.accept();
  assert.equal((await back.accept()).verificationId,returned.verificationId);
  assert.ok((await back.compare()).blockers.includes('verify-task-evidence'));
  await assert.rejects(back.opened.start(),/latest local assignment/);
  await source.projectTasks(a.registrationId,'record',[taskId,{...returning,eventId:returned.verificationId}]);
  const second=await back.opened.start();
  assert.equal(second.provider,'claude');
  policy.exited=second.attempt;
  back.opened.stopped(second.attempt);
  const again=await verify(source,a,'codex','Review next result');
  const stale=await send(source,a,target,b,again,returning);
  const newer=await verify(target,b,'claude','Keep this decision');
  await assert.rejects(stale.accept(),/destination event/);
  const final=await send(source,a,target,b,again,newer);
  const renewed=await final.accept();
  assert.notEqual(renewed.verificationId,initial.verificationId);
  await target.projectTasks(b.registrationId,'record',[taskId,{...again,eventId:renewed.verificationId}]);
  assert.equal((await final.opened.start()).provider,'codex');
  assert.equal((await target.projectTasks(b.registrationId,'summary',[taskId])).count,4);
  assert.equal((await source.projectTasks(a.registrationId,'summary',[taskId])).count,3);
  assert.equal((await source.projectTasks(a.registrationId,'evidence',[taskId,note.eventId])).goal,note.goal);
  await assert.rejects(receiver.start(),/exact reviewed transfer/);
});

test('verification cannot supersede an intervening decision after linking',async t=>{
  const {link,record,preview,receiver}=await independentRegistries(t);
  const {verificationId}=await link();
  const newer=id();
  await record(newer,{decision:'preserve this'});
  await assert.rejects(record(verificationId),/newer local decision/);
  assert.equal((await preview()).history.memory[0].latest.eventId,newer);
  await assert.rejects(receiver.start(),/latest local assignment/);
});

test('a pinned transfer supervisor holds the checkout through channel loss and real descendant exit',
  {timeout:20000},async t=>{
    const {transferFixtureSupervisor}=await import('../packages/runtime/src/fixture-supervisor.mjs');
    const supervisor=transferFixtureSupervisor();
    const {link,record,receiver,abort,reopen,stateDir,second,db}=await independentRegistries(t,supervisor);
    const {verificationId}=await link();
    await record(verificationId);
    const {attempt}=await receiver.start();
    const recovered=await reopen();
    const local=new LocalRuntime({stateDir});
    try {
      await assert.rejects(receiver.launch(attempt,()=>assert.fail('substituted launcher')),/supervisor/);
      const handle=await receiver.launch(attempt);
      assert.equal(await handle.ready,true);
      assert.equal(supervisor.requestStop(id(),attempt),false);
      assert.throws(()=>recovered.stopped(attempt),/claim/);
      await assert.rejects(local.startFixture({workspace:second}),{code:'WORKSPACE_BUSY'});
      abort.abort();
      await handle.closed;
      assert.equal(db.prepare('SELECT state FROM local_claim WHERE attempt=?').get(attempt).state,'cancelling');
      await assert.rejects(local.startFixture({workspace:second}),{code:'WORKSPACE_BUSY'});
      assert.equal(recovered.stopped(attempt).state,'cancelled');
      assert.equal(db.prepare('SELECT count(*) n FROM local_directory_writer').get().n,0);
      const {run}=await local.startFixture({workspace:second,mode:'complete'});
      assert.equal((await local.wait(run.id,{timeoutMs:10000})).state,'completed');
    } finally {
      abort.abort();
      await local.close();
    }
  });

test('supervised transfer can settle revocation before launch without inventing process exit',async t=>{
  const {transferFixtureSupervisor}=await import('../packages/runtime/src/fixture-supervisor.mjs');
  const {link,record,receiver,reopen,abort}=await independentRegistries(t,transferFixtureSupervisor());
  await record((await link()).verificationId);
  const {attempt}=await receiver.start();
  const recovered=await reopen();
  assert.throws(()=>recovered.stopped(attempt),/claim/);
  abort.abort();
  await Promise.resolve();
  assert.equal(recovered.stopped(attempt).state,'cancelled');
  assert.throws(()=>receiver.launch(attempt),/revoked/);
});

test('supervised transfer with a lost launch reply keeps the replacement controller fenced',
  {timeout:20000},async t=>{
    const {transferFixtureSupervisor}=await import('../packages/runtime/src/fixture-supervisor.mjs');
    const tree=transferFixtureSupervisor();
    let handle;
    const supervisor={...tree,launch(...args) {
      handle=tree.launch(...args);
      throw Error('lost launch reply');
    }};
    const {link,record,receiver,reopen,abort,control}=await independentRegistries(t,supervisor);
    await record((await link()).verificationId);
    const {attempt}=await receiver.start();
    const recovered=await reopen();
    try {
      await assert.rejects(receiver.launch(attempt),/lost launch reply/);
      assert.equal(await handle.ready,true);
      assert.equal(recovered.revoke().state,'cancelling');
      const replacement=control.replace(control.current(),id());
      assert.throws(()=>control.recover(replacement,()=>true));
      assert.throws(()=>recovered.stopped(attempt),/claim/);
      await handle.closed;
      assert.throws(()=>control.recover(replacement,()=>true));
      assert.equal(recovered.stopped(attempt).state,'cancelled');
      assert.equal(control.recover(replacement,()=>true).ready,1);
    } finally { abort.abort(); }
  });

test('new unsent records during directory resolution block both directions at launch',t=>{
  for (const reverse of [false,true]) for (const queue of ['sourceUnsent','targetUnsent']) {
    const {a,b,live,send,connect}=fixture(t);
    const [from,to]=reverse?[b,a]:[a,b];
    let resolvingLaunch=false, launches=0;
    const receiver=connect(to,from,()=>{
      if (resolvingLaunch) live[queue]=1;
      return '1:42';
    })(send(from,to));
    const {attempt}=receiver.start();
    resolvingLaunch=true;
    const spawn=()=>{launches++;return {};};
    assert.throws(()=>receiver.launch(attempt,spawn),/unsent records/);
    live[queue]=0;
    assert.throws(()=>receiver.launch(attempt,spawn));
    assert.equal(launches,0);
    assert.equal(receiver.revoke().state,'cancelling');
    assert.equal(receiver.stopped(attempt).state,'cancelled');
  }
});

test('encrypted transfer checks the queue after durable workspace reservation',async t=>{
  const {link,record,receiver,target,live,policy,second,stateDir}=await independentRegistries(t);
  await record((await link()).verificationId);
  const {attempt}=await receiver.start();
  const verify=target.withTransferEvidence.bind(target);
  t.mock.method(target,'withTransferEvidence',(key,bytes,action,paths)=>
    verify(key,bytes,reserve=>action(token=>{
      reserve(token);
      live.targetUnsent=1;
    }),paths));
  let launches=0;
  await assert.rejects(receiver.launch(attempt,()=>({pid:++launches})),/unsent records/);
  assert.equal(launches,0);
  const local=new LocalRuntime({stateDir});
  try {
    await assert.rejects(local.startFixture({workspace:second}),{code:'WORKSPACE_BUSY'});
    assert.equal(receiver.revoke().state,'cancelling');
    policy.exited=attempt;
    assert.equal(receiver.stopped(attempt).state,'cancelled');
    const {run}=await local.startFixture({workspace:second,mode:'complete'});
    assert.equal((await local.wait(run.id,{timeoutMs:15000})).state,'completed');
  } finally { await local.close(); }
});

test('a destination refuses a delayed transfer launch when only its elapsed clock advances',async t=>{
  const {link,record,receiver,policy}=await independentRegistries(t);
  const {verificationId}=await link();
  await record(verificationId);
  const claim=await receiver.start();
  assert.equal(claim.acquired,true);
  policy.tick=registryLifetime;
  let started=false;
  await assert.rejects(receiver.launch(claim.attempt,()=>{started=true;return {pid:1};}),/conflicting/);
  assert.equal(started,false);
  assert.equal(receiver.revoke().state,'cancelling');
  policy.exited=claim.attempt;
  assert.equal(receiver.stopped(claim.attempt).state,'cancelled');
});

test('encrypted launch checks retained task and checkout owners even without a busy workspace',async t=>{
  const {Store}=await import('../packages/runtime/src/store.mjs');
  const {link,record,receiver,stateDir,policy,b,taskId}=await independentRegistries(t);
  const {verificationId}=await link();
  await record(verificationId);
  const store=new Store(stateDir);
  try {
    const retain=binding=>{
      const run=id();
      store.tx(()=>{
        store.run('INSERT INTO runs(id,task_id,attempt_id,mode,state,ownership_retained) VALUES(?,?,?,?,?,?)',
          run,binding.taskId,id(),'codex-read-only','interrupted',1);
        store.addEvent(run,'run_created',{binding});
        store.addEvent(run,'interrupted');
      });
      return ()=>store.run('UPDATE runs SET ownership_retained=0 WHERE id=?',run);
    };
    const releaseTask=retain({...b,taskId,checkoutId:id()});
    await assert.rejects(receiver.start(),/previous local run/);
    releaseTask();
    const claim=await receiver.start();
    const releaseCheckout=retain({...b,taskId:id()});
    let launches=0;
    const launch=()=>receiver.launch(claim.attempt,()=>({pid:++launches}));
    await assert.rejects(launch(),/previous local run/);
    assert.equal(launches,0);
    releaseCheckout();
    retain({...b,taskId:id(),checkoutId:id()});
    assert.equal((await launch()).pid,1);
    policy.exited=claim.attempt;
    assert.equal(receiver.stopped(claim.attempt).state,'finished');
  } finally {store.close();}
});

test('elapsed approval cannot expire inside the final transfer inspection and still start a writer',async t=>{
  const {link,record,receiver,policy,bytes}=await independentRegistries(t);
  const {verificationId}=await link();
  await record(verificationId);
  const {attempt}=await receiver.start();
  let checks=0,starts=0;
  policy.approved=text=>{
    // Envelope consent, claim consent, then both sides of the post-reservation inspection.
    if (++checks===4) policy.tick=registryLifetime;
    return text===bytes;
  };
  await assert.rejects(receiver.launch(attempt,()=>({pid:++starts})),/conflicting/);
  assert.equal(checks,4);
  assert.equal(starts,0);
  assert.equal(receiver.revoke().state,'cancelling');
  policy.exited=attempt;
  assert.equal(receiver.stopped(attempt).state,'cancelled');
});

test('reviewed unresolved items stay separate from next steps and must match at the destination',async t=>{
  const unresolved=['배포 금지','Wait for exit confirmation X3'];
  for (const received of [[],unresolved.toReversed(),unresolved]) {
    const {link,record,receiver,bytes,preview,policy}=await independentRegistries(t,undefined,unresolved);
    const reviewed=JSON.parse(bytes);
    assert.deepEqual(reviewed.unresolved,unresolved);
    assert.deepEqual(reviewed.next,['verify']);
    const {verificationId}=await link();
    await record(verificationId,{unresolved:received});
    const report=compareTransfer(bytes,await preview(),policy.time);
    assert.equal(report.unresolvedCount,2);
    assert.ok(report.blockers.includes('review-unresolved'));
    assert.ok(!JSON.stringify(report).includes(unresolved[0]));
    if (received!==unresolved) {
      assert.ok(report.blockers.includes('verify-task-evidence'));
      await assert.rejects(receiver.start(),/Verify the selected task/);
      continue;
    }
    assert.ok(!report.blockers.includes('verify-task-evidence'));
    const claim=await receiver.start();
    assert.deepEqual(claim.context.unresolved,unresolved);
    claim.context.unresolved.length=0;
    const handle=await receiver.launch(claim.attempt,grant=>{
      assert.deepEqual(grant.context.unresolved,unresolved);
      return {pid:1};
    });
    assert.equal(handle.pid,1);
    policy.exited=claim.attempt;
    assert.equal(receiver.stopped(claim.attempt).state,'finished');
  }
});

test('opposing processes cannot both launch after losing the winner reply',{timeout:20000},async t=>{
  const {a,b,root,live,send,authority}=fixture(t);
  const jobs=[[a,b],[b,a]].map(([from,to])=>{
    authority(to,from,undefined,{localRehearsal:true}); // enroll before starting either contender
    return {binding:to,controller:from.hostId,bytes:send(from,to),live};
  });
  const contenders=[];
  try {
    for(const job of jobs) {
      const cwd=join(root,job.binding.hostId);
      mkdirSync(cwd);
      const child=fork(new URL('./fixtures/transfer-contender.mjs',import.meta.url),
        [join(root,'control.db')],{cwd,execArgv:[],stdio:['pipe','ignore','inherit','ipc'],
          env:{HOME:cwd,USERPROFILE:cwd,PATH:process.env.PATH,...(process.platform==='win32'?
            {SystemRoot:process.env.SystemRoot,WINDIR:process.env.WINDIR,TEMP:cwd,TMP:cwd}:{})}});
      const exit=once(child,'exit');
      const dropped=once(child,'disconnect');
      const ready=Promise.race([once(child,'message').then(([status])=>status),exit.then(()=>'early exit')]);
      contenders.push({child,exit,dropped,ready,job,marker:join(cwd,'started.json')});
      child.send(job);
    }
    assert.deepEqual(await Promise.all(contenders.map(c=>c.ready)),['ready','ready']);
    for(const {child} of contenders) child.send('start');
    await Promise.all(contenders.map(c=>c.dropped));
    const winners=contenders.filter(c=>existsSync(c.marker));
    assert.equal(winners.length,1);
    const [owner]=winners;
    const other=contenders.find(c=>c!==owner);
    assert.deepEqual(await other.exit,[0,null]);
    const started=JSON.parse(readFileSync(owner.marker,'utf8'));
    const recover=({job,child})=>authority(job.binding,job.binding===a?b:a,undefined,
      {localRehearsal:true,verifyExit:(_,attempt)=>child.exitCode===0 && attempt===started.attempt}).receive(job.bytes);
    const original=recover(owner),reverse=recover(other);
    assert.equal(owner.child.exitCode,null);
    assert.deepEqual(original.start(),{acquired:false,state:'claimed'});
    let duplicates=0;
    assert.throws(()=>original.launch(started.attempt,()=>({pid:++duplicates})));
    assert.equal(duplicates,0);
    assert.equal(original.revoke().state,'cancelling');
    assert.throws(()=>original.stopped(started.attempt));
    assert.throws(()=>reverse.start(),/UNIQUE constraint failed: local_claim\.task/);
    owner.child.stdin.end();
    assert.deepEqual(await owner.exit,[0,null]);
    assert.throws(()=>reverse.start(),/UNIQUE constraint failed: local_claim\.task/);
    assert.equal(original.stopped(id()).state,'cancelling');
    assert.equal(original.stopped(started.attempt).state,'cancelled');
    const next=reverse.start();
    assert.equal(next.acquired,true);
    assert.notEqual(next.provider,started.provider);
    assert.equal(next.provider,JSON.parse(other.job.bytes).provider);
  } finally {
    for (const {child} of contenders) if(child.exitCode===null && child.signalCode===null) child.kill();
    await Promise.allSettled(contenders.map(c=>c.exit));
  }
});

test('source consent withdrawn during final inspection prevents relay delivery',async t=>{
  const {a,live,approved,send}=fixture(t);
  const bytes=send(), selection=JSON.parse(bytes);
  const history={binding:a,tasks:[{taskId:selection.taskId}],runs:[],
    memory:[{recordedHere:true,taskId:selection.taskId,comparison:'same-changes',
      latest:{...selection,unresolved:[],verification:{result:'pass'}}}]};
  let sealed=false, deliveries=0;
  const channel={active:()=>true,seal:async()=>{sealed=true;return 'synthetic';}};
  const gate={approved:text=>approved.has(text),now:()=>10,inspect:()=>{
    if (sealed) approved.delete(bytes);
    return live;
  }};
  await assert.rejects(deliverTransfer(()=>history,selection,gate,channel,null,()=>++deliveries),/Review the exact transfer/);
  assert.equal(sealed,true);
  assert.equal(deliveries,0);
});

test('destination consent withdrawn during final snapshot comparison prevents launch',async t=>{
  const {link,record,receiver,target,live,policy}=await independentRegistries(t);
  await record((await link()).verificationId);
  const {attempt}=await receiver.start();
  const verify=target.withTransferEvidence.bind(target);
  t.mock.method(target,'withTransferEvidence',(key,bytes,action,paths)=>
    verify(key,bytes,reserve=>action(token=>{
      reserve(token);
      live.target={...live.target,get conflicts(){policy.approved=()=>false;return 0;}};
    }),paths));
  let launches=0;
  await assert.rejects(receiver.launch(attempt,()=>({pid:++launches})),/Review the exact transfer/);
  assert.equal(launches,0);
  assert.equal(receiver.revoke().state,'cancelling');
  policy.exited=attempt;
  assert.equal(receiver.stopped(attempt).state,'cancelled');
});

test('encrypted loopback retry after lost launch response fences the reverse handoff until verified exit',
  {timeout:30000},async t=>{
    const {createServer}=await import('node:http');
    const {transferFixtureSupervisor}=await import('../packages/runtime/src/fixture-supervisor.mjs');
    let launches=0;
    const tree=transferFixtureSupervisor();
    const fixture=await independentRegistries(t,{...tree,launch(...args){
      launches++;
      return tree.launch(...args);
    }});
    const {link,record,packet,authority,source,target,a,b,taskId,note,db,abort}=fixture;
    await record((await link()).verificationId);
    const route='/'+id();
    let first,retry,handle,reverse,secondHandle,failure,requests=0,done=false;
    const server=createServer((req,res)=>{
      (async()=>{
        if (req.method!=='POST' || req.url!==route) return res.writeHead(404).end();
        let body='';
        for await (const chunk of req) {
          body+=chunk;
          if (body.length>packet.length) throw Error('Unexpected packet size');
        }
        if (body!==packet) throw Error('Unexpected encrypted packet');
        const opened=await authority.receiveEncrypted(body);
        if (++requests===1) {
          first=await opened.start();
          assert.equal(first.provider,'codex');
          handle=await opened.launch(first.attempt);
          assert.equal(await handle.ready,true);
          res.destroy(); // No acknowledgement, no channel revocation.
          return;
        }
        retry=opened;
        await assert.rejects(retry.start(),/previous local run/);
        res.writeHead(409).end();
      })().catch(error=>{failure=error;res.destroy();});
    });
    try {
      server.listen(0,'127.0.0.1');
      await once(server,'listening');
      const post=()=>fetch('http://127.0.0.1:'+server.address().port+route,{
        method:'POST',body:packet,redirect:'error',signal:AbortSignal.timeout(10000)
      });
      await assert.rejects(post(),{name:'TypeError'});
      if (failure) throw failure;
      assert.equal((await post()).status,409);
      assert.equal(requests,2);
      assert.equal(launches,1);
      assert.throws(()=>retry.stopped(first.attempt),/claim/);
      const row={...note,eventId:id(),assignee:'claude',goal:'Return after disconnect'};
      await target.projectTasks(b.registrationId,'record',[taskId,row]);
      claimControl(db,a.hostId).enroll(b.hostId);
      const back=await returnSender(fixture)(target,b,source,a,row,note,transferFixtureSupervisor());
      reverse=back.opened;
      await assert.rejects(back.accept(),/previous writer/);
      assert.equal(retry.revoke().state,'cancelling');
      await handle.closed;
      await assert.rejects(back.accept(),/previous writer/);
      assert.equal(retry.stopped(first.attempt).state,'cancelled');
      const receipt=await back.accept();
      await source.projectTasks(a.registrationId,'record',[taskId,{...row,eventId:receipt.verificationId}]);
      const second=await reverse.start();
      assert.equal(second.provider,'claude');
      secondHandle=await reverse.launch(second.attempt);
      assert.equal(await secondHandle.ready,true);
      assert.equal(reverse.revoke().state,'cancelling');
      await secondHandle.closed;
      assert.equal(reverse.stopped(second.attempt).state,'cancelled');
      done=true;
      assert.equal(db.prepare('SELECT count(*) n FROM local_directory_writer').get().n,0);
    } finally {
      server.close();
      server.closeAllConnections();
      abort.abort();
      if (secondHandle && !done) reverse.revoke();
      await Promise.all([handle?.closed,secondHandle?.closed]);
    }
  });

function deliveryProbe(t) {
  const {a,live,approved,send}=fixture(t);
  const selection=JSON.parse(send());
  const history={binding:a,tasks:[{taskId:selection.taskId}],runs:[],
    memory:[{recordedHere:true,taskId:selection.taskId,comparison:'same-changes',
      latest:{...selection,unresolved:[],verification:{result:'pass'}}}]};
  const state={time:10,tick:1,reads:0,sends:0,active:true,listeners:new Set()};
  const gate={approved:text=>approved.has(text),now:()=>state.time,elapsed:()=>state.tick,inspect:()=>live};
  const channel={active:()=>state.active,seal:async()=>'sealed',onRevoked(fn){
    state.listeners.add(fn);
    return ()=>state.listeners.delete(fn);
  }};
  const run=()=>deliverTransfer(()=>{state.reads++;return state.read?.()??history;},
    selection,gate,channel,null,()=>++state.sends);
  return {state,gate,channel,run};
}

test('source delivery loses its remaining review window during selection, sealing or final inspection',async t=>{
  for (const phase of ['read','seal','inspect','rollback','lost-tick','shortened']) {
    const {state,channel,gate,run}=deliveryProbe(t);
    state.read=()=>{
      if (phase==='read') state.tick=91;
      if (phase==='shortened') state.time=99;
    };
    channel.seal=async()=>{
      if (phase==='seal') state.tick=91;
      if (phase==='shortened') state.tick=2;
      if (phase==='rollback') state.time=9;
      if (phase==='lost-tick') state.tick=0;
      return 'sealed';
    };
    const inspect=gate.inspect;
    gate.inspect=()=>{if (phase==='inspect' && state.reads===2) state.tick=91; return inspect();};
    await assert.rejects(run(),/expired/,phase);
    assert.equal(state.sends,0);
    assert.equal(state.listeners.size,0);
  }
});

test('revoking a stalled source review stops waiting and discards late completion', {timeout:3000},async t=>{
  for (const phase of ['first','seal','last']) {
    const {state,channel,run}=deliveryProbe(t);
    const started=Promise.withResolvers(), waiting=Promise.withResolvers();
    const stall=()=>{started.resolve();return waiting.promise;};
    if (phase==='seal') channel.seal=stall;
    else state.read=()=>{if (state.reads===(phase==='first'?1:2)) return stall();};
    const pending=run();
    await started.promise;
    state.active=false;
    for (const listener of state.listeners) listener();
    await assert.rejects(pending,/changed/);
    assert.equal(state.listeners.size,0);
    waiting.reject(new Error('late transport response'));
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(state.sends,0);
  }
});

test('stalled source reads expire without a clock callback and live permission changes block sending',async t=>{
  const {state,gate,channel,run}=deliveryProbe(t);
  state.time=95;
  state.read=()=>new Promise(()=>{});
  await assert.rejects(run(),/expired/);
  assert.equal(state.listeners.size,0);
  state.read=undefined;
  state.time=10;
  channel.seal=async()=>{gate.approved=()=>false;return 'sealed';};
  await assert.rejects(run(),/exact transfer/);
  assert.equal(state.sends,0);
  assert.equal(state.listeners.size,0);
});

test('destination identifies checkout differences only after checking the binding',t=>{
  const {b,send,live}=fixture(t);
  const bytes=send();
  const history={binding:b,tasks:[],runs:[],memory:[]};
  for (const [change,issue] of [
    [{},undefined],
    [{commit:'c'.repeat(40)},'different-commit'],
    [{commit:null},'missing-head'],
    [{incompleteIndex:true},'incomplete-index'],
    [{dirty:false,changes:undefined},'missing-patch'],
    [{changes:undefined},'unchecked-patch'],
    [{changes:'sha256:'+'d'.repeat(64)},'different-patch']
  ]) {
    const checkout={...live.target,...change};
    const report=compareTransfer(bytes,{history,checkout},10);
    assert.equal(report.codeIssue,issue);
    assert.equal(report.writeAllowed,false);
    assert.equal(report.blockers.includes('reconcile-code-and-patch'),Boolean(issue));
    const mismatch=compareTransfer(bytes,{history:{...history,binding:null},checkout},10);
    assert.deepEqual(mismatch,{writeAllowed:false,comparison:'unknown',blockers:['verify-destination-binding']});
  }
});
