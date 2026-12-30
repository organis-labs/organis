import {claimControl,localClaims} from '../packages/runtime/src/local-claim.mjs';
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
    const host={...device,at:++state.time,used:{...device.used,[key]:value}};
    assert.equal(api.reserve(job,host,quota).reason,key);
  }
  assert.equal(api.reserve(job,{...device,at:state.time},{...quota,at:state.time+1}).reason,'stale');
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
  assert.equal(api.reserve(paid,device,{...quota,at:++state.time,resetAt:quota.resetAt+1}).reason,'quota-window');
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
  assert.equal(api.start(lease,auto,{...device,at:++state.time,used:{...device.used,slots:1}},quota),false);
  assert.equal(api.start(lease,auto,{...device,at:++state.time},{...quota,at:state.time,used:quota.limit}),false);
  assert.equal(api.start(lease,auto,device,{...quota,at:quota.at-1}),false);
  assert.equal(api.start(lease,auto,{...device,at:state.time},{...quota,at:++state.time}),true);
  assert.equal(api.start(lease,auto,device,quota),false);
  assert.deepEqual(api.audit(job.task).map(row=>row.reason),
    ['reserved','missing-observation','lease-scope','permission','slots','quota','stale','started']);
});

test('manual assignments never spill over and automatic choices respect ordered grants',t=>{
  const {api,connections,state}=setup(t);
  api.record(job,measurement);
  const hosts=[{...device,id:'restricted'},{...device,id:'ci',used:{...device.used,slots:1}},
    {...device,id:'preferred'},{...device,id:'spare'}];
  const allocator=workerBudget(connections[0],{now:()=>state.time,authorize:input=>{
    assert.equal(input.account,job.account);
    assert.equal(input.model,job.model);
    return {allowed:true,automatic:input.device!=='restricted'};
  }});
  assert.throws(()=>allocator.assign(job,hosts,quota));
  const auto={...job,mode:'automatic'};
  assert.throws(()=>allocator.assign(auto,[device,device],quota));
  assert.throws(()=>allocator.assign(auto,[],quota));
  const selected=allocator.assign(auto,hosts,quota);
  assert.equal(selected.device,'preferred');
  assert.deepEqual(selected.considered,[
    {device:'restricted',reason:'permission'},{device:'ci',reason:'slots'},
    {device:'preferred',reason:'reserved'}]);
  assert.deepEqual(api.audit(job.task).map(({device,reason})=>({device,reason})),selected.considered);
  assert.equal(api.start(selected.lease,auto,hosts[3],quota),false);
  const db=connections[0];
  claimControl(db,'preferred').enroll('local');
  const claims=localClaims(db,{target:'preferred',controller:'local',generation:1,now:()=>100,elapsed:()=>100,
    permitted:()=>true,verifyExit:()=>true});
  const request={task:job.task,command:'run',controller:'local',requester:'local',artifact:'checked',
    target:'preferred',args:[],expires:1000};
  claims.submit(request);
  claims.approve(request);
  const {attempt}=claims.claim(request);
  assert.equal(allocator.start(selected.lease,auto,hosts[2],quota,'wrong'),false);
  assert.equal(allocator.start(selected.lease,auto,hosts[2],quota,attempt),true);
  assert.throws(()=>allocator.release(selected.lease,{stopped:false}));
  assert.equal(allocator.assign(auto,[hosts[3]],quota).reason,'busy');
  const receipt={...measurement,attempt,stopped:true,units:8,micros:0,resetAt:quota.resetAt};
  assert.throws(()=>allocator.release(selected.lease,receipt));
  claims.stopped(request,attempt);
  assert.throws(()=>allocator.release(selected.lease,{...receipt,attempt:'wrong'}));
  assert.ok(allocator.release(selected.lease,receipt));
  assert.equal(api.audit(job.task).at(-1).reason,'settled');
  assert.equal(allocator.assign(job,[device],quota).device,device.id);
});

test('assignment preserves quota warnings and stops at shared limits across connections',t=>{
  const {api,open,state}=setup(t);
  state.policy={allowed:true,automatic:true};
  api.record(job,measurement);
  const auto={...job,mode:'automatic'};
  const hosts=[device,{...device,id:'spare'}];
  const first=api.assign(auto,hosts,{...quota,used:90});
  assert.equal(first.resetAt,quota.resetAt);
  const other=open();
  const next={...auto,task:'two'};
  const full=other.assign(next,hosts,{...quota,used:90});
  assert.equal(full.device,null);
  assert.equal(full.reason,'quota');
  assert.equal(full.resetAt,quota.resetAt);
  assert.deepEqual(full.options,['wait','review-alternatives']);
  assert.ok(api.release(first.lease));
  assert.equal(api.audit(job.task).at(-1).reason,'cancelled');
  assert.equal(other.assign(next,hosts,{...quota,at:++state.time}).device,'host');
  assert.equal(api.assign({...auto,task:'three'},hosts,{...quota,at:state.time}).device,'spare');
});

test('slow policy checks cannot issue an already expired reservation',t=>{
  const {api,connections,state}=setup(t);
  api.record(job,measurement);
  const slow=workerBudget(connections[0],{now:()=>state.time,authorize:()=>{
    state.time+=30000;
    return {allowed:true,automatic:true};
  }});
  const result=slow.assign({...job,mode:'automatic'},[device],quota);
  assert.equal(result.reason,'stale');
  assert.equal(result.lease,null);
  assert.equal(connections[0].prepare('SELECT count(*) n FROM worker_reservation').get().n,0);
});

test('revoked, expired and ambiguous launches retain capacity until verified exit after reopen',t=>{
  for (const failure of ['revoked','expired','pressure','warning','pressure-tie','first-warning','newer','newer-ci','tie','ambiguous']) {
    const {state,api,open,connections}=setup(t);
    const db=connections[0];
    state.policy={allowed:true,automatic:true,paid:true};
    api.record(job,measurement);
    claimControl(db,device.id).enroll('local');
    let exited=false;
    const claims=localClaims(db,{target:device.id,controller:'local',generation:1,now:()=>state.time,elapsed:()=>state.time,
      permitted:()=>true,verifyExit:()=>exited});
    const req={task:job.task,command:'start',target:device.id,requester:'local',controller:'local',
      args:[],artifact:'approved',expires:60000};
    const auto={...job,mode:'automatic',micros:5};
    const initial=failure==='newer-ci'?
      {...device,ciUsed:{ram:0,cpu:0,gpu:0,slots:0},sampleTimes:{memory:100,load:100,ci:100}}:device;
    const reservation=api.assign(auto,[initial],quota);
    const {lease}=reservation;
    claims.submit(req);
    claims.approve(req);
    const {attempt}=claims.claim(req);
    const latest=failure==='pressure'?{...device,pressureExpires:101}:
      ['warning','pressure-tie'].includes(failure)?{...device,pressureAt:100,pressureExpires:500}:initial;
    assert.ok(api.start(lease,auto,latest,quota,attempt));
    if (failure==='newer-ci') {
      state.time=101;
      const busy={...initial,sampleTimes:{...initial.sampleTimes,ci:101},ciUsed:{...initial.ciUsed,cpu:10},used:{...initial.used,cpu:110}};
      assert.equal(open().assign({...job,task:'other'},[busy],quota).reason,'cpu');
    }
    if (failure==='tie') {
      const another=open();
      assert.equal(another.assign({...job,task:'other'},[{...device,paused:true}],quota).reason,'stale');
      state.time++;
    }
    if (failure==='newer') {
      state.time=101;
      assert.equal(open().assign({...job,task:'other'},[{...device,at:101,paused:true}],quota).reason,'paused');
    }
    if (['warning','pressure-tie','first-warning'].includes(failure)) {
      if (failure!=='pressure-tie') state.time++;
      assert.equal(open().recordPressure({id:device.id,pressureAt:state.time,paused:true}),false);
    }
    if (failure==='pressure') state.time=101;
    if (failure==='revoked') state.policy.paid=false;
    if (failure==='expired') state.time=reservation.expires;
    let calls=0;
    const launch=()=>api.launchAssigned(lease,claims,req,attempt,()=>{
      calls++;
      throw new Error('ambiguous launch');
    });
    assert.throws(launch,failure==='ambiguous'?/ambiguous/:/budget/);
    assert.throws(launch);
    assert.equal(calls,failure==='ambiguous'?1:0);
    const reopened=open();
    if (failure==='newer' || failure==='newer-ci') state.time++;
    const recovering=['warning','pressure-tie','first-warning'].includes(failure);
    if (recovering) state.time++;
    const refreshed=failure==='newer-ci'?
      {...initial,sampleTimes:{memory:102,load:102,ci:102}}:
      recovering?{...device,pressureAt:state.time,pressureExpires:500}:device;
    const retry=()=>reopened.assign({...job,task:'next'},[{...refreshed,at:state.time}],{...quota,at:state.time});
    assert.equal(retry().reason,'slots');
    const receipt={...measurement,stopped:true,attempt,units:3,micros:5,resetAt:quota.resetAt};
    claims.cancel(req);
    assert.throws(()=>claims.stopped(req,attempt));
    assert.throws(()=>reopened.release(lease,receipt));
    exited=true;
    claims.stopped(req,attempt);
    assert.equal(reopened.release(lease,receipt),true);
    assert.equal(reopened.release(lease,receipt),false);
    assert.equal(retry().reason,'reserved');
  }
});

