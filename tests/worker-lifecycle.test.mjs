import assert from 'node:assert/strict';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Worker} from 'node:worker_threads';
import {localClaims,claimControl} from '../packages/runtime/src/local-claim.mjs';
import {workerBudget} from '../packages/runtime/src/worker-budget.mjs';
import {planWork} from '../packages/runtime/src/work-plan.mjs';

test('only a ready, reserved and approved fixture starts, and capacity returns after exit',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const request={command:'fixture-v1',task:'compile',target:'offline',requester:'user',
    controller:'local',artifact:'sample',args:[],expires:10000};
  const resource={task:request.task,kind:'sample',model:'offline',account:'local',cpu:100,
    inputBytes:0,contextTokens:0,gpu:0,micros:0,units:1};
  const snapshot={tasks:[{taskId:'compile'},{taskId:'review'}],
    edges:[{from:'compile',to:'review',kind:'predecessor'}]};
  const specs=new Map(snapshot.tasks.map(({taskId})=>[taskId,{state:'pending',attempts:0,
    reads:['src'],writes:taskId==='review'?[]:['src'],stage:taskId==='review'?'review':'execute',
    account:'local',model:'offline',tool:'codex',artifact:taskId==='review'?'reviewed':request.artifact}]));
  const ready=()=>planWork(snapshot,specs,{slots:2}).ready;
  const now=()=>100;
  const device={id:request.target,at:now(),paused:false,total:{ram:512,cpu:500,gpu:0,slots:1},
    used:{ram:50,cpu:0,gpu:0,slots:0},safety:{ram:50,cpu:0,gpu:0,slots:0}};
  const quota={account:'local',model:'offline',at:now(),limit:10,used:0,limitMicros:0,usedMicros:0,resetAt:10000};
  let allow=true;
  const budget=workerBudget(db,{now,readPlan:()=>({current:true,snapshot,specs,options:{slots:2}}),
    authorize:({grant})=>({allowed:allow,scope:grant.digest})});
  claimControl(db,request.target).enroll(request.controller);
  let exited=false;
  const claims=localClaims(db,{now,generation:1,verifyExit:()=>exited,target:request.target,controller:request.controller,
    permitted:req=>allow && req.task===resource.task && req.target===device.id});
  for(let n=0;n<20;n++) budget.record(resource,{parentMiB:64,childrenMiB:0});
  assert.deepEqual(ready(),['compile']);
  claims.submit(request);
  claims.approve(request);
  const first=budget.assign(resource,[device],quota);
  allow=false;
  assert.throws(()=>claims.claim(request));
  assert.ok(budget.release(first.lease));
  allow=true;
  const {lease}=budget.assign(resource,[device],quota);
  const claim=claims.claim(request);
  assert.equal(claim.acquired,true);
  assert.equal(budget.start(lease,resource,device,quota),false);
  assert.equal(budget.start(lease,resource,device,quota,claim.attempt),true);
  const worker=budget.launchAssigned(lease,claims,request,claim.attempt,(_request,_attempt,grant)=>{
    assert.deepEqual(grant.writes,['src']);
    assert.equal(grant.stage,'execute');
    return new Worker(new URL('./fixtures/budget-worker.mjs',import.meta.url),{execArgv:[]});
  });
  assert.throws(()=>claims.launch(request,claim.attempt,()=>assert.fail('second worker')),/conflicting/);
  t.after(()=>worker.terminate());
  const exit=once(worker,'exit');
  const message=once(worker,'message');
  specs.get('compile').state='running';
  assert.deepEqual(ready(),[]);
  assert.equal(claims.claim(request).acquired,false);
  const review={...resource,task:'review'};
  assert.equal(budget.assign(review,[device],quota).reason,'plan-waiting');
  assert.throws(()=>budget.release(lease,{stopped:false}));
  const [{peak}]=await message;
  assert.throws(()=>claims.stopped(request,claim.attempt));
  assert.deepEqual(await exit,[0]);
  exited=true;
  assert.equal(claims.stopped(request,claim.attempt).state,'finished');
  assert.ok(budget.release(lease,{attempt:claim.attempt,stopped:true,parentMiB:peak,childrenMiB:0,
    units:1,micros:0,resetAt:quota.resetAt}));
  specs.get('compile').state='done';
  assert.deepEqual(ready(),['review']);
  const next=budget.assign(review,[device],quota);
  assert.equal(next.reason,'reserved');
  assert.ok(budget.release(next.lease));
});

test('a live parent and child feed one measured peak into the assigned profile after exit',
  {timeout:15000},async t=>{
    const {fork}=await import('node:child_process');
    const db=new DatabaseSync(':memory:');
    t.after(()=>db.close());
    const job={task:'measure',account:'local',model:'offline',kind:'test',cpu:10,
      inputBytes:0,contextTokens:0,gpu:0,units:1,micros:0};
    const empty={ram:0,cpu:0,gpu:0,slots:0};
    const device={id:'lab',at:10,paused:false,total:{ram:1024,cpu:100,gpu:0,slots:1},
      used:empty,safety:empty};
    const quota={account:'local',model:'offline',at:10,limit:10,used:0,limitMicros:0,usedMicros:0,resetAt:60000};
    const request={command:'measure',task:job.task,target:device.id,requester:'operator',
      controller:'local',artifact:'fixture',args:[],expires:60000};
    const now=()=>10;
    const budget=workerBudget(db,{now,authorize:()=>({allowed:true})});
    for(let i=0;i<20;i++) budget.record(job,{parentMiB:1,childrenMiB:0});
    let exited=false;
    claimControl(db,device.id).enroll('local');
    const claims=localClaims(db,{target:device.id,controller:'local',generation:1,
      now,permitted:()=>true,verifyExit:()=>exited});
    const {lease}=budget.assign(job,[device],quota);
    claims.submit(request);
    claims.approve(request);
    const {attempt}=claims.claim(request);
    assert.ok(budget.start(lease,job,device,quota,attempt));
    const worker=budget.launchAssigned(lease,claims,request,attempt,()=>
      fork(new URL('./fixtures/worker-memory-tree.mjs',import.meta.url),[],{
        execArgv:[],stdio:['ignore','ignore','ignore','ipc']}));
    t.after(()=>{if(worker.connected) worker.disconnect();});
    const exit=once(worker,'exit');
    const [reading]=await once(worker,'message');
    assert.ok(reading.parentMiB>0 && reading.childrenMiB>0);
    const expected=reading.parentMiB+reading.childrenMiB;
    const sample={...reading,attempt,device:device.id,at:10};
    assert.equal(budget.observeTree(lease,sample).reservedMiB,expected);
    const receipt={attempt,stopped:true,units:1,micros:0,resetAt:quota.resetAt,parentMiB:1,childrenMiB:0};
    assert.throws(()=>budget.release(lease,receipt));
    worker.send('stop');
    assert.deepEqual(await exit,[0,null]);
    exited=true;
    assert.equal(claims.stopped(request,attempt).state,'finished');
    assert.ok(budget.release(lease,receipt));
    assert.equal(budget.release(lease,receipt),false);
    assert.deepEqual(budget.predict(job),{samples:21,p95:1,ram:expected,confident:true});
  });
