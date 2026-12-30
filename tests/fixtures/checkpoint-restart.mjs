// Standalone synthetic controller. The test supervisor passes a disposable
// key and observed exit identity over stdin. No key or ticket file is used.
import assert from 'node:assert/strict';
import {readFileSync,writeSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createSecretKey,randomUUID} from 'node:crypto';
import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads';
import {once} from 'node:events';
import {claimControl,localClaims} from '../../packages/runtime/src/local-claim.mjs';
import {workerBudget} from '../../packages/runtime/src/worker-budget.mjs';
import {ProjectRegistry} from '../../packages/runtime/src/projects.mjs';
import {checkpointStore,handlePressure} from '../../packages/runtime/src/checkpoint.mjs';

// The controller supplies a trusted local binding independently of the
// encrypted ticket. Neither a path nor a command comes from saved prose.
async function memory(link,operation,args=[]) {
  const registry=new ProjectRegistry(link.state);
  try {
    if (operation==='evidence') {
      return await registry.resumeEvidence(link.id,{...link,eventId:args[0],assignee:'second'});
    }
    const {binding}=await registry.projectTasks(link.id);
    for (const field of ['realmId','logicalProjectId','checkoutId']) {
      assert.equal(binding[field],link[field]);
    }
    return await registry.projectTasks(link.id,operation,[link.taskId,...args]);
  } finally { registry.close(); }
}

if (!isMainThread) {
  const {state,link}=workerData;
  let cursor=0,total=0;
  if (state && link) {
    const reference=JSON.parse(state.completedTools);
    assert.equal(reference.taskId,link.taskId);
    assert.equal(reference.eventId,link.eventId);
    const note=await memory(link,'evidence',[reference.eventId]);
    assert.equal(note.eventId,reference.eventId);
    assert.equal(note.commit,link.commit);
    const partial=JSON.parse(note.decision);
    assert.deepEqual(partial,{start:1,cursor:4,total:10});
    ({cursor,total}=partial);
  } else if (state) {
    ({cursor,total}=JSON.parse(state.completedTools));
  }
  const end=state?10:4;
  let sum=total;
  for (let i=cursor+1;i<=end;i++) sum+=i;
  parentPort.postMessage({start:cursor+1,cursor:end,total:sum});
  if (!state) setInterval(()=>{},1000);
} else {
  const {key,exited,link}=JSON.parse(readFileSync(0,'utf8'));
  const db=new DatabaseSync(process.argv[2]);
  const now=()=>100;
  const job={task:link?.taskId??'sum',account:'local',model:'fixture',kind:'test',cpu:1,gpu:0,
    inputBytes:0,contextTokens:0,units:1,micros:0};
  const quota={account:'local',model:'fixture',at:100,resetAt:60000,limit:100,used:0,limitMicros:0,usedMicros:0};
  const budget=workerBudget(db,{now,authorize:()=>({allowed:true})});
  const store=checkpointStore(db,{realm:link?.realmId??'test',project:link?.logicalProjectId??'fixture',now,
    key:createSecretKey(Buffer.from(key,'base64')),authorize:()=>true,
    stopped:row=>row.attempt===exited && row.source==='first'});
  const peak={parentMiB:10,childrenMiB:0};
  const stopped=new Set(exited?[exited]:[]);
  const claimsFor=target=>localClaims(db,{target,controller:'controller',generation:1,
    permitted:()=>true,verifyExit:(_request,attempt)=>stopped.has(attempt),now});
  const requestFor=(target,artifact)=>({task:job.task,command:'run-'+target,target,controller:'controller',
    requester:'fixture',args:[],artifact,expires:9000});
  function acquire(target,artifact) {
    const device={id:target,at:100,paused:false,total:{ram:100,cpu:10,gpu:0,slots:1},
      used:{ram:0,cpu:0,gpu:0,slots:0},safety:{ram:0,cpu:0,gpu:0,slots:0}};
    const {lease}=budget.assign(job,[device],quota);
    assert.ok(lease);
    claimControl(db,target).enroll('controller');
    const claims=claimsFor(target),request=requestFor(target,artifact);
    claims.submit(request);
    claims.approve(request);
    const {attempt}=claims.claim(request);
    assert.ok(budget.start(lease,job,device,quota,attempt));
    return {budget,lease,claims,request,destinationAttempt:attempt};
  }
  function settle(lease,attempt,claims,request) {
    assert.equal(claims.stopped(request,attempt).state,'finished');
    assert.ok(budget.release(lease,{attempt,...peak,stopped:true,units:1,micros:0,resetAt:quota.resetAt}));
  }
  const spawn=state=>new Worker(new URL(import.meta.url),{workerData:{state,link},execArgv:[]});
  if (process.argv[3]==='source') {
    for (let i=0;i<20;i++) budget.record(job,peak);
    const {lease,claims,request,destinationAttempt:attempt}=acquire('first','original');
    const worker=budget.launchAssigned(lease,claims,request,attempt,()=>spawn(null));
    const [partial]=await once(worker,'message');
    assert.deepEqual(partial,{start:1,cursor:4,total:10});
    let completedTools=JSON.stringify(partial);
    if (link) {
      const eventId=link.eventId;
      await memory(link,'record',[{eventId,status:'reassigned',assignee:'second',
        goal:'sum through ten',decision:completedTools,rationale:'SOURCE_ONLY_EVIDENCE',
        verification:{command:'fixture partial sum',result:'pass'},files:[],next:['continue'],
        unresolved:[],commit:link.commit,changes:'clean'}]);
      const summary=await memory(link,'summary');
      assert.equal(summary.latest.eventId,eventId);
      completedTools=JSON.stringify({taskId:summary.taskId,eventId:summary.latest.eventId});
    }
    const pressure=handlePressure(
      {at:100,freeDiskMiB:100,swapMiBPerMinute:0,treeMiB:10,level:'critical'},
      {now:100,maxAgeMs:10,minDiskMiB:10,maxSwapMiBPerMinute:10},
      {store,sourceLease:lease,task:{task:job.task,attempt,source:'first',target:'second',expires:5000},
        capture:()=>({plan:'sum through ten',conversation:'synthetic partial sum',gitPatch:'',completedTools})});
    assert.ok(pressure.gate.paused && pressure.ticket);
    writeSync(1,attempt);
    // Terminate the controller and its in-process worker before settling.
    process.exit(51);
  }
  const pending=store.pendingAssigned(job.task,'second');
  if (pending) {
    assert.equal(pending.phase,'verify-source');
    if (pending.attempt!==exited) {
      db.close();
      process.exit(52);
    }
    if (link) {
      try { await memory(link,'evidence',[link.eventId]); }
      catch (error) {
        if (error.code!=='INVALID_ARGUMENT') throw error;
        db.close();
        process.exit(53);
      }
    }
    const stage=await store.prepareAssigned(pending.ticket,'second',{transfer:bytes=>bytes});
    settle(pending.sourceLease,exited,claimsFor('first'),requestFor('first','original'));
    const destination=acquire('second',pending.ticket);
    const worker=stage.launch(destination,(_request,_attempt,state)=>spawn(state));
    const exit=once(worker,'exit');
    const [result]=await once(worker,'message');
    assert.deepEqual(await exit,[0]);
    stopped.add(destination.destinationAttempt);
    settle(destination.lease,destination.destinationAttempt,destination.claims,destination.request);
    writeSync(1,JSON.stringify(result));
  } else {
    writeSync(1,'no pending handoff');
  }
  db.close();
}
