import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {createHash,generateKeySync,randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ProjectRegistry} from '../packages/runtime/src/projects.mjs';
import {recallProject} from '../apps/cli/src/project-recall.mjs';
import {alertOutbox} from '../packages/runtime/src/alerts.mjs';
import {Worker} from 'node:worker_threads';
import {once} from 'node:events';
import {claimControl,localClaims} from '../packages/runtime/src/local-claim.mjs';
import {workerBudget} from '../packages/runtime/src/worker-budget.mjs';
import {monitorWorkerPressure} from '../packages/runtime/src/pressure-sample.mjs';
import {checkpointStore,handlePressure} from '../packages/runtime/src/checkpoint.mjs';

const payload={plan:'fixture',conversation:'synthetic notes',gitPatch:'sample diff',completedTools:'checked'};
const transfer=bytes=>{assert.ok(!Buffer.from(bytes).includes(payload.conversation));return bytes;};

function setup(t,elapsed,deferSave=false,checkpointTick,identity={}) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const control={time:100,allowed:true,stopped:false};
  const now=()=>control.time;
  const job={task:identity.taskId??'build',account:'local',model:'fixture',kind:'test',cpu:1,gpu:0,
    inputBytes:0,contextTokens:0,units:1,micros:0};
  const quota={account:'local',model:'fixture',at:100,resetAt:60000,limit:100,used:0,limitMicros:0,usedMicros:0};
  const spec={state:'pending',stage:'execute',attempts:0,tool:'codex',artifact:'original',
    reads:['src'],writes:['src'],account:job.account,model:job.model};
  const budget=workerBudget(db,{now,authorize:({grant})=>({allowed:true,scope:grant.digest}),
    readPlan:()=>({current:true,snapshot:{tasks:[{taskId:job.task}],edges:[]},
      options:{maxRetries:1},specs:new Map([[job.task,spec]])})});
  const peak={parentMiB:10,childrenMiB:0};
  for(let i=0;i<20;i++) budget.record(job,peak);
  const config={realm:identity.realmId??'realm',project:identity.logicalProjectId??'project',key:generateKeySync('aes',{length:256}),
    now,elapsed:checkpointTick,authorize:()=>control.allowed,stopped:()=>control.stopped};
  const store=checkpointStore(db,config);
  const device=id=>({id,at:100,paused:false,total:{ram:100,cpu:10,gpu:0,slots:1},
    used:{ram:0,cpu:0,gpu:0,slots:0},safety:{ram:0,cpu:0,gpu:0,slots:0}});
  function claim(target,artifact) {
    const host=device(target);
    const {lease}=budget.assign(job,[host],quota);
    assert.ok(lease);
    claimControl(db,target).enroll('controller');
    const claims=localClaims(db,{target,controller:'controller',generation:1,
      verifyExit:()=>control.stopped,permitted:()=>true,now,elapsed});
    const request={task:job.task,command:'run-'+target,target,controller:'controller',
      requester:'user',args:[],artifact,expires:9000};
    claims.submit(request);
    claims.approve(request);
    const {attempt}=claims.claim(request);
    assert.ok(budget.start(lease,job,host,quota,attempt));
    return {request,budget,claims,lease,destinationAttempt:attempt};
  }
  const origin=claim('source','original');
  const attempt=origin.destinationAttempt;
  const task={task:job.task,source:'source',target:'target',expires:5000,attempt};
  const sample={at:100,freeDiskMiB:100,swapMiBPerMinute:0,treeMiB:10,level:'critical'};
  const limits={now:100,maxAgeMs:10,minDiskMiB:10,maxSwapMiBPerMinute:10};
  const save=sourceLease=>handlePressure(sample,limits,{store,task,sourceLease,capture:()=>payload}).ticket;
  assert.throws(()=>save('unrelated'));
  const ticket=deferSave ? undefined : save(origin.lease);
  function settleSource() {
    control.stopped=true;
    origin.claims.stopped(origin.request,attempt);
    assert.ok(budget.release(origin.lease,{attempt,...peak,stopped:true,units:1,micros:0,resetAt:quota.resetAt}));
  }
  function handoff(artifact=ticket,settled=false) {
    if (!settled) settleSource();
    spec.artifact=artifact;
    assert.equal(budget.assign(job,[device('target')],quota).reason,'plan-replayed');
    spec.attempts=1;
    return claim('target',artifact);
  }
  return {ticket,store,handoff,settleSource,control,db,config,origin,task,blocked:()=>budget.assign(job,[device('target')],quota)};
}