test('a real fixture tree must close before controller recovery and capacity settlement',
  {timeout:15000},async t=>{
    const {fixtureSupervisor}=await import('../packages/runtime/src/fixture-supervisor.mjs');
    const {api,open,connections}=setup(t);
    const db=connections[0];
    api.record(job,measurement);
    const control=claimControl(db,device.id);
    const original=control.enroll('local');
    const supervisor=fixtureSupervisor();
    const options={target:device.id,controller:'local',generation:1,now:()=>100,
      permitted:()=>true,resolveDirectory:()=> '1:12',verifyExit:supervisor.verifyExit};
    const claims=localClaims(db,options);
    const request={task:job.task,command:'tree',target:device.id,requester:'local',
      controller:'local',args:[],artifact:'fixture-tree',expires:60000,checkout:'checkout'};
    const {lease}=api.assign(job,[device],quota);
    claims.submit(request);
    claims.approve(request);
    const {attempt}=claims.claim(request);
    assert.ok(api.start(lease,job,device,quota,attempt));
    const handle=api.launchAssigned(lease,claims,request,attempt,supervisor.launch);
    try {
      assert.equal(await handle.ready,true);
      assert.throws(()=>handle.cancel(claims,{...request,command:'unrelated'}));
    } finally {
      assert.equal(handle.cancel(claims,request).state,'cancelling');
    }
    const replacement=control.replace(original,'next');
    const receipt={...measurement,stopped:true,attempt,units:1,micros:0,resetAt:quota.resetAt};
    const reopened=open();
    const writer=()=>db.prepare('SELECT count(*) n FROM local_directory_writer').get().n;
    assert.throws(()=>claims.stopped(request,attempt));
    assert.throws(()=>reopened.release(lease,receipt));
    assert.throws(()=>control.recover(replacement,()=>true));
    assert.equal(writer(),1);
    await handle.closed;
    const detached=localClaims(connections[1],{...options,verifyExit:fixtureSupervisor().verifyExit});
    assert.throws(()=>detached.stopped(request,attempt));
    assert.equal(claims.stopped(request,'stale').state,'cancelling');
    assert.equal(writer(),1);
    assert.equal(claims.stopped(request,attempt).state,'cancelled');
    assert.equal(writer(),0);
    assert.equal(control.recover(replacement,()=>true).ready,1);
    assert.equal(reopened.release(lease,receipt),true);
    assert.equal(reopened.release(lease,receipt),false);
    assert.equal(reopened.assign({...job,task:'next'},[device],quota).reason,'reserved');
  });

const panel={id:'11111111-1111-4111-8111-111111111111',kind:'gui',available:true};
const phone={id:'22222222-2222-4222-8222-222222222222',kind:'device',available:true};
function guarded(db,state,read) {
  return workerBudget(db,{now:()=>state.time,authorize:()=>({allowed:true,automatic:true}),
    readExclusive:input=>({at:state.time,until:state.time+500,resources:read(input)})});
}
test('exclusive enrollment fences legacy starts and connections without a reader',t=>{
  const {api,state,connections,open}=setup(t);
  api.record(job,measurement);
  const {lease}=api.reserve(job,device,quota);
  const budget=guarded(connections[0],state,()=>[panel]);
  assert.equal(budget.start(lease,job,device,quota),false);
  assert.equal(budget.assign({...job,task:'other'},[device],quota).reason,'exclusive-unknown');
  assert.ok(api.release(lease));
  for (const old of [api,open()]) {
    assert.throws(()=>old.reserve(job,device,quota));
    assert.equal(old.assign(job,[device],quota).reason,'exclusive-unknown');
  }
  for (const invalid of [null,[panel,panel],[{...panel,id:'alias'}],[{...panel,kind:'other'}]]) {
    assert.equal(guarded(connections[0],state,()=>invalid).assign(job,[device],quota).reason,'exclusive-unknown');
  }
});
test('physical aliases conflict across hosts and release expired holds atomically',t=>{
  const {api,state,connections,open}=setup(t);
  api.record(job,measurement);
  const owner=guarded(connections[0],state,()=>[panel]);
  const {expires}=owner.assign(job,[device],quota);
  assert.equal(expires,600);
  open();
  const other=guarded(connections[1],state,({device})=>device==='free'?[phone]:[{...panel,kind:'device'}]);
  const alias={...device,id:'alias'}, next={...job,task:'next'};
  assert.equal(other.assign(next,[alias],quota).reason,'exclusive-busy');
  const chosen=other.assign({...next,mode:'automatic'},[alias,{...device,id:'free'}],quota);
  assert.equal(chosen.device,'free');
  state.time=expires;
  assert.ok(other.assign(next,[alias],quota).lease);
  assert.ok(!JSON.stringify(other.audit(next.task)).includes(panel.id));
});
for (const revoked of [true,false]) test(`exclusive launch and orphan recovery (revoked=${revoked})`,t=>{
  const {api,state,connections,open}=setup(t);
  api.record(job,measurement);
  const db=connections[0];
  let inventory=[panel,phone];
  const owner=guarded(db,state,()=>inventory);
  const {lease}=owner.assign(job,[device],quota);
  claimControl(db,device.id).enroll('local');
  // Both clocks follow this fixture's synthetic 900 ms approval window.
  const claims=localClaims(db,{target:device.id,controller:'local',generation:1,now:()=>state.time,elapsed:()=>state.time,
    permitted:()=>true,verifyExit:()=>true});
  const request={task:job.task,command:'run',controller:'local',requester:'local',artifact:'checked',
    target:device.id,args:[],expires:1000};
  claims.submit(request);
  claims.approve(request);
  const {attempt}=claims.claim(request);
  inventory=[phone];
  assert.equal(owner.start(lease,job,device,quota,attempt),false);
  assert.equal(owner.audit(job.task).at(-1).reason,'exclusive-changed');
  inventory=[phone,panel];
  assert.ok(owner.start(lease,job,device,quota,attempt));
  inventory=[phone,{...panel,available:false}];
  let launches=0;
  const launch=()=>owner.launchAssigned(lease,claims,request,attempt,()=>++launches);
  if (revoked) {
    assert.throws(launch,/Invalid worker budget/);
    inventory=[panel,phone];
    assert.throws(launch,/conflicting claim/);
    assert.equal(launches,0);
  } else {
    inventory=[panel,phone];
    assert.equal(launch(),1);
  }
  state.time=601;
  open();
  const other=guarded(connections[1],state,()=>[phone]);
  const assign=()=>other.assign({...job,task:'next'},[{...device,id:'alias'}],quota);
  assert.equal(assign().reason,'exclusive-busy');
  claims.stopped(request,attempt);
  assert.equal(assign().reason,'exclusive-busy');
  assert.ok(owner.release(lease,{...measurement,attempt,stopped:true,units:1,micros:0,resetAt:quota.resetAt}));
  assert.ok(assign().lease);
});

test('a rejected newer observation fences stale devices and account quotes across connections',t=>{
  const {api,open,state}=setup(t);
  api.record(job,measurement);
  const held=api.reserve(job,device,quota);
  const second={...job,task:'two'};
  const remote={...device,id:'remote'};
  state.time=102;
  const other=open();
  assert.equal(other.reserve(second,{...device,at:101,paused:true},quota).reason,'paused');
  assert.equal(api.start(held.lease,job,device,quota),false);
  assert.equal(api.audit(job.task).at(-1).reason,'stale');
  assert.ok(api.release(held.lease));
  assert.equal(open().reserve(job,device,quota).reason,'stale');
  assert.equal(other.reserve(second,remote,{...quota,at:101,used:100}).reason,'quota');
  assert.equal(open().reserve(job,{...device,at:102},quota).reason,'stale');
  assert.equal(api.reserve(job,{...device,at:101},{...quota,at:102}).reason,'stale');
  assert.ok(other.reserve(job,{...device,at:102},{...quota,at:102}).lease);
  assert.equal(api.reserve(second,remote,{...quota,account:'other'}).reason,'quota-scope');
  assert.ok(api.reserve({...second,account:'other'},remote,{...quota,account:'other'}).lease);
});

