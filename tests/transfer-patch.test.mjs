import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync,spawnSync} from 'node:child_process';
import {randomUUID as id} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,readFileSync,readdirSync,linkSync,chmodSync,symlinkSync} from 'node:fs';
import {generateKeyPair} from 'jose';
import {transferChannel} from '../packages/vault/src/transfer.mjs';
import {checkPatchPaths,capturePatch,deliverPatch,reviewPatch,restorePatch} from '../packages/runtime/src/transfer-patch.mjs';

async function setup(t,names=['a.txt','b file.txt']) {
  const root=mkdtempSync(join(tmpdir(),'transfer-text-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:5}));
  const source=join(root,'source'),target=join(root,'target');
  const git=(cwd,...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=test@example.invalid',
    '-c','commit.gpgSign=false','-c','core.hooksPath=.no-hooks',...args],{cwd,windowsHide:true,encoding:'utf8',
    env:{...process.env,GIT_CONFIG_GLOBAL:join(root,'empty'),GIT_CONFIG_NOSYSTEM:'1'}}).trim();
  git(root,'init','-q','-b','main',source);
  for (const name of names) mkdirSync(join(source,name,'..'),{recursive:true});
  for (const name of names) writeFileSync(join(source,name),'base');
  git(source,'add','.');
  git(source,'commit','-qm','fixture');
  git(root,'clone','-q','--no-local',source,target);
  const scope={source:id(),sourceCheckout:id(),target:id(),taskId:id(),eventId:id(),expires:100,
    realmId:id(),logicalProjectId:id()};
  const [writer,reader]=await Promise.all([generateKeyPair('EdDSA'),generateKeyPair('RSA-OAEP-256')]);
  const abort=new AbortController();
  const channel=transferChannel({...scope,writer:writer.publicKey,recipient:reader.publicKey,epoch:1,signal:abort.signal});
  for (const name of names) writeFileSync(join(source,name),'selected text '+name+' · 합성');
  const bytes=await reviewPatch(source,names,scope);
  const {commit,changes}=JSON.parse(bytes);
  const policy={channel,approved:b=>b===bytes,permitted:()=>true,now:()=>10};
  const send=(gate=policy)=>deliverPatch(source,names,scope,gate,writer.privateKey,text=>text);
  const receive=(packet,change={},gate=policy)=>restorePatch(target,root,{...scope,commit,changes,...change},gate,reader.privateKey,packet);
  return {source,target,root,scope,policy,channel,send,receive,names,commit,changes,git,abort};
}

test('selected tracked changes survive encrypted delivery to a new checkout without editing the base',async t=>{
  const {source,target,send,receive,names,commit,changes,git}=await setup(t);
  const packet=await send();
  assert.ok(!packet.includes('selected text'));
  const restored=await receive(packet);
  assert.deepEqual(restored.paths,names);
  assert.equal(restored.writeAllowed,false);
  assert.equal(git(restored.checkout,'rev-parse','HEAD'),commit);
  assert.equal(git(restored.checkout,'remote'),'');
  assert.equal(git(target,'status','--porcelain'),'');
  for (const name of names) {
    assert.equal(readFileSync(join(target,name),'utf8'),'base');
    assert.equal(readFileSync(join(restored.checkout,name),'utf8'),readFileSync(join(source,name),'utf8'));
  }
  assert.equal((await capturePatch(restored.checkout,names)).changes,changes);
});

test('metadata failures identify the Git step without revealing checkout paths or stderr',async t=>{
  const {source,names,git}=await setup(t);
  git(source,'symbolic-ref','HEAD','refs/heads/missing');
  await assert.rejects(capturePatch(source,names),error=>
    /^Cannot verify the local Git checkout\. \(rev-parse, [0-9]+\)$/.test(error.message));
});

test('partial selections, untracked files, hard links and staged changes cannot be sent',async t=>{
  const {source,root,names,send,git}=await setup(t);
  await assert.rejects(capturePatch(source,[names[0]]));
  await assert.rejects(capturePatch(source,['../outside']));
  const extra=join(source,'extra');
  writeFileSync(extra,'not selected');
  await assert.rejects(send());
  rmSync(extra);
  git(source,'add',names[0]);
  await assert.rejects(send());
  git(source,'restore','--staged',names[0]);
  linkSync(join(source,names[0]),join(root,'linked'));
  await assert.rejects(send());
});

test('reject invalid text, oversized replacements, absent files and damaged envelopes',async t=>{
  const {source,names,receive}=await setup(t);
  await assert.rejects(receive('broken'));
  const file=join(source,names[0]);
  for (const bytes of [Buffer.from([0xff]),'a\0b','a'.repeat(65537)]) {
    writeFileSync(file,bytes);
    await assert.rejects(capturePatch(source,names));
  }
  rmSync(file);
  await assert.rejects(capturePatch(source,names));
});

test('ignore-mode Git settings do not admit executable changes or links',{skip:process.platform==='win32'},async t=>{
  const {source,names,git}=await setup(t);
  git(source,'config','core.fileMode','false');
  const file=join(source,names[0]);
  chmodSync(file,0o755);
  await assert.rejects(capturePatch(source,names));
  rmSync(file);
  symlinkSync(names[1],file);
  await assert.rejects(capturePatch(source,names));
});

test('changed approval scope, a dirty destination and late revocation preserve the original folder',async t=>{
  const {target,root,policy,send,receive,names}=await setup(t);
  const packet=await send();
  const before=readdirSync(root);
  for (const key of ['sourceCheckout','target','taskId','eventId','changes','commit']) {
    await assert.rejects(receive(packet,{[key]:id()}));
  }
  await assert.rejects(receive(packet,{}, {...policy,now:()=>100}));
  let count=0;
  await assert.rejects(receive(packet,{}, {...policy,permitted:()=>++count<3}));
  assert.equal(count,3);
  const original=join(target,names[0]);
  writeFileSync(original,'destination changes');
  await assert.rejects(receive(packet));
  assert.equal(readFileSync(original,'utf8'),'destination changes');
  assert.deepEqual(readdirSync(root),before);
});

test('source changes during sealing prevent dispatch',async t=>{
  const {source,channel,policy,send,names}=await setup(t);
  await assert.rejects(send({...policy,channel:{...channel,seal:async(...args)=>{
    const packet=await channel.seal(...args);
    writeFileSync(join(source,names[0]),'updated during review');
    return packet;
  }}}));
});

import {DatabaseSync} from 'node:sqlite';
import {claimControl} from '../packages/runtime/src/local-claim.mjs';
import {ProjectRegistry} from '../packages/runtime/src/projects.mjs';
import {reviewTransfer,deliverTransfer,transferAuthority} from '../packages/runtime/src/resume-transfer.mjs';

test('CLI derives private evidence from selected files and detects drift before resuming',async t=>{
  const {source,root,names,commit,changes}=await setup(t);
  const dir=join(root,'cli-state');
  const registry=new ProjectRegistry(dir);
  try {
    const registration=(await registry.addProject(source)).id;
    const run=(args,input)=>spawnSync(process.execPath,['apps/cli/src/main.mjs','project',...args,
      '--state-dir',dir,'--json'],{input:JSON.stringify(input),encoding:'utf8'});
    const digest=['patch-digest',registration];
    assert.notEqual(run(digest,{paths:names}).status,0);
    const binding=await registry.bindCheckout(registration,id());
    const {taskId}=await registry.projectTasks(registration,'create',['fixture']);
    for (const input of [{paths:[]},{paths:[names[0]]},{paths:names,document:'unexpected'}]) {
      const result=run(digest,input);
      assert.notEqual(result.status,0);
      assert.ok(!(result.stdout+result.stderr).includes('selected text'));
    }
    const result=run(digest,{paths:[...names].reverse()});
    assert.equal(result.status,0,result.stderr);
    const evidence=JSON.parse(result.stdout);
    assert.deepEqual(evidence,{commit,changes});
    const note={eventId:id(),goal:'Check',decision:'local',rationale:'review',files:names,
      verification:{command:'fixture',result:'pass'},status:'reassigned',assignee:'claude',
      next:['inspect'],unresolved:[],...evidence};
    const saved=run(['record-memory',registration,taskId],note);
    assert.equal(saved.status,0,saved.stderr);
    const resume=['resume-preview',registration,taskId,binding.hostId,'claude'];
    const preview=()=>{
      const report=run([...resume,'--selected-patch'],{paths:names});
      assert.equal(report.status,0,report.stderr);
      assert.ok(!report.stdout.includes('selected text'));
      return JSON.parse(report.stdout);
    };
    const unchecked=JSON.parse(run(resume,{}).stdout);
    assert.ok(unchecked.blockers.includes('reconcile-code-and-patch'));
    assert.equal(unchecked.codeIssue,'unchecked-patch');
    assert.ok(unchecked.resolutions.some(r=>r.action.includes('--selected-patch')));
    const verified=preview();
    assert.equal(verified.comparison,'same-changes');
    assert.equal(verified.writeAllowed,false);
    assert.ok(!verified.blockers.includes('reconcile-code-and-patch'));
    assert.ok(verified.blockers.includes('acquire-exclusive-claim'));
    writeFileSync(join(source,names[0]),'new edit after recording');
    const changed=preview();
    assert.ok(changed.blockers.includes('reconcile-code-and-patch'));
    assert.equal(changed.codeIssue,'different-patch');
    assert.equal(changed.writeAllowed,false);
    assert.equal(verified.codeIssue,undefined);
    assert.notEqual(JSON.parse(run(digest,{paths:names}).stdout).changes,changes);
  } finally {registry.close();}
});

test('a reviewed patch survives independent registration and is rechecked before launch',{timeout:30000},async t=>{
  const {source,target,root,names,commit,changes,git}=await setup(t);
  const from=new ProjectRegistry(join(root,'origin-state'));
  const to=new ProjectRegistry(join(root,'receiver-state'));
  const db=new DatabaseSync(':memory:');
  try {
    const a=await from.bindCheckout((await from.addProject(source)).id,id());
    const baseline=await to.bindCheckout((await to.addProject(target)).id,a.realmId,a.logicalProjectId);
    const {taskId}=await from.projectTasks(a.registrationId,'create',['fixture']);
    const note={eventId:id(),goal:'Verify',decision:'local',rationale:'only selected files',files:names,
      verification:{command:'fixture',result:'pass'},status:'reassigned',assignee:'codex',
      next:['inspect'],unresolved:[],commit,changes};
    await from.projectTasks(a.registrationId,'record',[taskId,note]);
    // The transfer wait still races a real timer when both clocks are
    // fixtures. Give Git and encryption the integration test's time budget.
    const expires=30010;
    const scope={realmId:a.realmId,logicalProjectId:a.logicalProjectId,source:a.hostId,
      sourceCheckout:a.checkoutId,target:baseline.hostId,taskId,eventId:note.eventId,expires};
    const [writer,reader]=await Promise.all([generateKeyPair('EdDSA'),generateKeyPair('RSA-OAEP-256')]);
    const channel=transferChannel({...scope,epoch:1,writer:writer.publicKey,recipient:reader.publicKey,
      signal:new AbortController().signal});
    const patch=await reviewPatch(source,names,scope);
    const policy={channel,approved:bytes=>bytes===patch,permitted:()=>true,now:()=>10};
    const packet=await deliverPatch(source,names,scope,policy,writer.privateKey,text=>text);
    const restored=await restorePatch(target,root,{...scope,commit,changes},policy,reader.privateKey,packet);
    const b=await to.bindCheckout((await to.addProject(restored.checkout)).id,a.realmId,a.logicalProjectId);
    const run=(state,args,input)=>spawnSync(process.execPath,['apps/cli/src/main.mjs','project',...args,
      '--selected-patch','--state-dir',join(root,state),'--json'],{input:JSON.stringify(input),encoding:'utf8'});
    const review=['review-transfer',a.registrationId,taskId,b.hostId,b.checkoutId,'codex','1'];
    assert.notEqual(run('origin-state',review,{paths:[names[0]]}).status,0);
    const reviewOutput=run('origin-state',review,{paths:names});
    assert.equal(reviewOutput.status,0,reviewOutput.stderr);
    const document=reviewOutput.stdout.trimEnd();
    assert.ok(!document.includes('selected text'));
    const compare=['compare-transfer',b.registrationId];
    const plain=spawnSync(process.execPath,['apps/cli/src/main.mjs','project',...compare,
      '--state-dir',join(root,'receiver-state'),'--json'],{input:document,encoding:'utf8'});
    assert.equal(plain.status,0,plain.stderr);
    const pending=JSON.parse(plain.stdout);
    assert.equal(pending.codeIssue,'unchecked-patch');
    assert.equal(pending.writeAllowed,false);
    assert.match(pending.resolutions.find(r=>r.code==='reconcile-code-and-patch').action,
      /compare-transfer --selected-patch/);
    assert.ok(!plain.stdout.includes('selected text'));
    assert.notEqual(run('receiver-state',compare,{paths:names}).status,0);
    const report=run('receiver-state',compare,{paths:names,document});
    assert.equal(report.status,0,report.stderr);
    assert.equal(JSON.parse(report.stdout).comparison,'same-changes');
    assert.equal(JSON.parse(report.stdout).writeAllowed,false);
    const history=async()=>(await from.taskPreview(a.registrationId,{patchPaths:names})).history;
    const selection={taskId,command:id(),target:b.hostId,checkout:b.checkoutId,provider:'codex',generation:1,expires};
    const preview=await from.taskPreview(a.registrationId);
    assert.throws(()=>reviewTransfer(preview.history,selection));
    const bytes=reviewTransfer(await history(),selection);
    assert.ok(!bytes.includes('selected text'));
    const state={commit,changes,dirty:true,complete:true,conflicts:0};
    const gate={approved:text=>text===bytes,now:()=>10,elapsed:()=>0,inspect:()=>({allowed:true,currentEvent:true,
      sourceStopped:true,sourceUnsent:0,targetUnsent:0,source:state,target:state})};
    const transfer=await deliverTransfer(history,selection,gate,channel,writer.privateKey,(_target,p)=>p);
    claimControl(db,b.hostId).enroll(a.hostId);
    const receive=paths=>transferAuthority(db,{...gate,channel,destination:to,binding:b,controller:a.hostId,
      generation:1,verifyExit:()=>true,resolveDirectory:to.directoryIdentity.bind(to),
      recipientKey:reader.privateKey,patchPaths:paths}).receiveEncrypted(transfer);
    await assert.rejects(to.linkTransferredTask(b.registrationId,await receive()),/reviewed patch/);
    const receiver=await receive(restored.paths);
    const {verificationId}=await to.linkTransferredTask(b.registrationId,receiver);
    await to.projectTasks(b.registrationId,'record',[taskId,{...note,eventId:verificationId,decision:'destination check'}]);
    const evidence=await to.resumeEvidence(b.registrationId,{...b,taskId,eventId:verificationId,
      assignee:'codex',patchPaths:names});
    assert.equal(evidence.decision,'destination check');
    const claim=await receiver.start();
    const filename=join(restored.checkout,names[0]);
    const original=readFileSync(filename);
    writeFileSync(filename,'modified after claim');
    await assert.rejects(receiver.launch(claim.attempt,()=>assert.fail('unexpected launch')),/reviewed patch/);
    writeFileSync(filename,original);
    const result=await receiver.launch(claim.attempt,()=>({content:readFileSync(filename,'utf8')}));
    assert.equal(result.content,original.toString());
    assert.equal(receiver.stopped(claim.attempt).state,'finished');
    assert.equal(git(target,'status','--porcelain'),'');
  } finally {db.close();from.close();to.close();}
});

test('a POSIX mode change hidden by local Git settings blocks a clean preview and restore',
  {skip:process.platform==='win32'},async t=>{
    const {inspectCheckout}=await import('../packages/runtime/src/handoff.mjs');
    const {target,names,git,send,receive,root}=await setup(t);
    const packet=await send();
    git(target,'config','core.fileMode','false');
    const file=join(target,names[0]);
    chmodSync(file,0o755);
    assert.equal(git(target,'status','--porcelain'),'');
    const before=readdirSync(root);
    const preview=await inspectCheckout(target);
    assert.equal(preview.dirty,true);
    await assert.rejects(receive(packet),/Review the selected files/);
    assert.deepEqual(readdirSync(root),before);
    assert.equal(git(target,'config','core.fileMode'),'false');
    chmodSync(file,0o644);
    assert.equal((await inspectCheckout(target)).dirty,false);
  });

test('unselected executable changes cannot be omitted from a reviewed text patch',
  {skip:process.platform==='win32'},async t=>{
    const {source,names,git}=await setup(t);
    git(source,'restore',names[1]);
    git(source,'config','core.fileMode','false');
    const file=join(source,names[1]);
    chmodSync(file,0o755);
    await assert.rejects(capturePatch(source,[names[0]]),/Review the selected files/);
    chmodSync(file,0o644);
    assert.equal((await capturePatch(source,[names[0]])).files.length,1);
    assert.equal(git(source,'config','core.fileMode'),'false');
  });


test('Hangul paths round trip exactly without aliasing names or editing the clean base',async t=>{
  const names=['문서/인계 기록.md','앱/작업1.txt'];
  const {source,target,send,receive,changes}=await setup(t,names);
  const packet=await send();
  assert.ok(!packet.includes('인계'));
  const restored=await receive(packet);
  assert.deepEqual(restored.paths,names);
  assert.equal((await capturePatch(restored.checkout,names)).changes,changes);
  for (const name of names) {
    assert.equal(readFileSync(join(target,name),'utf8'),'base');
    assert.equal(readFileSync(join(restored.checkout,name),'utf8'),readFileSync(join(source,name),'utf8'));
  }
  for (const bad of [names[0].normalize('NFD'),'문서/CON .txt','앱/작업.','가'.repeat(86)]) {
    await assert.rejects(capturePatch(source,[bad,names[1]]),/Review the selected files/);
  }
});

test('portable patch selection checks tracked aliases before materializing files',()=>{
  const name='Src/문서/파일.txt';
  const inspect=(...others)=>checkPatchPaths([name],[name,...others]);
  inspect('Src/문서/다른.txt','unrelated/파일.txt');
  for (const other of ['src/other','Src/문서./other','Src/문서/파일.TXT',
    'Src/문서/파일.txt/child','Src/문서','Src/문서/other'.normalize('NFD'),name.normalize('NFD')])
    assert.throws(()=>inspect(other));
  assert.throws(()=>checkPatchPaths([name],[]));
  assert.throws(()=>checkPatchPaths([name,'src/other'],[name,'src/other']));
  for (const invalid of ['가'.repeat(81),'con .txt','aux/가','문서/파일.','문서/파일 '])
    assert.throws(()=>checkPatchPaths([invalid],[invalid]));
});

test('patch delivery and restore reject approval withdrawn inside the last permission check',async t=>{
  const {root,send,receive,policy}=await setup(t);
  const packet=await send();
  const before=readdirSync(root);
  function withdrawAt(last) {
    let checks=0, active=true;
    return {...policy,approved:bytes=>active && policy.approved(bytes),
      permitted:()=>{if (++checks===last) active=false;return true;}};
  }
  await assert.rejects(send(withdrawAt(2)),/patch permissions/);
  await assert.rejects(receive(packet,{},withdrawAt(3)),/patch permissions/);
  assert.deepEqual(readdirSync(root),before);
});

test('selected-patch comparison keeps the full review byte budget after JSON escaping',async t=>{
  const {source,root,names,commit,changes}=await setup(t);
  const state=join(root,'local-state');
  const registry=new ProjectRegistry(state);
  const binding=await (async()=>{
    try { return await registry.bindCheckout((await registry.addProject(source)).id,id()); }
    finally { registry.close(); }
  })();
  const ticket={command:id(),realmId:binding.realmId,logicalProjectId:binding.logicalProjectId,
    taskId:id(),eventId:id(),source:id(),sourceCheckout:id(),target:binding.hostId,
    checkout:binding.checkoutId,generation:1,provider:'codex',commit,changes,
    goal:'PRIVATE fixture 검증',next:Array(8).fill('"'.repeat(4000)),expires:Date.now()+300000};
  ticket.next.push('x'.repeat(65536-Buffer.byteLength(JSON.stringify(ticket))-3));
  const document=JSON.stringify(ticket);
  assert.equal(Buffer.byteLength(document),65536);
  const run=input=>spawnSync(process.execPath,['apps/cli/src/main.mjs','project','compare-transfer',
    binding.registrationId,'--state-dir',state,'--selected-patch','--json'],{input,encoding:'utf8'});
  const wrapper=JSON.stringify({paths:names,document});
  assert.ok(Buffer.byteLength(wrapper)>120000);
  const result=run(wrapper);
  assert.equal(result.status,0,result.stderr);
  const review=JSON.parse(result.stdout);
  assert.equal(review.comparison,'same-changes');
  assert.equal(review.writeAllowed,false);
  assert.ok(review.blockers.includes('authenticate-source'));
  assert.doesNotMatch(result.stdout+result.stderr,/PRIVATE|selected text/);
  for (const input of [
    JSON.stringify({paths:names,document:document+' '}),
    JSON.stringify({paths:['a'.repeat(65536)],document:'PRIVATE'}),
    wrapper+' '.repeat(193*1024+1-Buffer.byteLength(wrapper))
  ]) {
    const denied=run(input);
    assert.equal(denied.status,2,denied.stderr);
    assert.equal(denied.stdout,'');
    assert.doesNotMatch(denied.stderr,/PRIVATE|selected text/);
  }
});
