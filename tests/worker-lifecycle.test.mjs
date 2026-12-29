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
    reads:[],writes:[],stage:taskId==='review'?'review':'execute'}]));
  const ready=()=>planWork(snapshot,specs,{slots:2}).ready;
  const now=()=>100;
  const device={id:request.target,at:now(),paused:false,total:{ram:512,cpu:500,gpu:0,slots:1},
    used:{ram:50,cpu:0,gpu:0,slots:0},safety:{ram:50,cpu:0,gpu:0,slots:0}};
  const quota={account:'local',model:'offline',at:now(),limit:10,used:0,limitMicros:0,usedMicros:0,resetAt:10000};
  let allow=true;
  const budget=workerBudget(db,{now,authorize:()=>({allowed:allow})});
  claimControl(db,request.target).enroll(request.controller);
  let exited=false;
  const claims=localClaims(db,{now,generation:1,verifyExit:()=>exited,target:request.target,controller:request.controller,
    permitted:req=>allow && req.task===resource.task && req.target===device.id});
  for(let n=0;n<20;n++) budget.record(resource,{parentMiB:64,childrenMiB:0});
  assert.deepEqual(ready(),['compile']);
  claims.submit(request);
  claims.approve(request);
  const first=budget.reserve(resource,device,quota);
  allow=false;
  assert.throws(()=>claims.claim(request));
  assert.ok(budget.release(first.lease));
  allow=true;
  const {lease}=budget.reserve(resource,device,quota);
  const claim=claims.claim(request);
  assert.equal(claim.acquired,true);
  assert.equal(budget.start(lease,resource,device,quota),true);
  const worker=claims.launch(request,claim.attempt,()=>
    new Worker(new URL('./fixtures/budget-worker.mjs',import.meta.url),{execArgv:[]}));
  assert.throws(()=>claims.launch(request,claim.attempt,()=>assert.fail('second worker')),/conflicting/);
  t.after(()=>worker.terminate());
  const exit=once(worker,'exit');
  const message=once(worker,'message');
  specs.get('compile').state='running';
  assert.deepEqual(ready(),[]);
  assert.equal(claims.claim(request).acquired,false);
  const review={...resource,task:'review'};
  assert.equal(budget.reserve(review,device,quota).reason,'slots');
  assert.throws(()=>budget.release(lease,{stopped:false}));
  const [{peak}]=await message;
  assert.throws(()=>claims.stopped(request,claim.attempt));
  assert.deepEqual(await exit,[0]);
  exited=true;
  assert.equal(claims.stopped(request,claim.attempt).state,'finished');
  assert.ok(budget.release(lease,{stopped:true,parentMiB:peak,childrenMiB:0,
    units:1,micros:0,resetAt:quota.resetAt}));
  specs.get('compile').state='done';
  assert.deepEqual(ready(),['review']);
  const next=budget.reserve(review,device,quota);
  assert.equal(next.reason,'reserved');
  assert.ok(budget.release(next.lease));
});