test('activation with one obsolete reading still advances the other valid timestamp',t=>{
  const {api,open,state}=setup(t);
  api.record(job,measurement);
  const {lease}=api.reserve(job,device,quota);
  state.time=101;
  assert.equal(api.start(lease,job,{...device,at:99},{...quota,at:101,used:100}),false);
  const remote={...device,id:'other'};
  const second={...job,task:'next'};
  assert.equal(open().reserve(second,remote,quota).reason,'stale');
  assert.equal(api.start(lease,job,device,{...quota,at:101,used:100}),false);
  assert.equal(api.audit(job.task).at(-1).reason,'quota');
});

test('same-time contradictions fence both versions across reopen until a newer reading',t=>{
  for (const source of ['capacity','quota']) {
    const {api,open,state}=setup(t);
    api.record(job,measurement);
    const held=api.reserve(job,device,quota);
    const second={...job,task:'next'};
    const host=source==='capacity'?{...device,paused:true}:{...device,id:'other'};
    const quote=source==='quota'?{...quota,used:100}:quota;
    assert.equal(open().reserve(second,host,quote).reason,'stale');
    assert.equal(api.start(held.lease,job,device,quota),false);
    assert.ok(api.release(held.lease));
    assert.equal(open().reserve(job,device,quota).reason,'stale');
    assert.equal(open().reserve(second,host,quote).reason,'stale');
    state.time++;
    const fresh=api.reserve(job,{...device,at:state.time},{...quota,at:state.time});
    assert.ok(fresh.lease);
    assert.ok(open().start(fresh.lease,job,{...device,at:state.time},{...quota,at:state.time}));
  }
});

test('settlement on another host between activation and launch rechecks shared units and cost',t=>{
  for (const [units,micros,allowed,shifted] of [[90,195,true],[91,195,false],[90,196,false],[1,1,false,true]]) {
    const {state,api,open,connections}=setup(t);
    state.policy={allowed:true,automatic:true,paid:true};
    api.record(job,measurement);
    const other=open();
    const sibling={...device,id:'other'};
    const first={...job,task:'prior',micros:1};
    // An orphan from the previous window can report a conflicting reset time.
    const initial=shifted ? {...quota,at:99,resetAt:100} : quota;
    state.time=sibling.at=initial.at;
    const prior=other.reserve(first,sibling,initial);
    assert.ok(other.start(prior.lease,first,sibling,initial));
    state.time=quota.at;

    const db=connections[0];
    claimControl(db,device.id).enroll('local');
    let exited=false;
    const claims=localClaims(db,{target:device.id,controller:'local',generation:1,
      now:()=>state.time,elapsed:()=>state.time,permitted:()=>true,verifyExit:()=>exited});
    const request={task:job.task,command:'start',target:device.id,requester:'local',
      controller:'local',args:[],artifact:'reviewed',expires:60000};
    const automatic={...job,mode:'automatic',micros:5};
    const {lease}=api.assign(automatic,[device],quota);
    claims.submit(request);
    claims.approve(request);
    const {attempt}=claims.claim(request);
    assert.ok(api.start(lease,automatic,device,quota,attempt));
    assert.ok(other.release(prior.lease,{...measurement,stopped:true,units,micros,resetAt:shifted ? quota.resetAt+1 : quota.resetAt}));

    let calls=0;
    const launch=()=>api.launchAssigned(lease,claims,request,attempt,()=>({pid:++calls}));
    if (allowed) assert.equal(launch().pid,1);
    else assert.throws(launch,/budget/);
    assert.equal(calls,Number(allowed));
    assert.throws(launch);
    const receipt={...measurement,stopped:true,attempt,units:0,micros:0,resetAt:quota.resetAt};
    assert.throws(()=>other.release(lease,receipt));
    claims.cancel(request);
    exited=true;
    assert.equal(claims.stopped(request,attempt).state,'cancelled');
    assert.equal(other.release(lease,receipt),true);
    assert.equal(other.release(lease,receipt),false);
  }
});

test('launch compares the committed RAM reservation with new matching peak measurements',t=>{
  for (const [scenario,allowed] of [['exact',true],['other-profile',true],['one-over',false],['child-spike',false],['p95',false]]) {
    const {state,api,open,connections}=setup(t);
    state.policy={allowed:true,automatic:true};
    api.record(job,measurement);
    const peer=open();
    const db=connections[0];
    claimControl(db,device.id).enroll('local');
    let exited=false;
    const claims=localClaims(db,{target:device.id,controller:'local',generation:1,
      now:()=>state.time,elapsed:()=>state.time,permitted:()=>true,verifyExit:()=>exited});
    const request={task:job.task,command:'launch',target:device.id,requester:'local',
      controller:'local',args:[],artifact:'reviewed',expires:60000};
    const automatic={...job,mode:'automatic'};
    const {lease}=api.assign(automatic,[device],quota);
    claims.submit(request);
    claims.approve(request);
    const {attempt}=claims.claim(request);
    assert.ok(api.start(lease,automatic,device,quota,attempt));
    const sample=scenario==='other-profile'?{...job,kind:'other'}:job;
    peer.record(sample,scenario==='exact'?measurement:{parentMiB:100,childrenMiB:scenario==='one-over'?51:250});
    if (scenario==='p95') {
      peer.record(job,{parentMiB:100,childrenMiB:225});
      peer.record(job,measurement);
      assert.equal(api.predict(job).p95,325);
    }
    let launches=0;
    const launch=()=>api.launchAssigned(lease,claims,request,attempt,()=>({pid:++launches}));
    if (allowed) assert.equal(launch().pid,1);
    else assert.throws(launch,/budget/);
    assert.equal(launches,Number(allowed));
    assert.throws(launch);
    const held=db.prepare('SELECT state,ram FROM worker_reservation WHERE lease=?').get(lease);
    assert.equal(held.state,'active');
    assert.equal(held.ram,150);
    assert.equal(peer.reserve({...job,task:'second'},device,quota).lease,null);
    const receipt={...measurement,stopped:true,attempt,units:0,micros:0,resetAt:quota.resetAt};
    assert.throws(()=>peer.release(lease,receipt));
    claims.cancel(request);
    exited=true;
    assert.equal(claims.stopped(request,attempt).state,'cancelled');
    assert.equal(peer.release(lease,receipt),true);
    assert.equal(peer.release(lease,receipt),false);
  }
});

const option=(model,units=3,micros=0)=>({units,micros,quota:{...quota,model}});
function train(api,model) {
  for (let i=0;i<20;i++) api.record({...job,model},measurement);
}

test('model comparison shows the reset and same-account options without holding any capacity',t=>{
  const {api,open,connections}=setup(t);
  api.record(job,measurement);
  train(api,'small');
  train(api,'paid');
  const full={...quota,used:95};
  const report=api.reviewModels(job,device,full,[option('small'),option('paid',1,10),option('new')]);
  assert.deepEqual(report.models.map(r=>r.reason),['quota','available','paid-approval','uncertain']);
  assert.equal(report.models[0].resetAt,quota.resetAt);
  assert.equal(report.models[1].remaining,97);
  assert.ok(report.models.every(r=>!('lease' in r)));
  assert.equal(connections[0].prepare('SELECT count(*) AS n FROM worker_reservation').get().n,0);
  assert.ok(api.audit(job.task).every(r=>r.lease===null));
  assert.equal(api.assign(job,[device],full).reason,'quota');
  const other=open();
  assert.ok(other.assign({...job,model:'small',units:3},[device],option('small').quota).lease);
  assert.deepEqual(api.reviewModels(job,device,full,[option('small')]).models.map(r=>r.reason),['busy','busy']);
});

test('model comparison rejects mixed accounts and ambiguous prices before recording observations',t=>{
  const {api}=setup(t);
  const alt=option('other');
  for (const list of [[{...alt,quota:{...alt.quota,account:'foreign'}}],[alt,alt],
    [option(job.model)],[option('other',0)],Array(17).fill(alt)]) {
    assert.throws(()=>api.reviewModels(job,device,quota,list));
  }
  assert.throws(()=>api.reviewModels(job,device,alt.quota));
  assert.deepEqual(api.audit(job.task),[]);
});

test('model comparison respects paid limits, policy and CI load and keeps newer readings',t=>{
  const {api,state}=setup(t);
  api.record(job,measurement);
  train(api,'paid');
  state.policy={allowed:true,paid:true};
  const paid=option('paid',1,190);
  const near=api.reviewModels(job,device,{...quota,used:80},[paid]).models;
  assert.deepEqual(near.map(r=>r.resetAt),[quota.resetAt,quota.resetAt]);
  assert.equal(near[1].funds,10);
  assert.equal(api.reviewModels(job,device,quota,[option('paid',1,201)]).models[1].reason,'cost');
  assert.equal(api.reviewModels({...job,mode:'automatic'},device,quota,[paid]).models[1].reason,'permission');
  state.time++;
  const loaded={...device,at:state.time,used:{...device.used,slots:1}};
  assert.equal(api.reviewModels(job,loaded,quota,[paid]).models[1].reason,'slots');
  assert.equal(api.assign(job,[device],quota).reason,'stale');
});