test('verify ciphertext first and bind restoration to the approved successor at Worker launch',async t=>{
  const {ticket,store,handoff,control,blocked}=setup(t);
  await assert.rejects(store.restore(ticket,'target',{transfer}));
  await assert.rejects(store.prepareAssigned(ticket,'target'));
  await assert.rejects(store.prepareAssigned(ticket,'target',{transfer:bytes=>{bytes[12]^=1;return bytes;}}));
  const staged=await store.prepareAssigned(ticket,'target',{transfer});
  assert.deepEqual(Object.keys(staged),['launch']);
  assert.equal(blocked().reason,'busy');
  const destination=handoff();
  const spawn=(request,attempt,state,grant)=>{
    assert.equal(grant.artifact,ticket);
    assert.equal(grant.attempts,1);
    assert.deepEqual(grant.writes,['src']);
    assert.equal(attempt,destination.destinationAttempt);
    assert.deepEqual(state,payload);
    return new Worker(new URL('./fixtures/recovery-worker.mjs',import.meta.url),{execArgv:[],workerData:state});
  };
  control.allowed=false;
  assert.throws(()=>staged.launch(destination,spawn));
  control.allowed=true;
  assert.throws(()=>staged.launch({...destination,lease:'wrong'},spawn));
  const worker=staged.launch(destination,spawn);
  t.after(()=>worker.terminate());
  const exit=once(worker,'exit');
  const result=once(worker,'message');
  assert.throws(()=>staged.launch(destination,spawn));
  const [{digest,peak}]=await result;
  assert.equal(digest,createHash('sha256').update(JSON.stringify(payload)).digest('hex'));
  assert.deepEqual(await exit,[0]);
  const {budget,lease,claims,request,destinationAttempt}=destination;
  assert.equal(claims.stopped(request,destinationAttempt).state,'finished');
  assert.ok(budget.release(lease,{stopped:true,attempt:destinationAttempt,parentMiB:peak,childrenMiB:0,
    units:1,micros:0,resetAt:60000}));
  await assert.rejects(store.prepareAssigned(ticket,'target',{transfer}));
});

test('a lost spawn response leaves an encrypted backup and no second launch capability',async t=>{
  const {ticket,store,handoff,db,config}=setup(t);
  const prepare=()=>store.prepareAssigned(ticket,'target',{transfer});
  const first=await prepare(),second=await prepare();
  const destination=handoff();
  let count=0;
  const spawn=()=>{count++;throw new Error('unknown exit');};
  assert.throws(()=>first.launch(destination,spawn),/unknown exit/);
  assert.throws(()=>second.launch(destination,spawn));
  assert.equal(count,1);
  assert.equal(db.prepare('SELECT state FROM local_checkpoint').get().state,'saved');
  await assert.rejects(checkpointStore(db,config).prepareAssigned(ticket,'target',{transfer}));
});

test('a pending checkpoint blocks direct launch and an expired stage cannot run',async t=>{
  const {ticket,store,handoff,control}=setup(t);
  const stage=await store.prepareAssigned(ticket,'target',{transfer});
  const dest=handoff();
  let count=0;
  const spawn=()=>{count++;return {};};
  assert.throws(()=>dest.budget.launchAssigned(dest.lease,dest.claims,dest.request,dest.destinationAttempt,spawn));
  control.time=5000;
  assert.throws(()=>stage.launch(dest,spawn));
  assert.equal(count,0);
});

test('pending handoff inspection is scoped, permission checked and exposes no payload',async t=>{
  const {store,db,config,ticket,handoff,control}=setup(t);
  const inspect=()=>store.pendingAssigned('build','target');
  assert.equal(inspect().phase,'verify-source');
  assert.equal(inspect().ticket,ticket);
  assert.ok(!JSON.stringify(inspect()).includes(payload.conversation));
  assert.equal(store.pendingAssigned('build','another'),null);
  assert.equal(store.pendingAssigned('other','target'),null);
  for (const field of ['realm','project']) {
    assert.equal(checkpointStore(db,{...config,[field]:'another'}).pendingAssigned('build','target'),null);
  }
  const denied=checkpointStore(db,{...config,authorize:({action})=>action!=='inspect'});
  assert.throws(()=>denied.pendingAssigned('build','target'));
  const ready=await store.prepareAssigned(ticket,'target',{transfer});
  const destination=handoff();
  assert.equal(inspect().phase,'source-settled');
  assert.throws(()=>ready.launch(destination,()=>{throw Error('lost response');}),/lost response/);
  const recovered=checkpointStore(db,config).pendingAssigned('build','target');
  assert.equal(recovered.phase,'verify-successor');
  assert.equal(recovered.destinationAttempt,destination.destinationAttempt);
  await assert.rejects(store.prepareAssigned(recovered.ticket,'target',{transfer}));
  control.time=5000;
  assert.throws(inspect);
});

