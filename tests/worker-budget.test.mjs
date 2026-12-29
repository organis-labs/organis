import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {workerBudget} from '../packages/runtime/src/worker-budget.mjs';

const job={task:'one',account:'test',model:'fixture',kind:'review',contextTokens:800,
  inputBytes:128,cpu:100,gpu:24,units:10,micros:0};
const device={id:'host',at:100,paused:false,total:{ram:500,cpu:400,gpu:100,slots:1},
  used:{ram:100,cpu:100,gpu:20,slots:0},safety:{ram:100,cpu:100,gpu:20,slots:0}};
const quota={at:100,account:'test',model:'fixture',limit:100,used:0,
  limitMicros:200,usedMicros:0,resetAt:90000};
const measurement={parentMiB:100,childrenMiB:50};
function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'budget-'));
  const connections=[];
  const state={time:100,policy:{allowed:true}};
  t.after(()=>{
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(dir,{recursive:true,force:true});
  });
  function open(){
    const db=new DatabaseSync(join(dir,'fixture.sqlite'),{timeout:3000});
    connections.push(db);
    return workerBudget(db,{now:()=>state.time,authorize:()=>state.policy});
  }
  const api=open();
  for (let i=0;i<19;i++) api.record(job,measurement);
  return {state,open,api,connections};
}

test('P95 includes descendants, requires matching history and responds to actual peaks',t=>{
  const {api}=setup(t);
  assert.equal(api.reserve(job,device,quota).reason,'uncertain');
  api.record(job,{parentMiB:170,childrenMiB:40});
  assert.deepEqual(api.predict(job),{samples:20,p95:150,ram:210,confident:true});
  for (const change of [{contextTokens:2048},{inputBytes:64},{model:'other'},{kind:'other'}]) {
    assert.equal(api.predict({...job,...change}).confident,false);
  }
  const {lease}=api.reserve(job,device,quota);
  assert.ok(api.start(lease,job,device,quota));
  assert.ok(api.release(lease,{stopped:true,resetAt:quota.resetAt,units:5,micros:0,parentMiB:305,childrenMiB:20}));
  assert.equal(api.release(lease),false);
  assert.equal(api.predict(job).ram,325);
  assert.equal(api.reserve(job,device,quota).reason,'ram');
});

test('manual default, stale observations, CI pressure and safety margins block admission',t=>{
  const {state,api}=setup(t);
  api.record(job,measurement);
  assert.equal(api.reserve({...job,mode:'automatic'},device,quota).reason,'permission');
  state.policy={allowed:false};
  assert.equal(api.reserve(job,device,quota).reason,'permission');
  state.policy={allowed:true,automatic:true};
  assert.equal(api.reserve(job,{...device,paused:true},quota).reason,'paused');
  for (const [key,value] of Object.entries({ram:251,cpu:201,gpu:57,slots:1})) {
    const host={...device,used:{...device.used,[key]:value}};
    assert.equal(api.reserve(job,host,quota).reason,key);
  }
  assert.equal(api.reserve(job,device,{...quota,at:101}).reason,'stale');
  state.time=30200;
  assert.equal(api.reserve(job,device,quota).reason,'stale');
  assert.equal(api.audit(job.task).at(-1).reason,'stale');
});

test('two connections share reservations and expired starts cannot free running orphans',t=>{
  const {state,open,api}=setup(t);
  api.record(job,measurement);
  const other=open(),second={...job,task:'two'};
  const initial=api.reserve(job,device,quota);
  assert.equal(other.reserve(second,device,quota).reason,'slots');
  assert.equal(other.reserve(job,{...device,id:'elsewhere'},quota).reason,'busy');
  state.time=initial.expires;
  assert.equal(other.start(initial.lease),false);
  const reserve=()=>other.reserve(second,{...device,at:state.time},{...quota,at:state.time});
  const {lease}=reserve();
  assert.ok(lease);
  assert.ok(api.start(lease,second,{...device,at:state.time},{...quota,at:state.time}));
  assert.equal(other.start(lease),false);
  state.time+=31000;
  assert.equal(reserve().reason,'busy');
  assert.throws(()=>other.release(lease,{stopped:false}));
  assert.ok(api.release(lease,{...measurement,stopped:true,units:5,micros:0,resetAt:quota.resetAt}));
  const held=reserve();
  assert.ok(held.lease);
  assert.ok(other.release(held.lease));
  assert.equal(api.start(held.lease),false);
});