test('a slow model review does not suggest a quote that expired during comparison',t=>{
  const {api,connections,state}=setup(t);
  api.record(job,measurement);
  const slow=workerBudget(connections[0],{now:()=>state.time,authorize:({model})=>{
    if (model==='slow') state.time+=30000;
    return {allowed:true};
  }});
  train(api,'full');
  const report=slow.reviewModels(job,device,quota,[option('full',101),option('slow')]);
  assert.deepEqual(report.models[1],{model:'full',reason:'stale'});
  assert.deepEqual(report.models[0],{model:job.model,reason:'stale'});
});

const rate={account:job.account,model:job.model,at:100,expires:500,microsPerMillion:100001};
const metered={...job,micros:undefined};

test('rates price each model separately and round up before testing paid access and limits',t=>{
  const {state,api,open,connections}=setup(t);
  api.record(job,measurement);
  train(api,'small');
  assert.equal(api.reserve(metered,device,quota).reason,'price-missing');
  assert.ok(open().recordRate(rate));
  assert.ok(api.recordRate({...rate,model:'small',microsPerMillion:1}));
  assert.equal(api.reserve(metered,device,quota).reason,'paid-approval');
  state.policy.paid=true;
  assert.equal(api.reserve(job,device,quota).reason,'price-mismatch');
  const {models}=api.reviewModels(metered,device,quota,[{units:1,quota:{...quota,model:'small'}}]);
  assert.deepEqual(models.map(r=>[r.reason,r.micros,r.funds,r.expires]),
    [['available',2,198,500],['available',1,199,500]]);
  const {lease}=api.reserve(metered,device,quota);
  assert.equal(connections[0].prepare('SELECT micros FROM worker_reservation WHERE lease=?').get(lease).micros,2);
  assert.ok(api.start(lease,metered,device,quota));
});

test('an expired or conflicting rate cannot be replaced with a caller price or replay',t=>{
  const {state,api,open}=setup(t);
  api.record(job,measurement);
  state.policy.paid=true;
  const peer=open();
  assert.ok(api.recordRate(rate));
  assert.equal(peer.recordRate({...rate,microsPerMillion:0}),false);
  assert.equal(api.recordRate(rate),false);
  assert.equal(api.reserve(job,device,quota).reason,'price-conflict');
  state.time++;
  assert.ok(peer.recordRate({...rate,at:state.time}));
  assert.equal(api.recordRate(rate),false);
  const {lease}=api.reserve(metered,device,quota);
  assert.ok(lease);
  state.time++;
  assert.ok(peer.recordRate({...rate,at:state.time,microsPerMillion:100002}));
  assert.equal(api.start(lease,metered,device,quota),false);
  assert.ok(api.release(lease));
  state.time=rate.expires;
  assert.equal(api.reserve(job,device,quota).reason,'price-stale');
  assert.throws(()=>api.recordRate({...rate,at:state.time+1,expires:700}));
});

test('metered pricing rejects unsafe products and over-budget charges without a hold',t=>{
  const {state,api}=setup(t);
  api.record(job,measurement);
  state.policy.paid=true;
  api.recordRate({...rate,microsPerMillion:Number.MAX_SAFE_INTEGER});
  assert.equal(api.reserve({...metered,units:1000001},device,quota).reason,'price-overflow');
  assert.equal(api.reserve(metered,device,quota).reason,'cost');
  state.time++;
  api.recordRate({...rate,at:state.time,microsPerMillion:20000000});
  assert.ok(api.reserve(metered,device,quota).lease);
});

test('launch rechecks the exact rate revision even if rounding hides a change',t=>{
  for (const scenario of ['unchanged','unrelated','split','first','revised','conflict','expired']) {
    const {state,api,open,connections}=setup(t);
    state.policy.paid=true;
    api.record(job,measurement);
    const peer=open(), db=connections[0];
    if (scenario==='split') api.recordRate({...rate,microsPerMillion:undefined,
      inputMicrosPerMillion:100000,outputMicrosPerMillion:200000});
    else if (scenario!=='first') api.recordRate(rate);
    const priced={...job,micros:2,inputUnits:scenario==='split'?5:undefined};
    const {lease}=api.assign(priced,[device],quota);
    claimControl(db,device.id).enroll('local');
    const claims=localClaims(db,{target:device.id,controller:'local',generation:1,
      now:()=>state.time,elapsed:()=>state.time,permitted:()=>true,verifyExit:()=>true});
    const request={task:job.task,command:'launch',target:device.id,requester:'local',
      controller:'local',args:[],artifact:'reviewed',expires:60000};
    claims.submit(request);
    claims.approve(request);
    const {attempt}=claims.claim(request);
    assert.ok(api.start(lease,priced,device,quota,attempt));
    state.time++;
    if (scenario==='first') peer.recordRate(rate);
    if (scenario==='unrelated') peer.recordRate({...rate,account:'other'});
    if (scenario==='revised') peer.recordRate({...rate,at:state.time,microsPerMillion:100002});
    if (scenario==='conflict') peer.recordRate({...rate,expires:600});
    if (scenario==='expired') state.time=rate.expires;
    let calls=0;
    const launch=()=>api.launchAssigned(lease,claims,request,attempt,()=>({pid:++calls}));
    const allowed=['unchanged','unrelated','split'].includes(scenario);
    if (allowed) assert.equal(launch().pid,1);
    else assert.throws(launch,/budget/);
    assert.equal(calls,Number(allowed));
    assert.throws(launch);
  }
});

test('a user can pin the displayed rate when requesting a reservation',t=>{
  const {state,api,open}=setup(t);
  state.policy.paid=true;
  api.record(job,measurement);
  api.recordRate(rate);
  const [shown]=api.reviewModels(metered,device,quota).models;
  assert.equal(shown.rateAt,100);
  const selected={...job,micros:shown.micros,rateAt:shown.rateAt};
  state.time++;
  open().recordRate({...rate,at:state.time,microsPerMillion:100002});
  assert.equal(api.assign(selected,[device],quota).reason,'price-changed');
  const [current]=api.reviewModels(metered,device,quota).models;
  assert.equal(current.micros,shown.micros);
  assert.equal(current.rateAt,state.time);
  assert.ok(api.assign({...selected,rateAt:current.rateAt},[device],quota).lease);
});

test('input and output charges share one rounding step and the reservation binds both counts',t=>{
  const {api,state}=setup(t);
  api.record(job,measurement);
  state.policy.paid=true;
  const split={...rate,microsPerMillion:undefined,inputMicrosPerMillion:50000,outputMicrosPerMillion:150000};
  assert.throws(()=>api.recordRate({...split,microsPerMillion:1}));
  assert.throws(()=>api.recordRate({...split,inputMicrosPerMillion:undefined}));
  assert.ok(api.recordRate(split));
  for (const inputUnits of [undefined,-1,11,0.5]) {
    assert.equal(api.reserve({...metered,inputUnits},device,quota).reason,'price-units');
  }
  const request={...metered,inputUnits:5};
  const [shown]=api.reviewModels(request,device,quota).models;
  assert.equal(shown.micros,1);
  assert.equal(shown.inputUnits,5);
  assert.equal(api.reviewModels({...metered,inputUnits:0},device,quota).models[0].micros,2);
  const {lease}=api.reserve(request,device,quota);
  assert.ok(lease);
  assert.equal(api.start(lease,{...request,inputUnits:6},device,quota),false);
  assert.ok(api.start(lease,request,device,quota));
});

test('alternative model uses its own input split and cannot inherit the primary estimate',t=>{
  const {api,state}=setup(t);
  api.record(job,measurement);
  train(api,'alt');
  state.policy.paid=true;
  const rates={...rate,microsPerMillion:undefined,inputMicrosPerMillion:0,outputMicrosPerMillion:1000000};
  api.recordRate(rates);
  api.recordRate({...rates,model:'alt'});
  const alt={units:10,quota:{...quota,model:'alt'}};
  const compare=choice=>api.reviewModels({...metered,inputUnits:8},device,quota,[choice]).models;
  assert.equal(compare(alt)[1].reason,'price-units');
  assert.deepEqual(compare({...alt,inputUnits:4}).map(x=>x.micros),[2,6]);
});