test('a fresh controller resumes from the completed step only after observed process exit',async t=>{
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {spawnSync}=await import('node:child_process');
  const {fileURLToPath}=await import('node:url');
  const root=mkdtempSync(join(tmpdir(),'assigned-recovery-'));
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:5}));
  const script=fileURLToPath(new URL('./fixtures/checkpoint-restart.mjs',import.meta.url));
  const key=generateKeySync('aes',{length:256}).export().toString('base64');
  const run=(mode,exited)=>spawnSync(process.execPath,[script,join(root,'state.sqlite'),mode],
    {input:JSON.stringify({key,exited}),encoding:'utf8',timeout:process.platform==='win32'?30000:10000,windowsHide:true});
  const source=run('source');
  assert.ifError(source.error);
  assert.equal(source.status,51,source.stderr);
  const attempt=source.stdout;
  assert.match(attempt,/^[0-9a-f-]{36}$/);
  const stale=run('resume','00000000-0000-4000-8000-000000000000');
  assert.ifError(stale.error);
  assert.equal(stale.status,52,stale.stderr);
  assert.equal(stale.stdout,'');
  const resumed=run('resume',attempt);
  assert.ifError(resumed.error);
  assert.equal(resumed.status,0,resumed.stderr);
  assert.deepEqual(JSON.parse(resumed.stdout),{start:5,cursor:10,total:55});
  const replay=run('resume',attempt);
  assert.ifError(replay.error);
  assert.equal(replay.status,0,replay.stderr);
  assert.equal(replay.stdout,'no pending handoff');
});

test('preparation aborts a stalled transport at checkpoint expiry and preserves ciphertext',async t=>{
  let tick=0;
  const {ticket,store,control,db}=setup(t,undefined,false,()=>tick);
  tick=300; // Elapsed since save while the simulated wall clock stalled.
  t.mock.timers.enable({apis:['setTimeout']});
  const read=()=>db.prepare('SELECT state,body FROM local_checkpoint WHERE ticket=?').get(ticket);
  const before=read();
  let signal;
  const pending=store.prepareAssigned(ticket,'target',{timeoutMs:30000,transfer:(_,abort)=>{
    signal=abort;
    return new Promise(()=>{});
  }});
  const rejected=assert.rejects(pending,/cancelled/);
  t.mock.timers.tick(4599);
  assert.equal(signal.aborted,false);
  control.time=5000;
  t.mock.timers.tick(1);
  const atExpiry=signal.aborted;
  t.mock.timers.tick(30000);
  await rejected;
  assert.equal(atExpiry,true);
  assert.deepEqual(read(),before);
});

test('a delayed preparation cannot report ready after another controller pins a successor',async t=>{
  const {ticket,store,db,config,handoff}=setup(t);
  const delayed=Promise.withResolvers();
  const pending=store.prepareAssigned(ticket,'target',{transfer:async bytes=>{
    await delayed.promise;
    return bytes;
  }});
  const other=checkpointStore(db,config);
  const stage=await other.prepareAssigned(ticket,'target',{transfer});
  const dest=handoff();
  assert.throws(()=>stage.launch(dest,()=>{throw new Error('reply lost');}),/reply lost/);
  delayed.resolve();
  await assert.rejects(pending);
  assert.equal(store.pendingAssigned('build','target').phase,'verify-successor');
});

test('a prepared successor refuses a backwards clock before pinning or during final admission',async t=>{
  for (const phase of ['before-pin','after-pin','exit-check']) {
    const {db,config,control,ticket,handoff}=setup(t);
    const times=phase==='after-pin'?[200,180]:[190,190];
    const store=checkpointStore(db,{...config,
      now:()=>control.time,
      authorize:({action})=>{
        if (action==='restore') control.time=times.shift();
        return control.allowed;
      },
      stopped:()=>{
        if (phase==='exit-check') control.time=5000;
        return control.stopped;
      }});
    control.time=phase==='before-pin'?200:150;
    const stage=await store.prepareAssigned(ticket,'target',{transfer});
    control.time=150;
    const dest=handoff();
    let launches=0;
    assert.throws(()=>stage.launch(dest,()=>{launches++;return {};}),/Checkpoint unavailable/);
    assert.equal(launches,0);
    const row=db.prepare('SELECT state,destinationAttempt FROM local_checkpoint JOIN checkpoint_assignment USING(ticket)').get();
    assert.equal(row.state,'saved');
    assert.equal(row.destinationAttempt,phase==='after-pin'?dest.destinationAttempt:null);
    if (phase==='exit-check') {
      control.time=200;
      await assert.rejects(checkpointStore(db,config).prepareAssigned(ticket,'target',{transfer}));
    }
  }
});

test('late source receipts cannot settle the live successor or unlock a second launch',async t=>{
  const {ticket,store,origin,handoff,blocked}=setup(t);
  const first=await store.prepareAssigned(ticket,'target',{transfer});
  const second=await store.prepareAssigned(ticket,'target',{transfer});
  const dest=handoff();
  let launches=0;
  const spawn=()=>{launches++;return {};};
  first.launch(dest,spawn);
  const receipt={attempt:origin.destinationAttempt,parentMiB:10,childrenMiB:0,stopped:true,
    units:1,micros:0,resetAt:60000};
  assert.equal(origin.claims.stopped(origin.request,receipt.attempt).state,'finished');
  assert.equal(origin.budget.release(origin.lease,receipt),false);
  assert.equal(dest.claims.stopped(dest.request,receipt.attempt).state,'claimed');
  assert.throws(()=>dest.budget.release(dest.lease,receipt));
  assert.equal(blocked().reason,'busy');
  assert.throws(()=>second.launch(dest,spawn));
  assert.equal(launches,1);
});

