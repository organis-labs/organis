import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {workerBudget} from '../packages/runtime/src/worker-budget.mjs';
import {pressureSampler,workerPressureSampler,observeUnderPressure} from '../packages/runtime/src/pressure-sample.mjs';
import {observeLocalWorker} from '../packages/runtime/src/worker-observation.mjs';

const policy={maxAgeMs:10000,maxSwapMiBPerMinute:60,minDiskMiB:500};
const reading={stdout:'1\ntotal = 100.00M  used = 20.00M  free = 80.00M  (encrypted)\n',freeDiskMiB:501};
function setup() {
  const state={time:100,raw:{...reading}};
  const sampler=pressureSampler({read:()=>state.raw,now:()=>state.time});
  return {state,sample:(tree={at:state.time,treeMiB:120})=>sampler(tree,policy)};
}

test('two fresh samples gate local admission and expose only aggregate numbers and level',async()=>{
  const {sample,state}=setup();
  assert.equal((await sample()).level,'unknown');
  state.time+=500;
  assert.equal((await sample()).paused,true);
  state.time+=500;
  const result=await sample();
  assert.equal(result.paused,false);
  assert.deepEqual(result.observation,{at:100,treeMiB:120,level:'normal',freeDiskMiB:501,swapMiBPerMinute:0});
  state.time+=1000;
  state.raw.stdout=reading.stdout.replace('20.00','21.00').replace('80.00','79.00');
  const rising=await sample();
  assert.equal(rising.observation.swapMiBPerMinute,60);
  assert.equal(rising.level,'warning');
  const zero={ram:0,cpu:0,gpu:0,slots:0}, current={...zero,id:'local',at:state.time};
  const local=observeLocalWorker({id:'local',paused:rising.paused,total:{...zero,ram:500},safety:zero},
    current,current,{now:()=>state.time,readMemory:()=>({totalBytes:104857600,freeBytes:104857600})});
  assert.equal(local.paused,true);
  state.time+=1000;
  state.raw={...reading,freeDiskMiB:499};
  const low=await sample();
  assert.equal(low.localDisk,false);
  assert.equal(low.observation.swapMiBPerMinute,0);
  assert.equal(low.paused,true);
  state.time+=1000;
  state.raw.stdout=reading.stdout.replace(/^1/,'4');
  assert.equal((await sample()).checkpoint,true);
});

test('old, missing, foreign-format and reversed readings never authorize work',async()=>{
  const {state,sample}=setup();
  await sample();
  for (const raw of [null,{...reading,stdout:'PRIVATE'},{...reading,stdout:reading.stdout.replace(/^1/,'3')},
    {...reading,freeDiskMiB:-1},{...reading,stdout:reading.stdout.replace('80.00','95.00')}]) {
    state.time+=2000;
    state.raw=raw;
    const result=await sample();
    assert.deepEqual(result,{level:'unknown',paused:true,checkpoint:false,localDisk:false});
  }
  state.raw=reading;
  assert.equal((await sample()).paused,true);
  state.time+=10001;
  assert.equal((await sample()).paused,true);
  state.time-=100;
  assert.equal((await sample()).paused,true);
  assert.equal((await sample({at:0,treeMiB:10})).paused,true);
  assert.equal((await sample({at:state.time+1,treeMiB:10})).paused,true);
  assert.equal((await sample({at:state.time})).paused,true);
});

test('a stalled reader does not hold up the control path or admit a competing poll',async()=>{
  let signal;
  const sample=pressureSampler({timeoutMs:20,read:s=>{signal=s;return new Promise(()=>{});}});
  const tree={at:Date.now(),treeMiB:100};
  const first=sample(tree,policy);
  assert.equal((await sample(tree,policy)).paused,true);
  assert.equal((await first).level,'unknown');
  assert.ok(signal.aborted);
});

test('a pressure change vetoes start and an old baseline expires before the regular lease',async t=>{
  const {sample,state}=setup();
  const now=()=>state.time;
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const budget=workerBudget(db,{now,authorize:()=>({allowed:true})});
  const job={task:'test',kind:'fixture',model:'mock',account:'test',inputBytes:0,
    contextTokens:1,cpu:1,gpu:0,units:1,micros:0};
  for(let i=0;i<20;i++) budget.record(job,{parentMiB:50,childrenMiB:0});
  const quota={account:'test',model:'mock',at:100,limit:10,used:0,limitMicros:0,usedMicros:0,resetAt:90000};
  const zero={ram:0,cpu:0,gpu:0,slots:0};
  const host={id:'fixture',paused:false,total:{ram:512,cpu:100,gpu:0,slots:1},safety:zero};
  const device=reading=>{
    const usage={id:host.id,at:now(),...zero};
    return observeUnderPressure(host,usage,usage,reading,policy,{now,
      readMemory:()=>({totalBytes:512*1048576,freeBytes:400*1048576})});
  };
  assert.equal(budget.reserve(job,device(await sample()),quota).reason,'paused');
  state.time+=1000;
  const safe=device(await sample());
  const {lease,expires}=budget.reserve(job,safe,quota);
  assert.equal(expires,100+policy.maxAgeMs);
  state.time+=1000;
  state.raw={...reading,freeDiskMiB:100};
  assert.equal(budget.start(lease,job,device(await sample()),quota),false);
  assert.equal(budget.audit(job.task).at(-1).reason,'paused');
  state.time=expires;
  assert.equal(budget.start(lease,job,safe,quota),false);
  assert.equal(budget.reserve(job,safe,quota).reason,'stale');
});