test('independent pressure reports survive reconnect and do not pause unrelated hosts',t=>{
  const {state,api,open}=setup(t);
  api.record(job,measurement);
  const normal={...device,pressureAt:100,pressureExpires:500};
  assert.equal(api.recordPressure(normal),true);
  const {lease}=api.reserve(job,normal,quota);
  assert.ok(lease);
  state.time++;
  assert.equal(open().recordPressure({id:'other',paused:true,pressureAt:101}),false);
  assert.ok(api.start(lease,job,normal,quota));
  assert.equal(open().reserve({...job,task:'second'},{...device,id:'other'},quota).reason,'stale');
  const peer=open();
  assert.equal(peer.recordPressure({...normal,id:'other',pressureAt:101}),false);
  state.time++;
  const fresh={...normal,id:'other',pressureAt:102};
  assert.equal(peer.recordPressure(fresh),true);
  assert.equal(peer.recordPressure({id:'other',paused:true,pressureAt:101}),false);
  assert.ok(open().reserve({...job,task:'second'},fresh,quota).lease);
});

function accountWindow(observedAt,usedPercent,resetAt=null) {
  return {observedAt,blocked:false,windows:[{name:'primary',usedPercent,resetAt}]};
}

test('account limits block all same-account models without disclosing other usage',t=>{
  const {api,open,state,connections}=setup(t);
  state.policy.requireAccountUsage=true;
  api.record(job,measurement);
  train(api,'small');
  assert.equal(api.assign(job,[device],quota).reason,'account-usage-missing');
  const peer=open();
  assert.ok(peer.recordAccountUsage(job.account,{...accountWindow(100,100,300),private:'PRIVATE'}));
  const {models}=api.reviewModels(job,device,quota,[option('small')]);
  for (const model of models) {
    assert.equal(model.reason,'account-blocked');
    assert.equal(model.accountWindows[0].resetAt,300);
    assert.deepEqual(model.accountOptions,['wait','refresh-usage']);
  }
  assert.equal(peer.assign(job,[device],quota).lease,null);
  assert.doesNotMatch(JSON.stringify(connections[0].prepare('SELECT * FROM worker_reading').all()),/PRIVATE/);
  state.time++;
  assert.ok(peer.recordAccountUsage(job.account,accountWindow(101,91,250)));
  peer.recordAccountUsage('other',accountWindow(101,100));
  const available=api.assign(job,[device],quota);
  assert.equal(available.expires,250);
  assert.deepEqual(available.accountOptions,['wait','review-usage']);
  assert.equal(available.accountWindows[0].usedPercent,91);
  state.time=250;
  assert.equal(api.reserve(job,device,quota).reason,'account-usage-stale');
});

test('account conflict, reset and aged observations require a newer reading',t=>{
  const {api,state,open}=setup(t);
  const peer=open();
  api.record(job,measurement);
  api.recordAccountUsage(job.account,accountWindow(100,10));
  assert.equal(peer.recordAccountUsage(job.account,accountWindow(100,20)),false);
  assert.equal(api.reserve(job,device,quota).reason,'account-usage-conflict');
  state.time++;
  api.recordAccountUsage(job.account,accountWindow(101,5));
  assert.equal(peer.recordAccountUsage(job.account,accountWindow(100,0)),false);
  state.time=30101;
  assert.equal(open().reserve(job,{...device,at:state.time},{...quota,at:state.time}).reason,'account-usage-stale');
  for (const bad of [accountWindow(200,101),accountWindow(200,10,200),accountWindow(30102,0),
    {observedAt:200,blocked:false,windows:[]},{...accountWindow(200,5),windows:Array(2).fill(accountWindow(200,5).windows[0])}])
    assert.throws(()=>api.recordAccountUsage(job.account,bad));
});

test('an account block after reservation or activation prevents spawn, including during restore',t=>{
  for (const scenario of ['held','active','restore','other']) {
    const {state,api,open,connections}=setup(t);
    api.record(job,measurement);
    const peer=open(), db=connections[0];
    const {lease}=api.assign(job,[device],quota);
    claimControl(db,device.id).enroll('local');
    const claims=localClaims(db,{target:device.id,controller:'local',generation:1,
      now:()=>state.time,elapsed:()=>state.time,permitted:()=>true,verifyExit:()=>true});
    const request={task:job.task,command:'launch',target:device.id,requester:'local',
      controller:'local',args:[],artifact:'reviewed',expires:60000};
    claims.submit(request);
    claims.approve(request);
    const {attempt}=claims.claim(request);
    if (scenario==='held') {
      peer.recordAccountUsage(job.account,accountWindow(100,100));
      assert.equal(api.start(lease,job,device,quota,attempt),false);
      continue;
    }
    assert.ok(api.start(lease,job,device,quota,attempt));
    peer.recordAccountUsage(scenario==='other'?'other':job.account,
      accountWindow(100,scenario==='restore'?50:100,150));
    let calls=0;
    const launch=()=>api.launchPreparedAssigned(lease,claims,request,attempt,()=>{
      if (scenario==='restore') state.time=150;
      return ()=>({pid:++calls});
    });
    if (scenario==='other') assert.equal(launch().pid,1);
    else assert.throws(launch,/budget/);
    assert.equal(calls,Number(scenario==='other'));
  }
});

test('late Codex success cannot clear a newer failed account poll',async t=>{
  const {api,state}=setup(t);
  api.record(job,measurement);
  let resolve;
  const slow=api.refreshCodexUsage(job.account,()=>new Promise(r=>{resolve=r;}));
  state.time++;
  const failure=await api.refreshCodexUsage(job.account,async()=>{throw new Error('offline');});
  assert.deepEqual(failure,{current:true,available:false});
  state.time++;
  resolve({ok:true,agent:'codex',authentication:{status:'signed-in',kind:'chatgpt'},usage:accountWindow(state.time,1)});
  assert.equal((await slow).current,false);
  assert.equal(api.reserve(job,device,quota).reason,'account-blocked');
});

test('CLI renders a live controller comparison without exposing identifiers or selecting paid options',async t=>{
  const {spawnSync}=await import('node:child_process');
  const {fileURLToPath}=await import('node:url');
  const {api,state,connections}=setup(t);
  state.time=Date.now();
  const at=state.time;
  const resetAt=at+60000;
  api.record(job,measurement);
  train(api,'small');
  train(api,'paid');
  api.recordAccountUsage(job.account,accountWindow(at,91,null));
  const quote=(model,micros)=>({units:1,micros,quota:{...quota,at,resetAt,model}});
  const report=api.reviewModels(job,{...device,at},{...quota,at,resetAt,used:95},
    [quote('small',0),quote('paid',10)]);
  const run=(input,args=[])=>spawnSync(process.execPath,[
    fileURLToPath(new URL('../apps/cli/src/main.mjs',import.meta.url)),'project','compare-models',...args],
    {input:JSON.stringify(input),encoding:'utf8',timeout:10000});
  const output=run(report);
  assert.equal(output.status,0,output.stderr);
  assert.match(output.stdout,/Account primary 91% used .*reset unknown/);
  assert.ok(output.stdout.includes(new Date(resetAt).toISOString()));
  assert.match(output.stdout,/separate choice .*small/);
  const parsed=run({...report,device:'private-device',task:'private-task',account:'private-account'},['--json']);
  assert.equal(parsed.status,0,parsed.stderr);
  assert.doesNotMatch(parsed.stdout,/private-|lease|estimate/);
  assert.deepEqual(JSON.parse(parsed.stdout).alternatives,['small']);
  for (const reviewedAt of [undefined,at+90000,at-90000]) {
    const expired=JSON.parse(run({...report,reviewedAt},['--json']).stdout);
    assert.equal(expired.models[0].reason,'stale');
    assert.deepEqual(expired.alternatives,[]);
  }
  for (const change of [{account:'other'},{model:'bad\nname'},{lease:'private-id'}]) {
    const invalid=run({...report,models:[{...report.models[0],...change}]});
    assert.equal(invalid.status,2);
    assert.doesNotMatch(invalid.stderr,/other|bad|private-id/);
  }
  assert.equal(connections[0].prepare('SELECT COUNT(*) n FROM worker_reservation').get().n,0);
});

test('account-wide block expires in a model preview and prevents replacement suggestions',async t=>{
  const {modelReport}=await import('../apps/cli/src/model-report.mjs');
  const {api}=setup(t);
  api.recordAccountUsage(job.account,accountWindow(100,100,300));
  const review=api.reviewModels(job,device,quota,[option('small')]);
  const show=time=>JSON.parse(modelReport(review,true,time));
  assert.equal(show(299).models[0].windows[0].resetAt,300);
  assert.deepEqual(show(299).alternatives,[]);
  assert.equal(show(300).models[0].reason,'stale');
});

