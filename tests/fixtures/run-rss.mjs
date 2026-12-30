import assert from 'node:assert/strict';
import {existsSync,readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {LocalRuntime} from '../../packages/runtime/src/execution.mjs';
import {ProjectRegistry} from '../../packages/runtime/src/projects.mjs';
import {claimControl,localClaims} from '../../packages/runtime/src/local-claim.mjs';
import {workerBudget} from '../../packages/runtime/src/worker-budget.mjs';

const root=process.cwd(),stateDir=join(root,'state'),workspace=join(root,'project');
execFileSync('git',['init','-q','-b','main',workspace]);
const registry=new ProjectRegistry(stateDir);
const runtime=new LocalRuntime({stateDir});
const db=new DatabaseSync(':memory:');
try {
  const {id}=await registry.addProject(workspace);
  const {hostId}=await registry.bindCheckout(id,randomUUID());
  const {taskId}=await registry.projectTasks(id,'create',['sample']);
  const command=randomUUID();
  const job={task:taskId,account:'local',model:'offline',kind:'test',cpu:10,
    inputBytes:0,contextTokens:0,gpu:0,units:1,micros:0};
  const empty={ram:0,cpu:0,gpu:0,slots:0};
  const device={id:hostId,at:10,paused:false,total:{ram:1024,cpu:100,gpu:0,slots:1},used:empty,safety:empty};
  const quota={account:'local',model:'offline',at:10,limit:10,used:0,limitMicros:0,usedMicros:0,resetAt:60000};
  const request={command,task:taskId,target:hostId,requester:'operator',
    controller:'local',artifact:'fixture',args:[],expires:60000};
  const now=()=>10;
  const budget=workerBudget(db,{now,authorize:()=>({allowed:true})});
  for(let i=0;i<20;i++) budget.record(job,{parentMiB:1,childrenMiB:0});
  claimControl(db,hostId).enroll('local');
  const claims=localClaims(db,{target:hostId,controller:'local',generation:1,
    now,permitted:()=>true,verifyExit:()=>false});
  const {lease}=budget.assign(job,[device],quota);
  claims.submit(request);
  claims.approve(request);
  const {attempt}=claims.claim(request);
  assert.ok(budget.start(lease,job,device,quota,attempt));
  // Exercise an existing local run. Observation itself cannot dispatch it.
  const {run}=await runtime.startCodex({projectId:id,taskId,commandId:command,profile:'cli',
    executable:process.execPath,prompt:'SYNTHETIC_SAMPLE'});
  for(const wrong of [{commandId:randomUUID()},{taskId:randomUUID()}]) {
    const foreign={getRun:()=>({...runtime.getRun(run.id),...wrong}),sampleRunMemory:()=>assert.fail()};
    assert.throws(()=>budget.watchRun(lease,attempt,foreign,run.id),/budget/);
  }
  const watcher=budget.watchRun(lease,attempt,runtime,run.id,250);
  assert.throws(()=>budget.watchRun(lease,attempt,runtime,run.id,250),/budget/);
  // Windows can attach console helpers. Wait for both actual fixture children
  // before counting samples, so helpers cannot substitute for missing workers.
  const markers=[0,1].map(i=>join(workspace,'.rss-ready-'+i));
  for(let i=0;i<100 && !markers.every(file=>existsSync(file));i++) await delay(100);
  const pids=markers.map(file=>Number(readFileSync(file,'utf8')));
  assert.equal(new Set(pids).size,2);
  const baseline=watcher.status().samples;
  for(let i=0;i<180;i++) {
    if (watcher.status().latest?.descendants>=3 && watcher.status().samples>=baseline+2) break;
    await delay(100);
  }
  const {latest:sample,samples}=watcher.status();
  assert.ok(samples>=baseline+2);
  for (const pid of pids) {
    assert.ok(Number.isSafeInteger(pid) && pid>0);
    process.kill(pid,0);
  }
  if (process.platform==='win32') assert.ok(sample.descendants>=3 && sample.descendants<=6);
  else assert.equal(sample.descendants,3);
  assert.ok(sample.peakMiB>1 && sample.reservedMiB===sample.peakMiB);
  assert.deepEqual(Object.keys(sample).sort(),['descendants','peakMiB','reservedMiB']);
  await assert.rejects(budget.sampleRun(lease,'wrong',runtime,run.id),/budget/);
  const other=new LocalRuntime({stateDir});
  try { await assert.rejects(other.sampleRunMemory(run.id),/unavailable/); }
  finally { await other.close(); }
  await runtime.cancel(run.id);
  assert.equal((await runtime.wait(run.id,{timeoutMs:15000})).state,'cancelled');
  await assert.rejects(runtime.sampleRunMemory(run.id),/unavailable/);
  for(let i=0;i<60 && !watcher.status().stopped;i++) await delay(100);
  assert.equal(watcher.status().stopped,true);
  assert.equal(budget.predict(job).samples,20);
  console.log('measured the provider and both children');
} finally {
  await runtime.close();
  registry.close();
  db.close();
}