test('a newer preparation fences both stale transfers and an earlier stage before pinning',async t=>{
  const {store,config,control,db,ticket,handoff}=setup(t);
  const stage=await store.prepareAssigned(ticket,'target',{transfer});
  control.time=200;
  const reopened=checkpointStore(db,config);
  const current=await reopened.prepareAssigned(ticket,'target',{transfer});
  control.time=150;
  let sends=0,launches=0;
  await assert.rejects(store.prepareAssigned(ticket,'target',{transfer:bytes=>{sends++;return bytes;}}));
  assert.equal(sends,0);
  const dest=handoff();
  const spawn=()=>({pid:++launches});
  assert.throws(()=>stage.launch(dest,spawn));
  assert.equal(launches,0);
  control.time=200;
  assert.equal(reopened.pendingAssigned('build','target').phase,'source-settled');
  assert.equal(current.launch(dest,spawn).pid,1);
});

test('a successor cannot start if its claim expires while validating restored state',async t=>{
  let checks=0,starts=0,tick=0;
  const {db,config,ticket,handoff}=setup(t,()=>tick);
  const store=checkpointStore(db,{...config,authorize:({action})=>{
    if (action==='restore' && ++checks===2) tick=8900;
    return true;
  }});
  const stage=await store.prepareAssigned(ticket,'target',{transfer});
  const dest=handoff();
  const launch=()=>stage.launch(dest,()=>({pid:++starts}));
  assert.throws(launch,/conflicting/);
  assert.equal(checks,2);
  assert.equal(starts,0);
  assert.equal(store.pendingAssigned('build','target').phase,'verify-successor');
  assert.throws(launch);
  assert.equal(starts,0);
});

const monitorLimits={maxAgeMs:5000,minDiskMiB:50,maxSwapMiBPerMinute:100};
const windows=(free,freeDiskMiB=100)=>({platform:'win32',freeDiskMiB,
  stdout:`1000,${free},2048,1024,512,10`});

test('monitor saves an assigned checkpoint on the first critical poll and resumes once',async t=>{
  const {task,store,control,origin,handoff,blocked}=setup(t,undefined,true);
  const stop=new AbortController();
  let receipt;
  const now=()=>control.time;
  await monitorWorkerPressure({id:task.source,budget:origin.budget,limits:monitorLimits,intervalMs:1000,
    now,signal:stop.signal,read:()=>windows(40),tree:()=>({at:now(),treeMiB:10}),
    assignments:()=>[{store,task,sourceLease:origin.lease,capture:()=>payload}],
    report:event=>{receipt=event;stop.abort();}});
  assert.equal(receipt.sample.level,'critical');
  assert.equal(receipt.sample.observation.swapMiBPerMinute,null);
  assert.equal(receipt.results[0].reused,false);
  assert.ok(!JSON.stringify(receipt).includes(payload.conversation));
  const {ticket}=receipt.results[0];
  const staged=await store.prepareAssigned(ticket,'target',{transfer});
  assert.equal(blocked().reason,'busy');
  const destination=handoff(ticket);
  let calls=0;
  const spawn=(_request,_attempt,state)=>{assert.deepEqual(state,payload);return {pid:++calls};};
  assert.equal(staged.launch(destination,spawn).pid,1);
  assert.throws(()=>staged.launch(destination,spawn));
  assert.equal(calls,1);
});

test('a stalled spill cannot delay a critical save or cause repeated capture', {timeout:12000},async t=>{
  const {task,store,control,origin}=setup(t,undefined,true);
  const stop=new AbortController();
  t.after(()=>stop.abort());
  const now=()=>control.time;
  let captures=0,transport;
  const events=[];
  await monitorWorkerPressure({id:task.source,budget:origin.budget,limits:monitorLimits,intervalMs:1000,
    now,signal:stop.signal,tree:()=>({at:now(),treeMiB:10}),
    read:()=>windows([400,80,40,40][events.length]),
    spill:{idleMs:5,replicas:['remote']},
    cache:{spill:({signal})=>{transport=signal;return new Promise(()=>{});}},
    assignments:()=>[{store,task,sourceLease:origin.lease,capture:()=>{captures++;return payload;}}],
    report:event=>{events.push(event);control.time+=1000;if(events.length===4) stop.abort();}});
  assert.deepEqual(events.map(e=>e.sample.level),['unknown','warning','critical','critical']);
  assert.ok(events[2].spilling);
  assert.equal(captures,1);
  assert.ok(transport.aborted);
  assert.ok(events[2].results[0].ticket);
  assert.deepEqual(events[3].results,[{ticket:events[2].results[0].ticket,reused:true}]);
});