for (const change of ['allowed','automatic','paid','requireAccountUsage','device','scope','deadline']) {
  test('worker rechecks '+change+' after launch preparation and keeps its slot until settlement',t=>{
    const {state,api,connections,open}=setup(t);
    const db=connections[0];
    api.record(job,measurement);
    let inventory=[phone,panel];
    state.policy={allowed:true,automatic:true,paid:true};
    const owner=workerBudget(db,{now:()=>state.time,authorize:()=>({...state.policy}),
      readExclusive:()=>({at:100,until:600,resources:inventory})});
    const auto={...job,mode:'automatic',micros:5};
    const {lease}=owner.assign(auto,[device],quota);
    claimControl(db,device.id).enroll('local');
    let exited=false;
    const claims=localClaims(db,{target:device.id,controller:'local',generation:1,now:()=>state.time,elapsed:()=>state.time,
      permitted:()=>true,verifyExit:()=>exited});
    const req={task:job.task,command:'launch',target:device.id,requester:'local',controller:'local',
      args:[],artifact:'approved',expires:1000};
    claims.submit(req);
    claims.approve(req);
    const {attempt}=claims.claim(req);
    assert.ok(owner.start(lease,auto,device,quota,attempt));
    let started=0,prepared=0;
    assert.throws(()=>owner.launchPreparedAssigned(lease,claims,req,attempt,()=>{
      prepared++;
      if (change==='device') inventory=[phone,{...panel,available:false}];
      else if (change==='scope') inventory=[phone];
      else if (change==='deadline') state.time=600;
      else state.policy={...state.policy,[change]:change==='requireAccountUsage'};
      return ()=>({pid:++started});
    }),/Invalid worker budget/);
    assert.equal(prepared,1);
    assert.equal(started,0);
    open();
    const peer=guarded(connections[1],state,()=>[phone]);
    const retry=()=>peer.assign({...job,task:'replacement'},[{...device,id:'alias'}],quota);
    state.policy={allowed:true};
    assert.equal(retry().reason,'exclusive-busy');
    claims.cancel(req);
    const receipt={...measurement,attempt,stopped:true,units:0,micros:0,resetAt:quota.resetAt};
    assert.throws(()=>peer.release(lease,receipt));
    exited=true;
    assert.equal(claims.stopped(req,attempt).state,'cancelled');
    assert.ok(peer.release(lease,receipt));
    assert.equal(peer.release(lease,receipt),false);
    assert.ok(retry().lease);
  });
}

test('a fresh controller retries only committed stops after the cancelling process exits',
  {timeout:20000},async t=>{
    const {execFileSync}=await import('node:child_process');
    const {fixtureSupervisor}=await import('../packages/runtime/src/fixture-supervisor.mjs');
    const {api,open,connections}=setup(t);
    const db=connections[0];
    api.record(job,measurement);
    claimControl(db,device.id).enroll('local');
    const supervisor=fixtureSupervisor();
    const options={target:device.id,controller:'local',generation:1,now:()=>100,
      permitted:()=>true,verifyExit:supervisor.verifyExit,requestStop:supervisor.requestStop};
    const claims=localClaims(db,options);
    const request={task:job.task,command:'tree',target:device.id,requester:'local',
      controller:'local',args:[],artifact:'fixture-tree',expires:60000};
    const {lease}=api.assign(job,[device],quota);
    claims.submit(request);
    claims.approve(request);
    const {attempt}=claims.claim(request);
    assert.ok(api.start(lease,job,device,quota,attempt));
    const digest=db.prepare('SELECT hash FROM local_claim WHERE attempt=?').get(attempt).hash;
    const handle=api.launchAssigned(lease,claims,request,attempt,supervisor.launch);
    try {
      assert.equal(await handle.ready,true);
      assert.deepEqual(claims.retryStops(),[]);
      // Separate process commits cancellation, then exits without notifying the tree.
      execFileSync(process.execPath,['--input-type=module','-e',`
        import {DatabaseSync} from 'node:sqlite';
        import {localClaims} from './packages/runtime/src/local-claim.mjs';
        const db=new DatabaseSync(process.argv[1]);
        const request=JSON.parse(process.argv[2]);
        const claims=localClaims(db,{target:request.target,controller:'local',generation:1});
        if (claims.cancel(request).state!=='cancelling') throw Error('stop not recorded');
        db.close();
      `,db.location(),JSON.stringify(request)],{timeout:10000,windowsHide:true});
      db.close();
      const reopened=open(),next=connections.at(-1);
      const receipt={...measurement,stopped:true,attempt,units:1,micros:0,resetAt:quota.resetAt};
      const detached=localClaims(next,{...options,requestStop:fixtureSupervisor().requestStop});
      assert.deepEqual(detached.retryStops(),[{attempt,requested:false}]);
      assert.throws(()=>reopened.release(lease,receipt));
      assert.equal(supervisor.requestStop('tree',attempt),false);
      assert.equal(supervisor.requestStop('tree',attempt,'incorrect'),false);
      const active=localClaims(next,options);
      assert.deepEqual(active.retryStops(),[{attempt,requested:true}]);
      await handle.closed;
      assert.throws(()=>reopened.release(lease,receipt));
      assert.equal(active.stopped(request,attempt).state,'cancelled');
      assert.deepEqual(active.retryStops(),[]);
      assert.ok(reopened.release(lease,receipt));
      assert.equal(reopened.release(lease,receipt),false);
    } finally {
      // Cleanup is independent of the recovery route under test.
      supervisor.requestStop(request.command,attempt,digest);
      await handle.closed;
    }
  });

test('stop recovery isolates failed notifications and refuses a replaced generation',t=>{
  const {connections}=setup(t);
  const db=connections[0];
  const control=claimControl(db,device.id);
  const first=control.enroll('local');
  const options={target:device.id,controller:'local',generation:1,now:()=>100,permitted:()=>true};
  const notified=[];
  const claims=localClaims(db,{...options,requestStop:(command,attempt,hash)=>{
    notified.push([command,attempt,hash]);
    if (command==='a') throw Error('lost reply');
    return command==='b';
  }});
  const ids=[];
  for (const command of ['a','b','c']) {
    const request={task:command,command,target:device.id,requester:'local',controller:'local',
      artifact:'synthetic',args:[],expires:200};
    claims.submit(request);
    claims.approve(request);
    ids.push(claims.claim(request).attempt);
    if (command!=='c') claims.cancel(request);
  }
  assert.deepEqual(claims.retryStops(),[{attempt:ids[0],requested:false},{attempt:ids[1],requested:true}]);
  assert.deepEqual(notified.map(([key])=>key),['a','b']);
  assert.ok(notified.every(([,id,hash],i)=>id===ids[i] && /^[a-f0-9]{64}$/.test(hash)));
  control.replace(first,'next');
  assert.throws(()=>claims.retryStops(),/claim/);
  assert.equal(notified.length,2);
});

test('model reviews drop withdrawn recommendations before returning the candidate list',t=>{
  const {api,connections,state}=setup(t);
  api.record(job,measurement);
  train(api,'other');
  const db=connections[0];
  for (const change of ['allowed','automatic','paid','usage','device','scope','shorter','extended']) {
    let changed=false;
    const controller=workerBudget(db,{now:()=>state.time,authorize:({model})=>{
      if (model==='other') changed=true;
      const revoked=changed && model===job.model;
      return {allowed:!revoked || change!=='allowed',automatic:!revoked || change!=='automatic',
        paid:!revoked || change!=='paid',requireAccountUsage:revoked && change==='usage'};
    },readExclusive:()=>({
      at:100,until:changed && change==='shorter'?150:changed && change==='extended'?800:400,
      resources:changed && change==='scope'?[panel]:[{...phone,available:!changed || change!=='device'}]
    })});
    const request={...job,mode:'automatic',micros:5};
    const report=controller.reviewModels(request,device,quota,[option('other')]);
    const first=report.models[0];
    if (['shorter','extended'].includes(change)) {
      assert.equal(first.reason,'available');
      assert.equal(first.expires,change==='shorter'?150:400);
    } else {
      assert.deepEqual(first,{model:job.model,reason:'stale'},change);
      assert.ok(api.audit(job.task).some(row=>row.reason==='stale'));
    }
    assert.equal(report.models[1].reason,change==='device'?'exclusive-unavailable':'available');
    assert.equal(db.prepare('SELECT count(*) AS n FROM worker_reservation').get().n,0);
  }
});

