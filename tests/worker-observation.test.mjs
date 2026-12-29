import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {workerBudget} from '../packages/runtime/src/worker-budget.mjs';
import {observeLocalWorker,observeRunnerLoad} from '../packages/runtime/src/worker-observation.mjs';

const MiB = 1024 * 1024;
const now = () => 40_000;
const policy = {id:'local', paused:false, total:{ram:600,cpu:600,gpu:200,slots:3},
  safety:{ram:50,cpu:100,gpu:50,slots:0}};
const load = {id:'local',at:39_500,cpu:100,gpu:25,slots:1};
const ci = {id:'local',at:39_000,ram:100,cpu:100,gpu:25,slots:1};
const options = {now, readMemory:()=>({totalBytes:500*MiB+100,freeBytes:300*MiB+99})};
const job = {task:'test',account:'fixture',model:'fixture',kind:'review',contextTokens:32,
  inputBytes:128,cpu:300,gpu:100,units:1,micros:0};
const quota = {at:now(),account:job.account,model:job.model,limit:100,used:0,
  limitMicros:0,usedMicros:0,resetAt:90_000};

function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const budget = workerBudget(db,{now,authorize:()=>({allowed:true})});
  for (let i=0;i<20;i++) budget.record(job,{parentMiB:100,childrenMiB:50});
  return budget;
}

test('local capacity rounds down and retains only immutable admission fields',()=>{
  const observed = observeLocalWorker(policy, {...load, details:'ignored'}, ci, options);
  assert.deepEqual(observed, {id:policy.id, paused:false, at:ci.at,
    total:{ram:500,cpu:600,gpu:200,slots:3}, used:{ram:300,cpu:200,gpu:50,slots:2},
    safety:policy.safety});
  assert.throws(()=>{observed.used.slots=0;},TypeError);
  const cap = observeLocalWorker({...policy,total:{...policy.total,ram:250}},load,ci,options);
  assert.equal(cap.total.ram,250);
  assert.equal(cap.used.ram,100);
});

test('CI pressure, OS memory, and existing leases all affect audited decisions',t=>{
  const budget = setup(t);
  const reserve = (extra={}, sample=options) =>
    budget.reserve(job,observeLocalWorker(policy, load, {...ci,...extra}, sample), quota);
  for (const key of ['cpu','gpu','slots','ram']) {
    assert.equal(reserve({[key]:ci[key]+1}).reason,key);
  }
  assert.equal(reserve({}, {now,readMemory:()=>({totalBytes:500*MiB,freeBytes:300*MiB-1})}).reason,'ram');
  assert.equal(reserve({at:1}).reason,'stale');
  assert.equal(budget.reserve(job,observeLocalWorker(policy,{...load,at:1},ci,options),quota).reason,'stale');
  const first = reserve();
  assert.equal(first.reason,'reserved');
  assert.equal(first.expires,ci.at+30_000);
  assert.deepEqual(budget.audit(job.task).map(row=>row.reason),
    ['cpu','gpu','slots','ram','ram','stale','stale','reserved']);
  const next = {...job,task:'next'};
  assert.equal(budget.reserve(next,observeLocalWorker(policy,load,ci,options),quota).reason,'ram');
  assert.equal(budget.release(first.lease),true);
  assert.equal(budget.reserve(next,observeLocalWorker(policy,load,ci,options),quota).reason,'reserved');
});

test('missing, future, foreign or malformed observations never imply idle capacity',()=>{
  for (const value of [null,{...ci,id:'other'},{...ci,at:now()+1},{...ci,slots:undefined},
    {...ci,cpu:-1},{...ci,ram:NaN},{...ci,gpu:Number.MAX_SAFE_INTEGER}]) {
    assert.throws(()=>observeLocalWorker(policy,load,value,options),/Invalid worker/);
  }
  for (const value of [null,{...load,id:'other'},{...load,at:now()+1},{...load,cpu:0.1}]) {
    assert.throws(()=>observeLocalWorker(policy,value,ci,options),/Invalid worker/);
  }
  for (const freeBytes of [-1,NaN,500*MiB+1]) {
    assert.throws(()=>observeLocalWorker(policy,load,ci,{now,
      readMemory:()=>({totalBytes:500*MiB,freeBytes})}),/Invalid worker/);
  }
});

test('complete runner inventory charges mapped busy runners and preserves observation time',t=>{
  const budget=setup(t);
  const runner={runnerId:7,ram:100,cpu:100,gpu:25,slots:1};
  const config={id:'local',scope:'fixture',runners:[runner,{...runner,runnerId:8}]};
  const row={id:7,status:'online',busy:true,name:'private'};
  const inventory={scope:'fixture',at:ci.at,total_count:3,
    runners:[row,{...row,id:8,busy:false},{...row,id:9}]};
  const read=()=>observeRunnerLoad(config,inventory);
  assert.deepEqual(read(),ci);
  inventory.runners[1].busy=true;
  const reserve=()=>budget.reserve(job,observeLocalWorker(policy,load,read(),options),quota);
  assert.equal(reserve().reason,'ram');
  for (const entry of inventory.runners) entry.busy=false;
  inventory.at=1;
  assert.equal(reserve().reason,'stale');
  inventory.at=ci.at;
  assert.equal(reserve().reason,'reserved');
});

test('ambiguous, partial and offline CI observations never imply idle capacity',()=>{
  const runner={runnerId:7,ram:100,cpu:100,gpu:0,slots:1};
  const config={id:'local',scope:'fixture',runners:[runner]};
  const row={id:7,status:'online',busy:false};
  const inventory={scope:'fixture',at:ci.at,total_count:1,runners:[row]};
  for (const extra of [{scope:'other'},{total_count:2},{runners:[{...row,id:8}]},
    {runners:[{...row,busy:null}]},{runners:[{...row,status:'offline'}]},
    {runners:[row,row],total_count:2}]) {
    assert.throws(()=>observeRunnerLoad(config,{...inventory,...extra}));
  }
  for (const runners of [[],[runner,runner],[{...runner,slots:0}]]) {
    assert.throws(()=>observeRunnerLoad({...config,runners},inventory));
  }
});