test('new capacity readings cannot clear a newer disk warning by replaying an older pressure sample',async t=>{
  const {sample,state}=setup();
  const now=()=>state.time;
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const budget=workerBudget(db,{now,authorize:()=>({allowed:true})});
  const job={task:'replay',kind:'fixture',model:'mock',account:'test',inputBytes:0,
    contextTokens:1,cpu:1,gpu:0,units:1,micros:0};
  for(let i=0;i<20;i++) budget.record(job,{parentMiB:50,childrenMiB:0});
  const quota={account:'test',model:'mock',at:100,limit:10,used:0,limitMicros:0,usedMicros:0,resetAt:90000};
  const zero={ram:0,cpu:0,gpu:0,slots:0};
  const host={id:'fixture',paused:false,total:{ram:512,cpu:100,gpu:0,slots:1},safety:zero};
  const snapshot=reading=>{
    const usage={id:host.id,at:now(),...zero};
    const options={now,readMemory:()=>({totalBytes:512*1048576,freeBytes:400*1048576})};
    return reading ? observeUnderPressure(host,usage,usage,reading,policy,options)
      : observeLocalWorker(host,usage,usage,options);
  };
  await sample();
  state.time+=1000;
  const good=await sample();
  state.time+=1000;
  state.raw={...reading,freeDiskMiB:100};
  assert.equal(budget.reserve(job,snapshot(await sample()),quota).reason,'paused');
  state.time+=1000;
  assert.equal(budget.reserve(job,snapshot(good),quota).reason,'stale');
  state.time++;
  assert.equal(budget.reserve(job,snapshot(),quota).reason,'stale');
  state.time+=1000;
  state.raw=reading;
  assert.ok(budget.reserve(job,snapshot(await sample()),quota).lease);
});

test('a failed independent poll fences earlier healthy data before another worker request',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let time=100,raw=reading;
  const now=()=>time;
  const budget=workerBudget(db,{now,authorize:()=>({allowed:true})});
  const poll=workerPressureSampler({id:'local',budget,now,read:()=>raw});
  const sample=()=>poll({at:time,treeMiB:10},policy);
  assert.equal((await sample()).paused,true);
  time+=1000;
  const healthy=await sample();
  assert.equal(healthy.paused,false);
  const zero={ram:0,cpu:0,gpu:0,slots:0};
  const host={id:'foreign',paused:false,total:{...zero,ram:512},safety:zero};
  const load={...zero,at:time,id:host.id};
  const options={now,readMemory:()=>({totalBytes:512*1048576,freeBytes:400*1048576})};
  assert.equal(observeUnderPressure(host,load,load,healthy,policy,options).paused,true);
  const previous={id:'local',pressureAt:healthy.sampledAt,paused:false,pressureExpires:10100};
  assert.equal(budget.recordPressure(previous),true);
  time+=1000;
  raw=null;
  assert.equal((await sample()).paused,true);
  assert.equal(budget.recordPressure(previous),false);
  time+=1000;
  raw=reading;
  assert.equal((await sample()).paused,true);
  time+=1000;
  assert.equal((await sample()).paused,false);
});

test('monitor shutdown interrupts a stalled sensor and leaves the worker paused',async()=>{
  const {monitorWorkerPressure}=await import('../packages/runtime/src/pressure-sample.mjs');
  const stop=new AbortController(), started=Promise.withResolvers(), reports=[];
  const run=monitorWorkerPressure({id:'local',limits:policy,intervalMs:1000,signal:stop.signal,
    budget:{recordPressure:value=>{reports.push(value);return false;}},
    tree:()=>({at:Date.now(),treeMiB:1}),assignments:()=>[],
    read:signal=>{started.resolve(signal);return new Promise(()=>{});},
    report:()=>assert.fail('reported after cancellation')});
  const signal=await started.promise;
  stop.abort();
  await run;
  assert.ok(signal.aborted);
  assert.equal(reports.at(-1).paused,true);
  assert.ok(reports.every(r=>r.id==='local' && r.paused));
});
