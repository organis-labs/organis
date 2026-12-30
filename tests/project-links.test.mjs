import {reviewTransfer,releaseTransfer} from '../packages/runtime/src/resume-transfer.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ProjectRegistry} from '../packages/runtime/src/projects.mjs';

test('only explicitly linked checkouts share the task graph; replacement cannot inherit it', async t => {
  const root = mkdtempSync(join(tmpdir(),'organis-link-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const state = join(root,'state'), main = join(root,'main'), other = join(root,'other');
  const git = (...args) => execFileSync('git',args,{cwd:root,env:{...process.env,
    GIT_CONFIG_GLOBAL:join(root,'empty'),GIT_CONFIG_NOSYSTEM:'1'}});
  git('init','-q','-b','main',main);
  git('-C',main,'-c','user.name=Test','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','example');
  git('-C',main,'worktree','add','-q','-b','side',other);
  const cli = (...args) => JSON.parse(execFileSync(process.execPath,
    ['apps/cli/src/main.mjs','project',...args,'--state-dir',state,'--json'],{encoding:'utf8'}));
  const a = cli('add',main).project.id, b = cli('add',other).project.id;
  const realm = randomUUID();
  const binding = cli('new-project',a,realm);
  const parent = cli('new-task',a,'Parent');
  assert.equal(cli('history',b).history,null);
  const link = cli('link-checkout',b,realm,binding.logicalProjectId);
  assert.notEqual(link.checkoutId,binding.checkoutId);
  const child = cli('new-task',b,'Child');
  const edge = cli('link-task',b,parent.taskId,child.taskId,'parent');
  mkdirSync(join(other,'.ai-context'));
  writeFileSync(join(other,'pending.txt'),'synthetic');
  writeFileSync(join(other,'.ai-context','journal.md'),'Synthetic journal');
  const registry = new ProjectRegistry(state);
  try {
    const first = cli('history',a);
    const second = await registry.taskPreview(b);
    assert.deepEqual(second.history.tasks,[parent,child]);
    assert.deepEqual(first.history.edges,[edge]);
    assert.equal(second.checkout.branch,'side');
    assert.equal(second.checkout.dirty,true);
    assert.equal(first.checkout.dirty,false);
    assert.equal(second.handoff.journal.tail,'Synthetic journal');
    assert.equal(first.handoff.state,'missing');
    const event = {eventId:randomUUID(),status:'interrupted',goal:'Verify',decision:'Wait',rationale:'Pending CI',
      files:['pending.txt'],verification:{command:'npm test',result:'pass'},unresolved:['CI'],next:['Read CI'],
      commit:first.checkout.commit,changes:'clean'};
    function record() {
      return JSON.parse(execFileSync(process.execPath,['apps/cli/src/main.mjs','project','record-memory',
        a,parent.taskId,'--state-dir',state,'--json'],{input:JSON.stringify(event),encoding:'utf8'}));
    }
    assert.equal(record().duplicate,false);
    assert.equal(record().duplicate,true);
    assert.equal(cli('memory',b,parent.taskId).count,1);
    assert.deepEqual(cli('evidence',b,parent.taskId,event.eventId),{taskId:parent.taskId,...event});
    assert.equal((await registry.taskPreview(b)).history.memory[0].comparison,'transfer-required');
    assert.equal(cli('history',a).history.memory[0].comparison,'same-commit');
    const receiverState=join(root,'second-state');
    const receiver=(args,input)=>spawnSync(process.execPath,
      ['apps/cli/src/main.mjs','project',...args,'--state-dir',receiverState,'--json'],{encoding:'utf8',input});
    const dest=JSON.parse(receiver(['add',other]).stdout).project.id;
    const remote=JSON.parse(receiver(['link-checkout',dest,realm,binding.logicalProjectId]).stdout);
    const review=['review-transfer',a,parent.taskId,remote.hostId,remote.checkoutId,'codex','1'];
    const refused=spawnSync(process.execPath,['apps/cli/src/main.mjs','project',...review,
      '--state-dir',state,'--json'],{encoding:'utf8'});
    assert.equal(refused.status,2);
    assert.equal(refused.stdout,'');
    assert.match(refused.stderr,/--include-unresolved/);
    assert.ok(!refused.stderr.includes('CI'));
    const ticket=cli(...review,'--include-unresolved');
    assert.deepEqual(ticket.unresolved,event.unresolved);
    assert.equal(ticket.source,binding.hostId);
    assert.equal(ticket.goal,event.goal);
    assert.deepEqual(ticket.next,event.next);
    assert.ok(!JSON.stringify(ticket).includes(event.verification.command));
    const compare=input=>receiver(['compare-transfer',dest],input);
    const received=compare(JSON.stringify(ticket)+'\r\n');
    assert.equal(received.status,0,received.stderr);
    const report=JSON.parse(received.stdout);
    assert.equal(report.writeAllowed,false);
    assert.equal(report.comparison,'transfer-required');
    assert.ok(report.blockers.includes('link-task'));
    assert.deepEqual(report.resolutions.map(r=>r.code),report.blockers);
    assert.equal(report.codeIssue,'local-edits');
    assert.match(report.resolutions.find(r=>r.code==='reconcile-code-and-patch').action,/preserve local edits/);
    assert.ok(report.blockers.includes('reconcile-code-and-patch'));
    assert.ok(!received.stdout.includes(event.next[0]));
    const expired=JSON.parse(compare(JSON.stringify({...ticket,expires:1})).stdout);
    assert.ok(expired.blockers.includes('request-new-review'));
    const wrong=JSON.parse(compare(JSON.stringify({...ticket,target:randomUUID()})).stdout);
    assert.deepEqual(wrong.blockers,['verify-destination-binding']);
    for(const input of ['{PRIVATE',JSON.stringify({...ticket,session:'PRIVATE'}),
        '{"goal":"PRIVATE",'+JSON.stringify(ticket).slice(1)]) {
      const denied=compare(input);
      assert.equal(denied.status,2);
      assert.equal(denied.stdout,'');
      assert.ok(!denied.stderr.includes('PRIVATE'));
    }
    assert.deepEqual(JSON.parse(receiver(['history',dest]).stdout).history.tasks,[]);
    const source=await registry.taskPreview(a);
    const selected={includeUnresolved:true,generation:1,taskId:parent.taskId,target:randomUUID(),checkout:randomUUID(),
      command:randomUUID(),provider:'codex',expires:100};
    assert.throws(()=>reviewTransfer(source.history,{...selected,includeUnresolved:false}),/unresolved/);
    const incomplete=structuredClone(source.history);
    const latest=incomplete.memory.find(row=>row.taskId===parent.taskId).latest;
    delete latest.unresolved;
    assert.throws(()=>reviewTransfer(incomplete,selected),/complete handoff/);
    const reviewed=reviewTransfer(source.history,selected);
    const gate={approved:bytes=>bytes===reviewed,now:()=>20,inspect:()=>({
      sourceStopped:true,currentEvent:true,sourceUnsent:0,allowed:true,
      source:{...source.checkout,complete:true,conflicts:0}
    })};
    const deliveries=[];
    const send=(host,bytes)=>deliveries.push([host,bytes]);
    latest.unresolved=['changed'];
    assert.throws(()=>releaseTransfer(incomplete,selected,gate,send),/exact/);
    assert.throws(()=>releaseTransfer(second.history,selected,gate,send));
    assert.throws(()=>releaseTransfer(source.history,{...selected,target:randomUUID()},gate,send),/exact/);
    assert.throws(()=>releaseTransfer(source.history,selected,{...gate,now:()=>100},send),/expired/);
    assert.throws(()=>releaseTransfer(source.history,selected,{...gate,
      inspect:()=>({...gate.inspect(),sourceUnsent:1})},send),/Reconcile/);
    releaseTransfer(source.history,selected,gate,send);
    assert.deepEqual(deliveries,[[selected.target,reviewed]]);
    assert.deepEqual(JSON.parse(reviewed).next,event.next);
    assert.ok(!reviewed.includes(event.verification.command));
    const transfer=cli('resume-preview',b,parent.taskId,randomUUID(),'claude');
    assert.equal(transfer.route,'new-session');
    assert.equal(transfer.writeAllowed,false);
    assert.ok(transfer.blockers.includes('reconcile-code-and-patch'));
    assert.ok(transfer.blockers.includes('compare-target-checkout'));
    assert.match(transfer.resolutions.find(r=>r.code==='compare-target-checkout').action,/compare-transfer/);
    assert.equal((await registry.taskPreview(b)).handoff.journal.tail,'Synthetic journal');
    const fleet = cli('register-device',a,'device-1','execution-only','Builder');
    assert.equal(fleet.devices[0].status,'registered');
    assert.equal(cli('pair-device',a,'device-1').devices[0].paired,true);
    assert.deepEqual(cli('devices',b).devices[0].permissions,[]);
    assert.equal(cli('retire-device',a,'device-1').devices[0].status,'retired');
    assert.equal(cli('reregister-device',a,'device-1').devices[0].generation,2);
    assert.throws(()=>cli('pair-device',a,'device-1'));
    for (const bad of ['1','02','2e0','0','9007199254740992']) {
      assert.throws(()=>cli('pair-device',a,'device-1','--generation',bad));
    }
    assert.equal(cli('devices',b).devices[0].status,'registered');
    assert.equal(cli('pair-device',a,'device-1','--generation','2').devices[0].paired,true);
    assert.throws(()=>cli('rename-device',a,'device-1','old'));
    assert.equal(cli('rename-device',a,'device-1','new','--generation','2').devices[0].label,'new');
    assert.throws(()=>cli('retire-device',a,'device-1'));
    assert.equal(cli('retire-device',a,'device-1','--generation','2').devices[0].status,'retired');
    assert.equal(cli('reregister-device',a,'device-1','--generation','2').devices[0].generation,3);
    await assert.rejects(registry.bindCheckout(b,randomUUID(),binding.logicalProjectId));
    await assert.rejects(registry.projectTasks(a,'link',[child.taskId,parent.taskId,'derived']));
    assert.throws(()=>registry.unlinkCheckout(b,binding.checkoutId));
    registry.unlinkCheckout(b,link.checkoutId);
    const isolated = await registry.bindCheckout(b,randomUUID(),binding.logicalProjectId);
    assert.notEqual(isolated.checkoutId,link.checkoutId);
    assert.deepEqual((await registry.projectTasks(b)).tasks,[]);
    assert.deepEqual(cli('devices',b).devices,[]);
    assert.deepEqual((await registry.taskPreview(b)).history.memory,[]);
    renameSync(main,join(root,'saved'));
    mkdirSync(main);
    await assert.rejects(registry.projectTasks(a));
    assert.equal((await registry.addProject(main)).id,a);
    await assert.rejects(registry.projectTasks(a),/Link this registration/);
    assert.equal(existsSync(join(state,'runtime.sqlite')),false);
  } finally { registry.close(); }
});

test('CLI blocks a clean-looking source or destination with hidden Git state', async t => {
  const root=mkdtempSync(join(tmpdir(),'organis-hidden-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=join(root,'repo'), state=join(root,'state');
  mkdirSync(dir);
  const env={...process.env,GIT_CONFIG_GLOBAL:join(root,'empty'),GIT_CONFIG_NOSYSTEM:'1'};
  const git=(...args)=>execFileSync('git',args,{cwd:dir,env,encoding:'utf8'}).trim();
  git('init','-q','-b','main');
  const file=join(dir,'tracked.txt');
  writeFileSync(file,'before');
  git('add','tracked.txt');
  git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','fixture');
  const invoke=(args,input)=>spawnSync(process.execPath,['apps/cli/src/main.mjs','project',
    ...args,'--state-dir',state,'--json'],{input,encoding:'utf8',env});
  function run(args,input) {
    const result=invoke(args,input);
    assert.equal(result.status,0,result.stderr);
    return JSON.parse(result.stdout);
  }
  const id=run(['add',dir]).project.id;
  const binding=run(['new-project',id,randomUUID()]);
  const {taskId}=run(['new-task',id,'Synthetic']);
  run(['record-memory',id,taskId],JSON.stringify({eventId:randomUUID(),status:'interrupted',
    goal:'Synthetic',decision:'Wait',rationale:'Test',files:['tracked.txt'],
    verification:{command:'test',result:'pass'},unresolved:[],next:['Continue'],
    commit:git('rev-parse','HEAD'),changes:'clean'}));
  const review=['review-transfer',id,taskId,randomUUID(),randomUUID(),'claude','1'];
  const ticket=run(review);
  const incoming=JSON.stringify({...ticket,source:ticket.target,sourceCheckout:ticket.checkout,
    target:binding.hostId,checkout:binding.checkoutId});
  const compare=()=>run(['compare-transfer',id],incoming);
  assert.equal(compare().comparison,'same-commit');
  for (const flag of ['skip-worktree','assume-unchanged']) {
    git('update-index','--'+flag,'tracked.txt');
    rmSync(file);
    assert.equal(git('status','--porcelain'),'');
    assert.equal(invoke(review).status,2);
    const report=compare();
    assert.equal(report.comparison,'unknown');
    assert.ok(report.blockers.includes('reconcile-code-and-patch'));
    assert.ok(!JSON.stringify(report).includes('tracked.txt'));
    assert.equal(existsSync(file),false);
    git('update-index','--no-'+flag,'tracked.txt');
    git('restore','tracked.txt');
    assert.equal(compare().comparison,'same-commit');
  }
  git('config','status.showUntrackedFiles','no');
  writeFileSync(join(dir,'untracked.txt'),'synthetic');
  assert.equal(git('status','--porcelain'),'');
  assert.equal(compare().comparison,'transfer-required');
  assert.equal(invoke(review).status,2);
});

test('a matching sibling worktree can read history but cannot reuse or relabel local verification',async t=>{
  const root=mkdtempSync(join(tmpdir(),'organis-siblings-'));
  const state=join(root,'state'), primary=join(root,'primary'), sibling=join(root,'sibling');
  const git=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.invalid',
    '-c','commit.gpgSign=false','-c','core.hooksPath=.no-hooks',...args],{cwd:root,encoding:'utf8',
    env:{...process.env,GIT_CONFIG_GLOBAL:join(root,'empty'),GIT_CONFIG_NOSYSTEM:'1'}}).trim();
  let registry=new ProjectRegistry(state);
  t.after(()=>{registry.close();rmSync(root,{recursive:true,force:true,maxRetries:5});});
  git('init','-q','-b','main',primary);
  git('-C',primary,'commit','--allow-empty','-qm','fixture');
  git('-C',primary,'worktree','add','-q','-b','side',sibling);
  const a=await registry.bindCheckout((await registry.addProject(primary)).id,randomUUID());
  const b=await registry.bindCheckout((await registry.addProject(sibling)).id,a.realmId,a.logicalProjectId);
  const {taskId}=await registry.projectTasks(a.registrationId,'create',['fixture']);
  const note={eventId:randomUUID(),status:'reassigned',assignee:'codex',goal:'Check',
    decision:'Continue',rationale:'Reviewed',files:[],next:['Run tests'],unresolved:[],
    verification:{command:'fixture',result:'pass'},commit:git('-C',primary,'rev-parse','HEAD'),changes:'clean'};
  const record=(link,row)=>registry.projectTasks(link.registrationId,'record',[taskId,row]);
  const evidence=(link,row)=>registry.resumeEvidence(link.registrationId,{...link,taskId,
    eventId:row.eventId,assignee:row.assignee});
  await record(a,note);
  assert.equal((await evidence(a,note)).eventId,note.eventId);
  assert.equal((await registry.projectTasks(b.registrationId,'evidence',[taskId,note.eventId])).goal,note.goal);
  const decision=(link,checkoutId)=>registry.projectTasks(link.registrationId,'decisionEvidence',
    [checkoutId,taskId,note.eventId]);
  const saved=await decision(a,a.checkoutId);
  assert.equal(saved.recordedHere,true);
  assert.equal(saved.comparison,'same-commit');
  assert.equal(saved.isLatest,true);
  assert.equal(saved.verification,note.verification.result);
  assert.equal(saved.decision,note.decision);
  assert.equal((await decision(b,b.checkoutId)).recordedHere,false);
  await assert.rejects(decision(b,a.checkoutId),/link changed/);
  await assert.rejects(evidence(b,note));
  await assert.rejects(record(b,note));
  assert.equal((await record(a,note)).duplicate,true);
  const selection={taskId,command:randomUUID(),target:randomUUID(),checkout:randomUUID(),
    provider:'codex',generation:1,expires:Date.now()+60000};
  const from=async link=>(await registry.taskPreview(link.registrationId)).history;
  assert.equal(JSON.parse(reviewTransfer(await from(a),selection)).sourceCheckout,a.checkoutId);
  const other=await from(b); assert.throws(()=>reviewTransfer(other,selection));
  const report=JSON.parse(execFileSync(process.execPath,['apps/cli/src/main.mjs','project','resume-preview',
    b.registrationId,taskId,b.hostId,'codex','--state-dir',state,'--json'],{encoding:'utf8'}));
  assert.equal(report.comparison,'same-commit');
  assert.ok(report.blockers.includes('verify-in-checkout'));
  assert.equal(report.writeAllowed,false);
  const moved={...note,eventId:randomUUID(),assignee:'claude'};
  await record(b,moved);
  registry.close();
  registry=new ProjectRegistry(state);
  await assert.rejects(evidence(a,moved));
  await assert.rejects(evidence(a,note));
  assert.equal((await evidence(b,moved)).eventId,moved.eventId);
  const local=await from(b);
  assert.throws(()=>reviewTransfer(local,selection));
  assert.equal(JSON.parse(reviewTransfer(local,{...selection,provider:'claude'})).sourceCheckout,b.checkoutId);
  const previous=await decision(b,b.checkoutId);
  assert.equal(previous.isLatest,false);
  assert.equal(previous.comparison,'same-commit');
  assert.equal(previous.recordedHere,false);
  const requestId=randomUUID();
  const fork=(review,title='Separate work',checkout=b.checkoutId)=>registry.projectTasks(
    b.registrationId,'forkDecision',[checkout,taskId,note.eventId,review.latestEventId,requestId,title]);
  await assert.rejects(fork(saved),/updated task/);
  await assert.rejects(fork(previous,'New',a.checkoutId),/link changed/);
  await assert.rejects(fork(previous,' '.repeat(3)),/title/);
  const [first,retry]=await Promise.all([fork(previous),fork(previous)]);
  assert.equal(first.taskId,retry.taskId);
  assert.deepEqual([first.duplicate,retry.duplicate].sort(),[false,true]);
  assert.equal(first.writeAllowed,false);
  await assert.rejects(fork(previous,'Other title'),/Conflicting/);
  const copy=await registry.projectTasks(b.registrationId,'summary',[first.taskId]);
  assert.equal(copy.count,1);
  assert.equal(copy.latest.assignee,undefined);
  assert.equal(copy.latest.verification.result,'not-run');
  assert.deepEqual(copy.origin.parents,[{taskId,eventId:note.eventId}]);
  assert.equal((await evidence(b,moved)).eventId,moved.eventId);
  const sources=[{taskId,eventId:note.eventId,latestEventId:moved.eventId},
    {taskId:first.taskId,eventId:first.eventId,latestEventId:first.eventId}];
  const request={requestId:randomUUID(),title:'Together',reviews:sources,
    decision:'Keep both',rationale:'Both required',next:'Verify'};
  const merge=(changes={},checkout=b.checkoutId)=>registry.projectTasks(b.registrationId,
    'mergeDecisions',[checkout,{...request,...changes}]);
  await assert.rejects(merge({},a.checkoutId),/link changed/);
  for (const i of [0,1]) {
    const reviews=sources.map((r,n)=>i===n?{...r,latestEventId:randomUUID()}:r);
    await assert.rejects(merge({reviews}),/updated task/);
  }
  for (const overrides of [{reviews:[]},{reviews:[sources[0],sources[0]]},{next:''},{rationale:''}])
    await assert.rejects(merge(overrides));
  const [combined,replayed]=await Promise.all([merge(),merge()]);
  assert.equal(combined.taskId,replayed.taskId);
  assert.equal(combined.writeAllowed,false);
  const joined=await registry.projectTasks(b.registrationId,'summary',[combined.taskId]);
  assert.deepEqual(joined.origin.parents,sources.map(({taskId,eventId})=>({taskId,eventId})));
  assert.equal(joined.latest.verification.result,'not-run');
  const update={...note,eventId:randomUUID(),changes:'sha256:'+'b'.repeat(64)};
  await registry.projectTasks(b.registrationId,'record',[first.taskId,update]);
  await assert.rejects(merge({requestId:randomUUID()}),/updated task/);
  await assert.rejects(merge({requestId:randomUUID(),reviews:[sources[0],{
    taskId:first.taskId,eventId:update.eventId,latestEventId:update.eventId}]}),/Reconcile/);
  writeFileSync(join(sibling,'local-change.txt'),'local uncommitted change');
  assert.equal((await decision(b,b.checkoutId)).comparison,'transfer-required');
  assert.equal((await decision(a,a.checkoutId)).comparison,'same-commit');
  git('-C',sibling,'add','local-change.txt');
  git('-C',sibling,'commit','-qm','different commit');
  assert.equal((await decision(b,b.checkoutId)).comparison,'different-commit');
  git('-C',sibling,'update-index','--assume-unchanged','local-change.txt');
  assert.equal((await decision(b,b.checkoutId)).comparison,'unknown');
  registry.unlinkCheckout(b.registrationId,b.checkoutId);
  const relinked=await registry.bindCheckout(b.registrationId,a.realmId,a.logicalProjectId);
  await assert.rejects(evidence(relinked,moved));
  assert.equal((await registry.projectTasks(relinked.registrationId,'summary',[taskId])).count,2);
});