test('monitor rejects low disk and foreign assignments without capturing any content',async t=>{
  const {task,store,control,origin}=setup(t,undefined,true);
  for (const disk of [10,100]) {
    const stop=new AbortController();
    let receipt,calls=0;
    await monitorWorkerPressure({id:task.source,budget:origin.budget,limits:monitorLimits,intervalMs:1000,
      now:()=>control.time,signal:stop.signal,read:()=>windows(40,disk),tree:()=>({at:control.time,treeMiB:10}),
      assignments:()=>[{store,task:{...task,source:'other'},sourceLease:origin.lease,capture:()=>{calls++;return payload;}}],
      report:event=>{receipt=event;stop.abort();}});
    assert.equal(calls,0);
    assert.equal(receipt.blocked ?? receipt.results[0].blocked,disk===10?'insufficient-disk':'assignment');
    control.time++;
  }
});

test('assigned capture checks permission and ownership before collecting and again at commit',t=>{
  const {store,task,origin,control}=setup(t,undefined,true);
  let calls=0;
  const capture=()=>{calls++;return payload;};
  const save=(sourceLease,fn=capture)=>handlePressure(
    {level:'critical',at:100,treeMiB:10,swapMiBPerMinute:null,freeDiskMiB:100},
    {...monitorLimits,now:100},{store,task,sourceLease,capture:fn});
  assert.throws(()=>save('wrong'));
  control.allowed=false;
  assert.throws(()=>save(origin.lease));
  assert.equal(calls,0);
  control.allowed=true;
  assert.throws(()=>save(origin.lease,()=>{control.allowed=false;return capture();}));
  control.allowed=true;
  assert.equal(store.pendingAssigned(task.task,task.target),null);
  assert.equal(calls,1);
  assert.ok(save(origin.lease).ticket);
});

test('a plain save cannot hide an expired worker handoff while a successor owns the task',t=>{
  const {store,task,handoff,control,ticket,db}=setup(t);
  const dest=handoff();
  control.time=task.expires;
  assert.throws(()=>store.save({...task,attempt:'unrelated',expires:8000},payload));
  assert.equal(db.prepare('SELECT state FROM local_checkpoint WHERE ticket=?').get(ticket).state,'saved');
  assert.throws(()=>store.retireAssigned(ticket,task.target));
  let launches=0;
  assert.throws(()=>dest.budget.launchAssigned(dest.lease,dest.claims,dest.request,
    dest.destinationAttempt,()=>{launches++;return {};}));
  assert.equal(launches,0);
});

test('only an expired settled handoff can retire, and the old artifact cannot run',async t=>{
  for (const reuse of [true,false]) {
    let tick=0;
    const {store,db,config,task,control,ticket,settleSource,handoff}=setup(t,undefined,false,()=>tick);
    const retire=()=>store.retireAssigned(ticket,task.target);
    const read=()=>db.prepare('SELECT body,state FROM local_checkpoint WHERE ticket=?').get(ticket);
    const before=read();
    assert.throws(retire);
    settleSource();
    assert.throws(retire);
    tick=4900;
    assert.throws(()=>store.retireAssigned(ticket,'other'));
    const denied=checkpointStore(db,{...config,authorize:({action})=>action!=='retire'});
    assert.throws(()=>denied.retireAssigned(ticket,task.target));
    control.stopped=false;
    assert.throws(retire);
    control.stopped=true;
    assert.deepEqual(read(),before);
    assert.equal(retire(),true);
    assert.deepEqual(read(),{...before,state:'expired',__proto__:null});
    assert.throws(retire);
    assert.equal(store.pendingAssigned(task.task,task.target),null);
    await assert.rejects(store.prepareAssigned(ticket,task.target,{transfer}));
    const dest=handoff(reuse?ticket:'fresh-input',true);
    let launches=0;
    const launch=()=>dest.budget.launchAssigned(dest.lease,dest.claims,dest.request,
      dest.destinationAttempt,()=>({pid:++launches}));
    if (reuse) assert.throws(launch);
    else assert.equal(launch().pid,1);
    assert.equal(launches,reuse?0:1);
  }
});

test('retirement cannot clear a pinned successor even after settlement',async t=>{
  const {store,ticket,handoff,control,task,db}=setup(t);
  const stage=await store.prepareAssigned(ticket,task.target,{transfer});
  const dest=handoff();
  assert.throws(()=>stage.launch(dest,()=>{throw Error('lost reply');}),/lost reply/);
  const attempt=dest.destinationAttempt;
  dest.claims.stopped(dest.request,attempt);
  assert.ok(dest.budget.release(dest.lease,{attempt,stopped:true,parentMiB:10,childrenMiB:0,
    units:1,micros:0,resetAt:db.prepare('SELECT resetAt FROM worker_reservation WHERE lease=?').get(dest.lease).resetAt}));
  control.time=task.expires;
  assert.throws(()=>store.retireAssigned(ticket,task.target));
  assert.equal(db.prepare('SELECT state FROM local_checkpoint WHERE ticket=?').get(ticket).state,'saved');
});