test('a replacement controller cannot activate a prior hold even with the same name and a fresh approval',t=>{
  const {api,open,connections}=setup(t);
  api.record(job,measurement);
  const db=connections[0];
  const control=claimControl(db,device.id);
  const first=control.enroll('local');
  const {lease}=api.assign(job,[device],quota);
  assert.ok(lease);
  const next=control.replace(first,'local');
  control.recover(next,()=>true);
  const claims=localClaims(db,{target:device.id,controller:'local',generation:next.generation,
    now:()=>100,elapsed:()=>100,permitted:()=>true,verifyExit:()=>true});
  const request={task:job.task,command:'new',target:device.id,requester:'local',
    controller:'local',args:[],artifact:'fixture',expires:60000};
  claims.submit(request);
  claims.approve(request);
  const {attempt}=claims.claim(request);
  const reopened=open();
  assert.equal(reopened.start(lease,job,device,quota,attempt),false);
  assert.equal(reopened.release(lease),true);
  const fresh=reopened.assign(job,[device],quota);
  assert.ok(fresh.lease);
  assert.equal(reopened.start(fresh.lease,job,device,quota,attempt),true);
});

test('missing enrollment evidence never authorizes a replacement or legacy assignment',t=>{
  const {api,open,connections}=setup(t);
  api.record(job,measurement);
  const db=connections[0];
  const early=api.assign(job,[device],quota);
  const control=claimControl(db,device.id);
  const first=control.enroll('one');
  const next=control.replace(first,'two');
  control.recover(next,()=>true);
  const claims=localClaims(db,{target:device.id,controller:'two',generation:next.generation,
    now:()=>100,elapsed:()=>100,permitted:()=>true,verifyExit:()=>true});
  const request={task:job.task,command:'two',target:device.id,requester:'local',
    controller:'two',args:[],artifact:'fixture',expires:60000};
  claims.submit(request);
  claims.approve(request);
  const {attempt}=claims.claim(request);
  assert.equal(api.start(early.lease,job,device,quota,attempt),false);
  assert.equal(api.release(early.lease),true);
  const legacy=api.assign(job,[device],quota);
  db.prepare('DELETE FROM worker_assignment_control WHERE lease=?').run(legacy.lease);
  const reopened=open();
  assert.equal(reopened.start(legacy.lease,job,device,quota,attempt),false);
  assert.equal(reopened.release(legacy.lease),true);
});

test('a simultaneous tree high-water mark survives reconnect, expiry and settlement exactly once',t=>{
  const {api,open,state}=setup(t);
  api.record(job,measurement);
  const host={...device,total:{...device.total,slots:2}};
  const {lease}=api.reserve(job,host,quota);
  const sample={device:host.id,at:100,parentMiB:95,childrenMiB:85};
  assert.throws(()=>api.observeTree(lease,sample));
  assert.ok(api.start(lease,job,host,quota));
  for (const bad of [{device:'other'},{at:99},{at:101},{attempt:'foreign'},
    {parentMiB:0},{childrenMiB:-1},{childrenMiB:Number.MAX_SAFE_INTEGER}]) {
    assert.throws(()=>api.observeTree(lease,{...sample,...bad}),/budget/);
  }
  assert.deepEqual(api.observeTree(lease,sample),{peakMiB:180,reservedMiB:180});
  const peer=open();
  assert.equal(peer.reserve({...job,task:'peer'},host,quota).reason,'ram');
  state.time=32000;
  assert.deepEqual(peer.observeTree(lease,{...sample,at:32000,parentMiB:140,childrenMiB:10}),
    {peakMiB:180,reservedMiB:180});
  assert.equal(peer.observeTree(lease,{...sample,at:31000,childrenMiB:120}).peakMiB,215);
  assert.equal(api.predict(job).samples,20);
  assert.throws(()=>api.release(lease,{stopped:false}));
  const receipt={...measurement,stopped:true,units:5,micros:0,resetAt:quota.resetAt};
  assert.ok(peer.release(lease,receipt));
  assert.equal(api.release(lease,receipt),false);
  assert.throws(()=>peer.observeTree(lease,sample));
  assert.deepEqual(api.predict(job),{samples:21,p95:150,ram:215,confident:true});
  assert.equal(api.audit(job.task).filter(x=>x.reason==='ram-overrun').length,2);
});

test('growth on another live lease fences an already activated launch on that device',t=>{
  const {api,state,connections,open}=setup(t);
  api.record(job,measurement);
  const host={...device,total:{...device.total,slots:2}};
  const peer=open(),other={...job,task:'peer'};
  const prior=peer.reserve(other,host,quota);
  assert.ok(peer.start(prior.lease,other,host,quota));
  const {lease}=api.assign(job,[host],quota);
  const db=connections[0];
  claimControl(db,device.id).enroll('local');
  const claims=localClaims(db,{target:device.id,controller:'local',generation:1,
    now:()=>state.time,elapsed:()=>state.time,permitted:()=>true,verifyExit:()=>true});
  const request={task:job.task,command:'launch',target:device.id,requester:'local',
    controller:'local',args:[],artifact:'reviewed',expires:60000};
  claims.submit(request);
  claims.approve(request);
  const {attempt}=claims.claim(request);
  assert.ok(api.start(lease,job,host,quota,attempt));
  const sample={device:host.id,at:100,parentMiB:120,childrenMiB:31};
  assert.throws(()=>api.observeTree(lease,{...sample,attempt:'other'}));
  assert.throws(()=>api.observeTree(lease,sample));
  assert.equal(peer.observeTree(prior.lease,sample).reservedMiB,151);
  let launches=0;
  assert.throws(()=>api.launchAssigned(lease,claims,request,attempt,()=>++launches),/budget/);
  assert.equal(launches,0);
});

test('the local supervisor samples only its live pair and retains the largest observed RSS',
  {timeout:30000},async t=>{
    const {fixtureSupervisor}=await import('../packages/runtime/src/fixture-supervisor.mjs');
    const {setTimeout:delay}=await import('node:timers/promises');
    const {api,open,connections,state}=setup(t);
    const db=connections[0];
    api.record(job,measurement);
    const {lease}=api.assign(job,[device],quota);
    const now=()=>state.time;
    const observer=open();
    // A temporarily unavailable ledger must not add zero to history.
    let available=false;
    const budget={observeTree(key,reading) {
      if (!available) throw Error('offline');
      return observer.observeTree(key,reading);
    }};
    const supervisor=fixtureSupervisor({memory:{budget,lease,now,intervalMs:250}});
    claimControl(db,device.id).enroll('local');
    const claims=localClaims(db,{target:device.id,controller:'local',generation:1,
      now,permitted:()=>true,verifyExit:supervisor.verifyExit});
    const request={task:job.task,command:'observe',target:device.id,requester:'local',
      controller:'local',args:[],artifact:'fixture-tree',expires:60000};
    claims.submit(request);
    claims.approve(request);
    const {attempt}=claims.claim(request);
    assert.ok(api.start(lease,job,device,quota,attempt));
    const handle=api.launchAssigned(lease,claims,request,attempt,supervisor.launch);
    let peak;
    try {
      assert.equal(await handle.ready,true);
      assert.deepEqual(await handle.memory.first,{samples:0,missed:1,peakMiB:null,stopped:false});
      available=true;
      for(let i=0;i<160 && handle.memory.status().samples<2;i++) await delay(100);
      const reading=handle.memory.status();
      assert.ok(reading.samples>=2 && reading.peakMiB>1 && !reading.stopped);
      assert.equal(api.predict(job).samples,20);
      peak=reading.peakMiB;
      assert.equal(db.prepare('SELECT peak FROM worker_memory_window WHERE lease=?').get(lease).peak,peak);
    } finally {
      handle.cancel(claims,request);
      await handle.closed;
    }
    const last=handle.memory.status();
    assert.equal(last.stopped,true);
    await delay(300);
    assert.deepEqual(handle.memory.status(),last);
    assert.equal(claims.stopped(request,attempt).state,'cancelled');
    assert.ok(api.release(lease,{attempt,stopped:true,memory:'observed',units:1,micros:0,resetAt:quota.resetAt}));
    assert.equal(api.predict(job).samples,21);
    assert.equal(api.predict(job).ram,Math.max(150,peak));
  });