test('model quotas cover every host, retain settled costs and never switch paid accounts',t=>{
  const {state,api}=setup(t);
  api.record(job,measurement);
  const paid={...job,micros:180,units:90};
  assert.equal(api.reserve(paid,device,quota).reason,'paid-approval');
  state.policy={allowed:true,paid:true};
  assert.equal(api.reserve(paid,device,{...quota,account:'other'}).reason,'quota-scope');
  const first=api.reserve(paid,device,quota);
  assert.equal(first.resetAt,quota.resetAt);
  assert.deepEqual(first.options,['wait','review-alternatives']);
  const remote={...device,id:'another'};
  const second={...job,task:'two'};
  assert.equal(api.reserve({...second,units:11},remote,quota).reason,'quota');
  assert.equal(api.reserve({...second,micros:21},remote,quota).reason,'cost');
  assert.ok(api.start(first.lease,paid,device,quota));
  assert.ok(api.release(first.lease,{...measurement,stopped:true,units:89,micros:200,resetAt:quota.resetAt}));
  assert.equal(api.reserve({...second,micros:1},remote,quota).reason,'cost');
  assert.equal(api.reserve(paid,device,{...quota,resetAt:quota.resetAt+1}).reason,'quota-window');
  state.time=quota.resetAt;
  assert.equal(api.reserve(second,remote,quota).reason,'stale');
  assert.ok(api.reserve(paid,{...device,at:state.time},{...quota,at:state.time,resetAt:180000}).lease);
});

test('a competing writer cannot leave a partial reservation or duplicate a decision',t=>{
  const {api,open,connections}=setup(t);
  api.record(job,measurement);
  const contender=open();
  connections[1].exec('PRAGMA busy_timeout=1');
  connections[0].exec('BEGIN IMMEDIATE');
  try {
    assert.throws(()=>contender.reserve(job,device,quota),/locked/);
    assert.deepEqual(api.audit(job.task),[]);
  } finally { connections[0].exec('ROLLBACK'); }
  assert.ok(contender.reserve(job,device,quota).lease);
  assert.equal(api.audit(job.task).length,1);
  assert.equal(api.reserve(job,device,quota).reason,'busy');
});

test('start rechecks original scope, policy, CI load and quota before consuming a hold',t=>{
  const {state,api}=setup(t);
  api.record(job,measurement);
  const auto={...job,mode:'automatic'};
  state.policy={allowed:true,automatic:true};
  const {lease}=api.reserve(auto,device,quota);
  assert.ok(lease);
  assert.equal(api.start(lease),false);
  assert.equal(api.start(lease,job,device,quota),false);
  state.policy={allowed:true};
  assert.equal(api.start(lease,auto,device,quota),false);
  state.policy.automatic=true;
  assert.equal(api.start(lease,auto,{...device,used:{...device.used,slots:1}},quota),false);
  assert.equal(api.start(lease,auto,device,{...quota,used:quota.limit}),false);
  assert.equal(api.start(lease,auto,device,{...quota,at:quota.at-1}),false);
  assert.equal(api.start(lease,auto,device,quota),true);
  assert.equal(api.start(lease,auto,device,quota),false);
  assert.deepEqual(api.audit(job.task).map(row=>row.reason),
    ['reserved','missing-observation','lease-scope','permission','slots','quota','stale','started']);
});