test('a lost Worker response still shortens the handoff window while the source owns the task',async t=>{
  let tick=100;
  const {ticket,store,control,db,config,task,blocked}=setup(t,undefined,false,()=>tick);
  await assert.rejects(store.prepareAssigned(ticket,'target',{transfer:()=>{
    control.time=task.expires-50;
    throw new Error('connection lost');
  }}),/connection lost/);
  // Wall time stalls, but the remaining 50 ms elapse before reconnection.
  tick+=50;
  const next=checkpointStore(db,config);
  let sends=0;
  await assert.rejects(next.prepareAssigned(ticket,'target',{transfer:bytes=>{sends++;return bytes;}}));
  assert.equal(sends,0);
  assert.equal(blocked().reason,'busy');
  assert.equal(db.prepare('SELECT destinationAttempt FROM checkpoint_assignment WHERE ticket=?').get(ticket).destinationAttempt,null);
  assert.equal(db.prepare('SELECT state FROM local_checkpoint WHERE ticket=?').get(ticket).state,'saved');
});

test('rotated source cannot capture or commit assigned state',t=>{
  const {db,store,origin,task}=setup(t,undefined,true);
  const control=claimControl(db,task.source);
  let captures=0;
  assert.throws(()=>store.captureAssigned(task,()=>{
    captures++;
    control.replace(control.current(),'controller');
    return payload;
  },origin.lease));
  assert.throws(()=>store.captureAssigned(task,()=>{captures++;return payload;},origin.lease));
  assert.throws(()=>store.saveAssigned(task,payload,origin.lease));
  assert.equal(captures,1);
  assert.equal(db.prepare('SELECT count(*) n FROM local_checkpoint').get().n,0);
});

for (const cause of ['rotation','boot change']) {
  test('destination '+cause+' before launch leaves the checkpoint unpinned',async t=>{
    const {db,store,ticket,task,handoff}=setup(t);
    const stage=await store.prepareAssigned(ticket,task.target,{transfer});
    const dest=handoff();
    const control=claimControl(db,task.target);
    if (cause==='rotation') control.replace(control.current(),'controller');
    else db.prepare("UPDATE local_control_boot SET digest='previous' WHERE target=?").run(task.target);
    let starts=0;
    assert.throws(()=>stage.launch(dest,()=>({pid:++starts})));
    assert.equal(starts,0);
    const pending=store.pendingAssigned(task.task,task.target);
    assert.equal(pending.phase,'source-settled');
    assert.equal(pending.destinationAttempt,null);
  });
}

import {fork} from 'node:child_process';
import {statusCertificates} from './fixtures/status-certificates.mjs';
import {checkpointClient} from '../packages/runtime/src/checkpoint-transport.mjs';

test('assigned recovery survives separate TLS peer faults without starting a second attempt',{timeout:25000},async t=>{
  const {store,task,handoff,origin}=setup(t,undefined,true,()=>100);
  const large={...payload,gitPatch:'synthetic-diff'.repeat(18000)};
  const ticket=store.saveAssigned(task,large,origin.lease);
  const certs=statusCertificates();
  const peer=fork(new URL('./fixtures/checkpoint-peer.mjs',import.meta.url),[],{
    serialization:'advanced',execArgv:[],stdio:['ignore','ignore','inherit','ipc']});
  t.after(async ()=>{
    if (peer.exitCode!==null || peer.signalCode!==null) return;
    const exit=once(peer,'exit');
    peer.kill();
    await exit;
  });
  const next=async ()=> (await once(peer,'message',{signal:t.signal}))[0];
  const configure=async mode=>{
    peer.send({mode});
    const reply=await next();
    assert.equal(reply.ready,mode);
    return reply.count;
  };
  peer.send({credentials:certs.server,fingerprint:certs.client.fingerprint,ticket});
  const {port}=await next();
  const client=options=>checkpointClient({credentials:certs.client,host:'127.0.0.1',port,
    target:task.target,serverFingerprint:certs.server.fingerprint,
    authorize:scope=>scope.ticket===ticket,...options});
  const prepare=(options={},limits={})=>store.prepareAssigned(ticket,task.target,{transfer:client(options),...limits});
  assert.equal(await configure('ok'),0);
  for (const change of [{credentials:certs.other},{serverFingerprint:'0'.repeat(64)},
      {target:'wrong'},{authorize:()=>false}]) await assert.rejects(prepare(change));
  assert.equal(await configure('disconnect'),0);
  await assert.rejects(prepare());
  for (const mode of ['withdraw','corrupt']) {
    await configure(mode);
    await assert.rejects(prepare());
  }
  await configure('stall');
  const stop=new AbortController();
  const pending=assert.rejects(prepare({},{signal:stop.signal}),/cancelled/);
  assert.equal((await next()).waiting,true);
  assert.equal(store.pendingAssigned(task.task,task.target).phase,'verify-source');
  const closed=next();
  stop.abort();
  await pending;
  assert.equal((await closed).aborted,true);
  const timed=assert.rejects(prepare({},{timeoutMs:1000}),/cancelled/);
  assert.equal((await next()).waiting,true);
  const expired=next();
  await timed;
  assert.equal((await expired).aborted,true);
  assert.equal(await configure('ok'),5);
  const stage=await prepare();
  const dest=handoff(ticket);
  let starts=0;
  const spawn=(_request,_attempt,state)=>{
    assert.deepEqual(state,large);
    return {pid:++starts};
  };
  assert.equal(stage.launch(dest,spawn).pid,1);
  assert.throws(()=>stage.launch(dest,spawn));
  await assert.rejects(prepare());
  assert.equal(starts,1);
});

