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
    ciUsed:{ram:100,cpu:100,gpu:25,slots:1},
    sampleTimes:{memory:now(),load:load.at,ci:ci.at},
    total:{ram:500,cpu:600,gpu:200,slots:3}, used:{ram:300,cpu:200,gpu:50,slots:2},
    safety:policy.safety});
  assert.throws(()=>{observed.used.slots=0;},TypeError);
  const cap = observeLocalWorker({...policy,total:{...policy.total,ram:250}},load,ci,options);
  assert.equal(cap.total.ram,250);
  assert.equal(cap.used.ram,100);
});

test('CI pressure, OS memory, and existing leases all affect audited decisions',t=>{
  const budget = setup(t);
  let at=ci.at-6;
  let sampled=now()-7;
  const reserve = (extra={}, sample={...options,now:()=>++sampled}) =>
    budget.reserve(job,observeLocalWorker(policy, load, {...ci,at:Math.min(++at,ci.at),...extra}, sample), quota);
  for (const key of ['cpu','gpu','slots','ram']) {
    assert.equal(reserve({[key]:ci[key]+1}).reason,key);
  }
  assert.equal(reserve({}, {now:()=>++sampled,readMemory:()=>({totalBytes:500*MiB,freeBytes:300*MiB-1})}).reason,'ram');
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
  inventory.at=ci.at+1;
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

test('unchanged oldest sample cannot hide newer CI, local load or memory pressure',t=>{
  for (const source of ['ci','load','memory']) {
    const budget=setup(t);
    const read=(busy=false)=>{
      const old=39_000, at=busy?39_800:39_500;
      return observeLocalWorker(policy,
        {...load, at:source==='load'?at:old, cpu:busy && source==='load'?500:100},
        {...ci, at:source==='ci'?at:old, slots:busy && source==='ci'?3:1},
        {...options,now:()=>source==='memory'?at:now(),readMemory:()=>({totalBytes:500*MiB,
          freeBytes:(busy && source==='memory'?100:300)*MiB})});
    };
    const idle=read(), busy=read(true);
    assert.equal(idle.at,busy.at);
    assert.equal(budget.reserve(job,busy,quota).lease,null);
    assert.equal(budget.reserve(job,idle,quota).reason,'stale');
  }
});

test('mixed samples cannot discard newer components or revert to aggregate time',t=>{
  const budget=setup(t);
  const idle=observeLocalWorker(policy,load,ci,options);
  const read=times=>budget.reserve(job,{...idle,sampleTimes:times},quota);
  const first={...idle.sampleTimes,ci:39_600,memory:39_900};
  assert.equal(budget.reserve(job,{...idle,sampleTimes:first,paused:true},quota).reason,'paused');
  assert.equal(read(undefined).reason,'stale');
  assert.equal(read({...first,ci:now()+1}).reason,'stale');
  assert.equal(read({...idle.sampleTimes,load:39_800}).reason,'stale');
  assert.equal(read(first).reason,'stale');
  assert.equal(read({...first,load:39_800,memory:now()}).reason,'reserved');
});

test('a later memory sample cannot clear a conflicting CI reading',t=>{
  const budget=setup(t);
  const read=(slots,at,memory)=>budget.reserve(job,observeLocalWorker(policy,load,
    {...ci,slots,at},{...options,now:()=>memory}),quota);
  assert.equal(read(2,ci.at,39_700).reason,'slots');
  assert.equal(read(1,ci.at,39_800).reason,'stale');
  assert.equal(read(2,ci.at,39_900).reason,'stale');
  assert.equal(read(1,ci.at+1,40_000).reason,'reserved');
});

import {fixtureMemoryRows} from '../packages/runtime/src/worker-observation.mjs';

test('OS readings require both owned links and use working set bytes or resident KiB',()=>{
  const parse=(text,platform='darwin')=>fixtureMemoryRows(text,17,23,29,platform);
  const expected={parentMiB:2,childrenMiB:3};
  assert.deepEqual(parse(' 29 23 2049\n 23 17 1025\n'),expected);
  assert.deepEqual(parse('23 17 2048\n29 23 3072','linux'),expected);
  assert.deepEqual(parse('23 17 1048577\r\n29 23 3145728\r\n','win32'),expected);
  for(const invalid of ['23 17 1','23 17 1\n23 17 2','23 17 1\n29 17 2',
    '23 19 1\n29 23 2','23 17 1\n29 23 0','23 17 1\n29 23 2\n30 23 3',
    '23 17 1\n29 23 9007199254740992','23 17 1\n29 23 2 extra']) {
    assert.throws(()=>parse(invalid),/Incomplete/);
  }
});