test('missing telemetry frees capacity, charges once and keeps the affected profile uncertain',t=>{
  const {api,open}=setup(t);
  api.record(job,measurement);
  const different={...job,task:'second',kind:'compile'};
  for(let n=0;n<20;n++) api.record(different,measurement);
  const {lease}=api.reserve(job,device,quota);
  assert.ok(api.start(lease,job,device,quota));
  const receipt={stopped:true,units:90,micros:0,resetAt:quota.resetAt,memory:'unavailable'};
  for(const bad of [{stopped:false},{units:-1},{memory:'observed'},{memory:'other'},
    {memory:undefined},{...measurement},{childrenMiB:0}]) {
    assert.throws(()=>api.release(lease,{...receipt,...bad}),/budget/);
    assert.equal(api.reserve(different,device,quota).reason,'slots');
  }
  assert.ok(api.release(lease,receipt));
  const peer=open();
  assert.equal(peer.release(lease,receipt),false);
  assert.equal(peer.predict(job).samples,20);
  assert.equal(peer.predict(job).confident,false);
  assert.equal(peer.reserve(job,device,quota).reason,'uncertain');
  assert.equal(peer.reserve({...different,units:11},device,quota).reason,'quota');
  const next=peer.reserve(different,device,quota);
  assert.ok(next.lease);
  assert.ok(peer.release(next.lease));
  assert.equal(peer.audit(job.task).filter(r=>r.reason==='memory-unavailable').length,1);
  assert.throws(()=>peer.recoverPeak(lease,{...measurement,attempt:'foreign'}));
  assert.throws(()=>peer.recoverPeak(lease,{parentMiB:0,childrenMiB:0}));
  assert.ok(peer.recoverPeak(lease,{parentMiB:201,childrenMiB:20}));
  assert.equal(api.recoverPeak(lease,measurement),false);
  assert.deepEqual(api.predict(job),{samples:21,p95:150,ram:221,confident:true});
  assert.equal(api.reserve({...job,units:11},device,quota).reason,'quota');
});

test('late memory correction keeps its original position and respects partial peaks',t=>{
  const {api,open}=setup(t);
  api.record(job,measurement);
  const {lease}=api.reserve(job,device,quota);
  assert.ok(api.start(lease,job,device,quota));
  api.observeTree(lease,{at:100,device:device.id,parentMiB:180,childrenMiB:20});
  assert.ok(api.release(lease,{stopped:true,units:1,micros:0,resetAt:quota.resetAt,memory:'unavailable'}));
  api.record(job,{parentMiB:250,childrenMiB:20});
  const peer=open();
  assert.equal(peer.predict(job).confident,false);
  assert.ok(peer.recoverPeak(lease,measurement));
  assert.deepEqual(api.predict(job),{samples:22,p95:200,ram:270,confident:true});
});

test('a clean twenty-run window restores confidence without turning missing results into samples',t=>{
  const {api}=setup(t);
  api.record(job,measurement);
  const {lease}=api.reserve(job,device,quota);
  assert.ok(api.start(lease,job,device,quota));
  assert.ok(api.release(lease,{stopped:true,units:1,micros:0,resetAt:quota.resetAt,memory:'unavailable'}));
  for(let i=0;i<19;i++) api.record(job,measurement);
  assert.equal(api.predict(job).confident,false);
  api.record(job,measurement);
  assert.deepEqual(api.predict(job),{samples:40,p95:150,ram:150,confident:true});
  for(let i=0;i<80;i++) api.record(job,measurement);
  assert.ok(api.recoverPeak(lease,{parentMiB:500,childrenMiB:10}));
  assert.deepEqual(api.predict(job),{samples:100,p95:150,ram:150,confident:true});
});

test('assigned memory gaps require verified exit and the original attempt even after a restart',t=>{
  const {api,open,connections,state}=setup(t);
  api.record(job,measurement);
  const db=connections[0];
  claimControl(db,device.id).enroll('local');
  const claims=localClaims(db,{target:device.id,controller:'local',generation:1,
    now:()=>state.time,elapsed:()=>state.time,permitted:()=>true,verifyExit:()=>true});
  const request={task:job.task,command:'settle',target:device.id,requester:'local',
    controller:'local',args:[],artifact:'reviewed',expires:60000};
  const {lease}=api.assign(job,[device],quota);
  claims.submit(request);
  claims.approve(request);
  const {attempt}=claims.claim(request);
  assert.ok(api.start(lease,job,device,quota,attempt));
  const receipt={attempt,stopped:true,memory:'unavailable',units:1,micros:0,resetAt:quota.resetAt};
  assert.throws(()=>api.release(lease,receipt));
  assert.equal(api.recoverPeak(lease,{attempt,...measurement}),false);
  claims.cancel(request);
  assert.throws(()=>api.release(lease,receipt));
  assert.equal(claims.stopped(request,attempt).state,'cancelled');
  assert.throws(()=>api.release(lease,{...receipt,attempt:'other'}));
  assert.ok(api.release(lease,receipt));
  const reopened=open();
  for (const wrong of [undefined,'other']) {
    assert.throws(()=>reopened.recoverPeak(lease,{attempt:wrong,...measurement}));
  }
  assert.equal(api.predict(job).confident,false);
  assert.ok(reopened.recoverPeak(lease,{attempt,...measurement}));
  assert.equal(api.recoverPeak(lease,{attempt,...measurement}),false);
  assert.equal(api.predict(job).samples,21);
  assert.equal(api.audit(job.task).filter(r=>r.reason==='memory-recovered').length,1);
});

test('model preview shows post-job units and funds only on fresh available quotes',async t=>{
  const {modelReport}=await import('../apps/cli/src/model-report.mjs');
  const {api,state,connections}=setup(t);
  api.record(job,measurement);
  train(api,'paid');
  state.policy={allowed:true,paid:true};
  const review=api.reviewModels(job,device,{...quota,used:90},[option('paid',1,190)]);
  const report=JSON.parse(modelReport(review,true,state.time));
  assert.deepEqual(report.models.map(r=>[r.units,r.remaining,r.funds]),[[10,0,200],[1,99,10]]);
  assert.match(modelReport(review,false,state.time),/after job 99 units remaining .*10 micros remaining/);
  assert.deepEqual(report.alternatives,['paid']);
  const expired=JSON.parse(modelReport(review,true,review.models[0].expires));
  assert.deepEqual(expired.alternatives,[]);
  assert.ok(expired.models.every(row=>!('remaining' in row) && !('funds' in row) && !('units' in row)));
  for (const change of [{remaining:-1},{funds:null},{units:0},{remaining:undefined},{funds:2**53}]) {
    const altered=structuredClone(review);
    Object.assign(altered.models[1],change);
    assert.throws(()=>modelReport(altered,true,state.time),{code:'INVALID_ARGUMENT'});
  }
  assert.equal(connections[0].prepare('SELECT count(*) n FROM worker_reservation').get().n,0);
});

test('an expired account veto cannot uncover a different suggestion in the same review',async()=>{
  const {modelReport}=await import('../apps/cli/src/model-report.mjs');
  const review={task:'a',account:'profile',device:'device',reviewedAt:100,models:[
    {model:'preferred',reason:'quota',micros:0,resetAt:500,expires:400},
    {model:'other',reason:'account-blocked',expires:200},
    {model:'third',reason:'available',micros:0,expires:400}
  ]};
  for (const now of [199,200,201]) {
    const report=JSON.parse(modelReport(review,true,now));
    assert.deepEqual(report.alternatives,[]);
    assert.deepEqual(report.options,['wait','refresh']);
    assert.doesNotMatch(modelReport(review,false,now),/Alternatives requiring/);
  }
});

test('model review distinguishes both shortfalls and identifies the specific near limits',async t=>{
  const {modelReport}=await import('../apps/cli/src/model-report.mjs');
  const {api,state,connections}=setup(t);
  state.policy={allowed:true,paid:true};
  api.record(job,measurement);
  for (const model of ['usage','cost','both','over','room']) train(api,model);
  const review=api.reviewModels({...job,micros:30},device,{...quota,used:95,usedMicros:190},[
    option('usage',90),option('cost',1,180),option('both',90,180),option('over',1,201),option('room',89,179)
  ]);
  const show=now=>JSON.parse(modelReport(review,true,now));
  const result=show(state.time);
  assert.deepEqual(result.models.map(row=>row.nearLimits),[undefined,['usage'],['cost'],['usage','cost'],undefined,undefined]);
  assert.deepEqual(result.models[0].shortfall,{units:5,micros:20});
  assert.deepEqual(result.models[4].shortfall,{units:0,micros:1});
  assert.deepEqual(result.alternatives,['usage','cost','both','room']);
  const text=modelReport(review,false,state.time);
  assert.match(text,/short by 5 units .*short by 20 micros/);
  assert.match(text,/10% or less remaining: usage, cost/);
  assert.ok(show(review.models[0].expires).models.every(row=>!row.nearLimits && !row.shortfall));
  for (const [index,change] of [[0,{shortfall:{units:0,micros:1}}],[1,{nearLimits:['other']}],
    [2,{nearLimits:['cost','cost']}],[4,{shortfall:{units:0,micros:-1}}]]) {
    const invalid=structuredClone(review);
    Object.assign(invalid.models[index],change);
    assert.throws(()=>modelReport(invalid,true,state.time),{code:'INVALID_ARGUMENT'});
  }
  assert.equal(connections[0].prepare('SELECT count(*) n FROM worker_reservation').get().n,0);
});