test('a new receiver restores a persisted TLS replica with a read-only grant and no source upload',{timeout:25000},async t=>{
  const {ticket,store,task,handoff,db}=setup(t,undefined,false,()=>100);
  const certs=statusCertificates();
  const dir=mkdtempSync(join(tmpdir(),'replica-'));
  const path=join(dir,'sealed.sqlite');
  const pin=store.replicaPin(ticket,task.target);
  let peer;
  async function stop() {
    if (!peer || peer.exitCode!==null || peer.signalCode!==null) return;
    const exit=once(peer,'exit');
    peer.kill('SIGKILL');
    await exit;
  }
  t.after(async ()=>{await stop();rmSync(dir,{recursive:true,force:true});});
  async function receiver(action,time=100) {
    await stop();
    peer=fork(new URL('./fixtures/checkpoint-peer.mjs',import.meta.url),[],{
      serialization:'advanced',execArgv:[],stdio:['ignore','ignore','inherit','ipc']});
    peer.send({credentials:certs.server,fingerprint:certs.client.fingerprint,ticket,pin,path,time,action});
    const [{port}]=await once(peer,'message',{signal:t.signal});
    return operation=>store.prepareAssigned(ticket,task.target,{transfer:checkpointClient({
      credentials:certs.client,host:'127.0.0.1',port,action:operation,target:task.target,
      serverFingerprint:certs.server.fingerprint,authorize:scope=>scope.ticket===ticket})});
  }
  const first=await receiver('stage');
  await assert.rejects(first('read'));
  await first('stage');
  await first('stage');
  await stop();
  const file=new DatabaseSync(path,{readOnly:true});
  try {
    const rows=file.prepare('SELECT body FROM replica_body').all();
    assert.equal(rows.length,1);
    assert.equal(Buffer.from(rows[0].body).includes(payload.conversation),false);
  } finally { file.close(); }
  // Simulate loss of the source ciphertext while retaining the authority.
  db.prepare('UPDATE local_checkpoint SET body=zeroblob(28) WHERE ticket=?').run(ticket);
  const revoked=await receiver('none');
  await assert.rejects(revoked('read'));
  const second=await receiver('read');
  await assert.rejects(second('stage'));
  const stage=await second('read');
  const dest=handoff();
  assert.equal(stage.launch(dest,(_request,_attempt,state)=>{
    assert.deepEqual(state,payload);
    return {pid:1};
  }).pid,1);
  assert.throws(()=>store.replicaPin(ticket,task.target));
});

test('recalled evidence survives critical pressure, a dropped transfer and an offline requester',async t=>{
  const root=mkdtempSync(join(tmpdir(),'organis-continuity-'));
  const folder=join(root,'checkout');
  mkdirSync(folder);
  const registry=new ProjectRegistry(join(root,'state'));
  let inboxDb;
  t.after(()=>{
    if (inboxDb?.isOpen) inboxDb.close();
    registry.close();
    rmSync(root,{recursive:true,force:true});
  });
  const {id}=await registry.addProject(folder);
  const {realmId,logicalProjectId}=await registry.bindCheckout(id,randomUUID());
  const {taskId}=await registry.projectTasks(id,'create',['Recovery check']);
  const record=async (decision,result)=>{
    const eventId=randomUUID();
    await registry.projectTasks(id,'record',[taskId,{eventId,status:'interrupted',
      goal:'Reconnect fixture',decision,rationale:'Review saved evidence',files:['fixture.js'],
      verification:{command:'PRIVATE_COMMAND',result},unresolved:['Check result'],next:['PRIVATE_STEP'],
      commit:'a'.repeat(40),changes:'clean'}]);
    return eventId;
  };
  const failed=await record('Retry connection','fail');
  await record('Await review','pass');
  const summary=await registry.projectTasks(id,'summary',[taskId]);
  assert.equal(summary.count,2);
  const [hit]=await recallProject(registry,id,taskId,{automatic:true,latestFailure:true,
    query:'Reconnect',byteBudget:2048});
  assert.equal(hit.eventId,failed);
  assert.equal(hit.reason.superseded,true);
  const snapshot={plan:summary.latest.decision,conversation:JSON.stringify(hit),
    gitPatch:'',completedTools:failed};
  assert.doesNotMatch(snapshot.conversation,/PRIVATE_COMMAND|PRIVATE_STEP/);

  // Keep claim and checkpoint time independent of slow host I/O. Expiry
  // has separate coverage. This scenario advances only on transfer events.
  let tick=100;
  const elapsed=()=>tick;
  const {origin,task,store,handoff,blocked}=setup(t,elapsed,true,elapsed,
    {realmId,logicalProjectId,taskId});
  const {ticket}=handlePressure({level:'critical',at:100,treeMiB:10,
    swapMiBPerMinute:null,freeDiskMiB:100},{...monitorLimits,now:100},
    {store,task,sourceLease:origin.lease,capture:()=>snapshot});
  await assert.rejects(store.prepareAssigned(ticket,'target',{transfer:async()=>{throw new Error('offline');}}));
  assert.equal(blocked().reason,'busy');
  tick+=100;
  const staged=await store.prepareAssigned(ticket,'target',{transfer:bytes=>{
    assert.equal(Buffer.from(bytes).includes('Retry connection'),false);
    return bytes;
  }});
  const destination=handoff(ticket);
  const {destinationAttempt,claims,request,budget,lease}=destination;
  const ids={runId:randomUUID(),attemptId:destinationAttempt};
  const deviceId=randomUUID();
  let allowed=true;
  const connect=()=>{
    inboxDb=new DatabaseSync(join(root,'requester.sqlite'));
    return alertOutbox(inboxDb,{realmId,logicalProjectId,deviceId,now:()=>100,authorize:()=>allowed});
  };
  const requester=connect();
  requester.watch(ids,500);
  requester.ingest({...ids,sequence:1,state:'running'});
  inboxDb.close();
  let launches=0;
  const spawn=(_,attempt,state)=>{
    launches++;
    assert.equal(attempt,ids.attemptId);
    assert.deepEqual(state,snapshot);
    return new Worker(new URL('./fixtures/continuity-reader.mjs',import.meta.url),{
      execArgv:[],workerData:{file:join(root,'state','projects.sqlite'),scope:{realmId,logicalProjectId},taskId,state}
    });
  };
  tick+=100;
  const worker=staged.launch(destination,spawn);
  t.after(()=>worker.terminate());
  const exit=once(worker,'exit');
  const result=once(worker,'message');
  assert.throws(()=>staged.launch(destination,spawn));
  assert.equal(launches,1);
  const [[{digest,peak,verifiedEvent}],exitCode]=await Promise.all([result,exit]);
  assert.equal(verifiedEvent,failed);
  assert.equal(digest,createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'));
  assert.deepEqual(exitCode,[0]);
  assert.equal(claims.stopped(request,destinationAttempt).state,'finished');
  assert.ok(budget.release(lease,{stopped:true,attempt:destinationAttempt,parentMiB:peak,
    childrenMiB:0,units:1,micros:0,resetAt:60000}));

  const reconnected=connect();
  await assert.rejects(reconnected.repair(ids,2,async()=>{throw new Error('offline');}));
  assert.equal(reconnected.status(ids).state,'unconfirmed');
  inboxDb.close();
  const restored=connect();
  const completion={...ids,sequence:2,state:'completed'};
  // A late answer from the old attempt cannot fill the successor's gap.
  await assert.rejects(restored.resumeRepairs(async()=>[{...completion,attemptId:task.attempt}]));
  assert.equal(restored.status(ids).state,'unconfirmed');
  assert.deepEqual(restored.pending(),[]);
  assert.equal(await restored.resumeRepairs(async page=>{
    assert.deepEqual([page.attemptId,page.runId,page.from,page.to],[destinationAttempt,ids.runId,2,2]);
    return [completion];
  }),1);
  assert.equal(restored.ingest(completion),false);
  const [notice]=restored.pending();
  assert.deepEqual(restored.pending(),[{ticket:notice.ticket,title:'Organis',body:'Open Organis to view an update.'}]);
  allowed=false;
  assert.throws(()=>restored.openInApp(notice.ticket),{code:'SCOPE_DENIED'});
  allowed=true;
  assert.deepEqual(restored.openInApp(notice.ticket),completion);
  assert.equal(restored.acknowledge(notice.ticket),true);
  assert.deepEqual(restored.pending(),[]);
});
