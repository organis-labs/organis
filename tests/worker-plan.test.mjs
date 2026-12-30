import {launchPlannedRun,plannedRuns} from '../packages/runtime/src/planned-run.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {workerBudget} from '../packages/runtime/src/worker-budget.mjs';
import {localClaims,claimControl} from '../packages/runtime/src/local-claim.mjs';

function fixture(t,elapsed) {
  const root=mkdtempSync(join(tmpdir(),'planned-'));
  const handles=[];
  t.after(()=>{
    for (const db of handles) if (db.isOpen) db.close();
    rmSync(root,{recursive:true,force:true});
  });
  const dbFor=()=>{
    const db=new DatabaseSync(join(root,'controller.db'));
    handles.push(db);
    return db;
  };
  const ids=['build','edit','independent','review'];
  const snapshot={tasks:ids.map(taskId=>({taskId})),
    edges:[{from:'build',to:'review',kind:'predecessor'}]};
  const specs=new Map(ids.map(task=>[task,{state:'pending',attempts:0,tool:'codex',account:'fixture',model:'test',
    stage:'execute',artifact:'planned-'+task,reads:[],writes:[]}]));
  specs.get('build').writes=['src'];
  specs.get('edit').reads=['SRC/index.ts'];
  specs.get('independent').writes=['docs'];
  Object.assign(specs.get('review'),{stage:'review',tool:'local-ai',reads:['src']});
  const plan={current:true,snapshot,specs,options:{slots:3}};
  const control={now:100,allow:true};
  const now=()=>control.now;
  const policy={now,readPlan:()=>plan,authorize:({grant})=>{
    assert.ok(Object.isFrozen(grant) && Object.isFrozen(grant.writes));
    return {allowed:true,scope:control.allow?grant.digest:null};
  }};
  const db=dbFor(), api=workerBudget(db,policy);
  const job=task=>({task,account:'fixture',model:'test',kind:'work',cpu:1,gpu:0,
    units:1,inputBytes:1,contextTokens:1,micros:0});
  const device=id=>({id,at:now(),paused:false,total:{ram:100,cpu:10,gpu:0,slots:5},
    used:{ram:0,cpu:0,gpu:0,slots:0},safety:{ram:0,cpu:0,gpu:0,slots:0}});
  const quota=()=>({at:now(),account:'fixture',model:'test',limit:100,used:0,
    limitMicros:0,usedMicros:0,resetAt:100000});
  for (let i=0;i<20;i++) api.record(job('build'),{parentMiB:10,childrenMiB:0});
  const reserve=(task,agent=api,host='one')=>agent.assign(job(task),[device(host)],quota());
  let enrolled=false;
  function claim(task,verifyExit=()=>true) {
    const {lease}=reserve(task);
    assert.ok(lease);
    const request={task,target:'one',artifact:specs.get(task).artifact,command:'start-'+task,
      controller:'host',requester:'user',args:[],expires:90000};
    if (!enrolled) claimControl(db,'one').enroll('host');
    enrolled=true;
    const claims=localClaims(db,{target:'one',controller:'host',generation:1,now,elapsed,permitted:()=>true,verifyExit});
    claims.submit(request);
    claims.approve(request);
    const {attempt}=claims.claim(request);
    return {lease,claims,request,attempt,start:()=>api.start(lease,job(task),device('one'),quota(),attempt),
      launch:spawn=>api.launchAssigned(lease,claims,request,attempt,spawn)};
  }
  return {api,reserve,claim,plan,specs,control,dbFor,policy,job,device,quota};
}

test('portable scopes reject device aliases before reserving either worker',t=>{
  const {reserve,dbFor,policy,specs}=fixture(t);
  const peerDb=dbFor();
  const peer=workerBudget(peerDb,policy);
  const build=specs.get('build'), edit=specs.get('edit');
  build.writes=['src/NUL.txt'];
  edit.reads=['out/nul'];
  assert.throws(()=>reserve('build'),{code:'INVALID_ARGUMENT'});
  build.writes=['src/null.txt'];
  for (const name of ['nul','CON.log','prn .log','Aux','CoM1','com¹','LPT².txt','lpt³','lpt9']) {
    edit.reads=['out/'+name+'/file'];
    assert.throws(()=>reserve('edit',peer,'two'),{code:'INVALID_ARGUMENT'},name);
  }
  assert.equal(peerDb.prepare('SELECT count(*) AS n FROM worker_reservation').get().n,0);
  edit.reads=['out/com10/file','out/auxiliary','src/console.txt'];
  assert.ok(reserve('build').lease);
  assert.ok(reserve('edit',peer,'two').lease);
});

test('durable scopes fence stale plans across connections without blocking independent work',t=>{
  const {api,reserve,dbFor,policy,plan,specs}=fixture(t);
  const first=reserve('build');
  const next=workerBudget(dbFor(),policy);
  assert.equal(reserve('edit',next,'two').reason,'plan-conflict');
  assert.equal(reserve('review',next).reason,'plan-waiting');
  assert.ok(reserve('independent',next,'two').lease);
  assert.equal(reserve('edit',workerBudget(dbFor(),{...policy,readPlan:undefined})).reason,'plan-unavailable');
  assert.throws(()=>api.reserve({}, {}, {}));
  specs.get('build').writes=[];
  assert.equal(reserve('edit',next).reason,'plan-unreconciled');
  assert.ok(api.release(first.lease));
  specs.get('build').state='done';
  assert.ok(reserve('edit',next).lease);
  plan.current=false;
  assert.equal(reserve('review',next).reason,'plan-unavailable');
});

test('a stale permission, new dependency or user stop blocks launch after activation',t=>{
  for (const change of ['stop','dependency','cycle','permission','scope','tool','unavailable']) {
    const {claim,plan,control,specs}=fixture(t);
    const owner=claim('build');
    assert.ok(owner.start());
    if (change==='stop') plan.options.stopped=true;
    if (change==='dependency') plan.snapshot.edges.push({from:'independent',to:'build',kind:'predecessor'});
    if (change==='cycle') plan.snapshot.edges.push(
      {from:'build',to:'edit',kind:'parent'},{from:'edit',to:'build',kind:'parent'});
    if (change==='permission') control.allow=false;
    if (change==='scope') specs.get('build').writes=['private'];
    if (change==='tool') specs.get('build').tool='claude';
    if (change==='unavailable') plan.current=false;
    let launches=0;
    assert.throws(()=>owner.launch(()=>{launches++;return {};}));
    assert.equal(launches,0);
  }
});

test('review uses a separately approved read-only scope and never inherits issue text',async t=>{
  const {api,specs,plan,claim,reserve}=fixture(t);
  specs.get('build').state='done';
  plan.snapshot.tasks.at(-1).title='PRIVATE_FIXTURE';
  specs.get('independent').tool='local-ai';
  assert.equal(reserve('independent').reason,'plan-scope');
  specs.get('review').account='other';
  assert.equal(reserve('review').reason,'plan-scope');
  specs.get('review').account='fixture';
  specs.get('review').model='other';
  assert.equal(reserve('review').reason,'plan-scope');
  specs.get('review').model='test';
  const reviewer=claim('review');
  assert.ok(reviewer.start());
  const {lease,claims,request,attempt}=reviewer;
  const {candidate}=api.launchSummaryAssigned(lease,claims,request,attempt,[{source:'src',text:'Reviewed'}],{
    style:'brief',signal:new AbortController().signal,approve:()=>true,
    infer:(...args)=>{
      assert.equal(args.length,2);
      assert.ok(args[1] instanceof AbortSignal);
      assert.deepEqual(JSON.parse(args[0]),{excerpts:['Reviewed'],style:'brief'});
      return {summary:'Candidate',inputTokens:5,outputTokens:1,durationMs:2};
    }
  });
  assert.equal((await candidate).reviewRequired,true);
});

test('local AI grants refuse generic and prepared launch, unapproved excerpts and late replies',async t=>{
  for (const mode of ['generic','prepared','source','denied','cancel','expired','stop','revoked','wrong-tool']) {
    const {api,specs,claim,control,plan}=fixture(t);
    specs.get('build').state='done';
    const owner=claim(mode==='wrong-tool'?'independent':'review');
    assert.ok(owner.start());
    const {lease,claims,request,attempt}=owner;
    const params=[lease,claims,request,attempt];
    let calls=0;
    const run=()=>{
      if (mode==='generic') return owner.launch(()=>{calls++;return {};});
      if (mode==='prepared') return api.launchPreparedAssigned(...params,()=>{calls++;return ()=>({});});
      return api.launchSummaryAssigned(...params,[{source:mode==='source'?'other':'src',text:'Sample'}],{
        style:'brief',signal:new AbortController().signal,approve:()=>mode!=='denied',
        infer:()=>{calls++;return {summary:'Candidate',inputTokens:1,outputTokens:1,durationMs:1};}
      });
    };
    if (['cancel','expired','stop','revoked'].includes(mode)) {
      const {candidate}=run();
      if (mode==='cancel') claims.cancel(request);
      else if (mode==='stop') plan.options.stopped=true;
      else if (mode==='revoked') control.allow=false;
      else control.now=100000;
      await assert.rejects(candidate,/budget/);
      assert.equal(calls,1);
    } else {
      assert.throws(run);
      assert.equal(calls,0);
    }
  }
});

test('scope drift blocks activation and an orphan still excludes conflicting paths',t=>{
  const {control,claim,reserve,specs}=fixture(t);
  const owner=claim('build');
  specs.get('build').reads=['other'];
  assert.equal(owner.start(),false);
  specs.get('build').reads=[];
  assert.ok(owner.start());
  control.now=32000;
  assert.equal(reserve('edit').reason,'plan-conflict');
});

test('a changed local prerequisite cannot be hidden by a completed intermediate task',t=>{
  for (const phase of ['reserve','activate','launch']) {
    const {plan,specs,reserve,claim}=fixture(t);
    specs.get('build').state='done';
    const owner=phase==='reserve'?null:claim('review');
    if (phase==='launch') assert.ok(owner.start());
    plan.snapshot.edges.push({from:'edit',to:'build',kind:'predecessor'});
    Object.assign(specs.get('edit'),{state:'failed',attempts:1});
    if (phase==='reserve') {
      assert.equal(reserve('review').reason,'plan-blocked');
      assert.ok(reserve('independent').lease);
      plan.options.maxRetries=1;
      assert.equal(reserve('review').reason,'plan-waiting');
      specs.get('edit').state='done';
      assert.ok(reserve('review').lease);
    } else if (phase==='activate') assert.equal(owner.start(),false);
    else {
      let launches=0;
      assert.throws(()=>owner.launch(()=>{launches++;return {};}));
      assert.equal(launches,0);
    }
    assert.equal(specs.get('build').state,'done');
  }
});

test('stopping a running plan retains its write scope through tree exit and settlement',
  {timeout:15000},async t=>{
    const {fixtureSupervisor}=await import('../packages/runtime/src/fixture-supervisor.mjs');
    const supervisor=fixtureSupervisor();
    const {api,plan,specs,claim,reserve,dbFor,policy}=fixture(t);
    specs.get('build').artifact='fixture-tree';
    const owner=claim('build',supervisor.verifyExit);
    const {lease,claims,request,attempt}=owner;
    const next=workerBudget(dbFor(),policy);
    const retry=task=>reserve(task,next,'two');
    const receipt={stopped:true,attempt,parentMiB:8,childrenMiB:2,units:1,micros:0,resetAt:100000};
    assert.ok(owner.start());
    const controller=new AbortController();
    const handle=launchPlannedRun({...owner,budget:api},supervisor.launch,controller.signal);
    try {
      assert.equal(await handle.ready,true);
      plan.options.stopped=true;
      assert.equal(retry('independent').reason,'plan-stopped');
    } finally {
      controller.abort();
      assert.equal(await handle.stopStatus,'cancelling');
    }
    specs.get('build').state='cancelled';
    plan.options.maxRetries=2;
    assert.throws(()=>claims.stopped(request,attempt));
    assert.throws(()=>next.release(lease,receipt));
    plan.options.stopped=false;
    assert.equal(retry('build').reason,'busy');
    assert.equal(retry('edit').reason,'plan-conflict');
    assert.ok(retry('independent').lease);
    await handle.closed;
    assert.throws(()=>next.release(lease,receipt));
    assert.equal(claims.stopped(request,attempt).state,'cancelled');
    assert.equal(retry('edit').reason,'plan-conflict');
    assert.throws(()=>next.release(lease,{...receipt,attempt:'other'}));
    plan.options.stopped=true;
    assert.equal(next.release(lease,receipt),true);
    assert.equal(next.release(lease,receipt),false);
    assert.equal(retry('edit').reason,'plan-stopped');
    plan.options.stopped=false;
    assert.equal(retry('build').reason,'plan-cancelled');
    assert.equal(retry('review').reason,'plan-blocked');
    assert.ok(retry('edit').lease);
  });

test('retry changes invalidate an existing reservation before activation and launch',t=>{
  for (const phase of ['activate','launch']) {
    const {plan,specs,claim}=fixture(t);
    plan.options.maxRetries=1;
    const owner=claim('build');
    if (phase==='launch') assert.ok(owner.start());
    Object.assign(specs.get('build'),{state:'failed',attempts:1});
    if (phase==='activate') assert.equal(owner.start(),false);
    else {
      let calls=0;
      assert.throws(()=>owner.launch(()=>({pid:++calls})));
      assert.equal(calls,0);
    }
  }
});

test('settled attempts cannot replay from stale plans or consume independent slots',t=>{
  const {plan,specs,claim,reserve,dbFor,policy,api}=fixture(t);
  plan.options.slots=1;
  const owner=claim('build');
  assert.ok(owner.start());
  assert.throws(()=>owner.launch(()=>{throw new Error('lost response');}),/lost response/);
  owner.claims.cancel(owner.request);
  owner.claims.stopped(owner.request,owner.attempt);
  assert.ok(api.release(owner.lease,{stopped:true,attempt:owner.attempt,parentMiB:1,
    childrenMiB:0,units:1,micros:0,resetAt:100000}));
  const next=workerBudget(dbFor(),policy);
  assert.equal(reserve('build',next).reason,'plan-replayed');
  assert.equal(reserve('review',next).reason,'plan-waiting');
  const edit=reserve('edit',next);
  assert.ok(edit.lease);
  assert.ok(next.release(edit.lease));
  const held=reserve('edit',next);
  assert.ok(held.lease);
  Object.assign(specs.get('build'),{state:'failed',attempts:1});
  assert.equal(reserve('build',next).reason,'plan-failed');
  plan.options.maxRetries=1;
  assert.equal(reserve('build',next).reason,'plan-conflict');
  assert.ok(next.release(held.lease));
  assert.ok(reserve('build',next).lease);
});

test('a retry requires a new approved digest without losing a live writer lock',t=>{
  const {plan,policy,specs,reserve,api,dbFor}=fixture(t);
  const grants=[];
  const next=workerBudget(dbFor(),{...policy,authorize:({grant})=>{
    grants.push(grant);
    return {allowed:true,scope:grants[0].digest};
  }});
  const held=reserve('build',next);
  assert.ok(held.lease);
  plan.options.maxRetries=1;
  Object.assign(specs.get('build'),{state:'failed',attempts:1});
  assert.equal(reserve('edit').reason,'plan-conflict');
  assert.ok(reserve('independent').lease);
  assert.ok(api.release(held.lease));
  assert.equal(reserve('build',next).reason,'permission');
  assert.notEqual(grants.at(-1).digest,grants[0].digest);
  assert.equal(grants.at(-1).attempts,1);
  assert.ok(reserve('build').lease);
});

for (const reason of ['NOT_PLANNED','REOPENED']) test(
  `GitHub ancestor change (${reason}) after activation fences launch across a closed issue`,t=>{
  const {plan,claim,specs}=fixture(t);
  specs.delete('edit');
  specs.delete('review');
  const tasks=plan.snapshot.tasks.filter(task=>specs.has(task.taskId)).map(({taskId})=>({
    taskId,state:'OPEN',stateReason:null,hasExternalBlockers:false,
    blockedBy:taskId==='build'?['middle']:[]
  }));
  const root={taskId:'root',state:'CLOSED',stateReason:'COMPLETED',hasExternalBlockers:false,blockedBy:[]};
  if (reason==='REOPENED') specs.set('root',{...specs.get('build'),state:'done',writes:[],artifact:'planned-root'});
  tasks.push(root,{...root,taskId:'middle',blockedBy:['root']});
  plan.snapshot={projectId:'example',tasks};
  const execution=claim('build');
  assert.ok(execution.start());
  root.stateReason=reason;
  if (reason==='REOPENED') root.state='OPEN';
  let started=0;
  assert.throws(()=>execution.launch(()=>({pid:++started})),/budget/);
  assert.equal(started,0);
});

test('a plan stop during launch survives a lost cancellation reply and retries only its owner',async t=>{
  const {api,claim}=fixture(t);
  const owner=claim('build');
  assert.ok(owner.start());
  const controller=new AbortController(),exit=Promise.withResolvers();
  let calls=0;
  const run=launchPlannedRun({...owner,budget:api},()=>{
    controller.abort();
    return {closed:exit.promise,cancel(claims,request){
      const result=claims.cancel(request);
      if (++calls===1) throw new Error('lost reply');
      return result;
    }};
  },controller.signal);
  owner.request.command='different';
  assert.equal(await run.stopStatus,'retry-stop');
  assert.equal(run.retryStop(),true);
  assert.equal(run.retryStop(),false);
  exit.resolve();
  await run.closed;
  assert.equal(run.retryStop(),false);
  assert.equal(calls,2);
});

test('an already stopped plan cannot spawn or reuse its attempt',t=>{
  const {api,claim}=fixture(t);
  const owner=claim('build');
  assert.ok(owner.start());
  let starts=0;
  const launch=()=>({pid:++starts});
  assert.throws(()=>launchPlannedRun({...owner,budget:api},launch,AbortSignal.abort()),{name:'AbortError'});
  assert.throws(()=>owner.launch(launch));
  assert.equal(starts,0);
});

test('a shared stop during a sibling launch cancels both claims after commit',async t=>{
  const controller=new AbortController();
  const calls=[];
  const {api,claim}=fixture(t);
  const runs=['build','independent'].map(name=>{
    const owner=claim(name);
    assert.ok(owner.start());
    const exit=Promise.withResolvers();
    const run=launchPlannedRun({...owner,budget:api},()=>{
      if (name==='independent') controller.abort();
      return {closed:exit.promise,cancel(claims,request){
        const result=claims.cancel(request);
        calls.push(name);
        return result;
      }};
    },controller.signal);
    return {run,exit,owner};
  });
  for (const {run,exit,owner} of runs) {
    assert.equal(await run.stopStatus,'cancelling');
    exit.resolve();
    await run.closed;
    assert.equal(owner.claims.stopped(owner.request,owner.attempt).state,'cancelled');
  }
  assert.deepEqual(calls.sort(),['build','independent']);
});

test('a lost exit observation retains the stop route and the writer reservation',async t=>{
  const {api,claim,reserve}=fixture(t);
  const owner=claim('build',()=>false);
  assert.ok(owner.start());
  const controller=new AbortController();
  const cancelled=Promise.withResolvers();
  const run=launchPlannedRun({...owner,budget:api},()=>({
    closed:Promise.reject(new Error('lost observation')),
    cancel(claims,request){
      const result=claims.cancel(request);
      cancelled.resolve(result);
      return result;
    }
  }),controller.signal);
  assert.equal(await run.stopStatus,'exit-unknown');
  assert.equal(run.retryStop(),false);
  controller.abort();
  assert.equal((await cancelled.promise).state,'cancelling');
  assert.throws(()=>owner.claims.stopped(owner.request,owner.attempt));
  assert.equal(reserve('edit').reason,'plan-conflict');
});

test('model review cannot override a planned model or bind an attempt',t=>{
  const {api,job,device,quota,reserve}=fixture(t);
  const candidate={quota:{...quota(),model:'alternate'},units:1,micros:0};
  const result=api.reviewModels(job('build'),device('one'),quota(),[candidate]);
  assert.deepEqual(result.models.map(row=>row.reason),['available','plan-scope']);
  assert.ok(reserve('build').lease);
});

for (const phase of ['assign','activate','launch','prepare']) {
  test('subtree stop at '+phase+' fences the child without stopping an unrelated task',t=>{
    const {api,plan,claim,reserve}=fixture(t);
    plan.snapshot.edges.push({from:'edit',to:'build',kind:'parent'});
    const stop=()=>{plan.options.stoppedRoots=['edit'];};
    if (phase==='assign') {
      stop();
      assert.equal(reserve('build').reason,'plan-stopped');
    } else {
      const owner=claim('build');
      if (phase==='activate') {
        stop();
        assert.equal(owner.start(),false);
      } else {
        assert.ok(owner.start());
        if (phase==='launch') stop();
        let started=0,prepared=0;
        assert.throws(()=>api.launchPreparedAssigned(owner.lease,owner.claims,owner.request,owner.attempt,()=>{
          prepared++;
          stop();
          return ()=>({pid:++started});
        }),/budget/);
        assert.equal(started,0);
        assert.equal(prepared,phase==='prepare'?1:0);
      }
    }
    assert.ok(reserve('independent').lease);
  });
}

test('a selected stop cancels only the matching live tree and preserves its sibling',
  {timeout:20000},async t=>{
    const {fixtureSupervisor}=await import('../packages/runtime/src/fixture-supervisor.mjs');
    const {api,plan,specs,claim,policy}=fixture(t);
    const runs=plannedRuns({budget:api,readPlan:policy.readPlan});
    plan.snapshot.edges.push({from:'edit',to:'build',kind:'parent'});
    const live=new Map();
    try {
      for (const key of ['build','independent']) {
        const supervisor=fixtureSupervisor();
        specs.get(key).artifact='fixture-tree';
        const owner=claim(key,supervisor.verifyExit);
        assert.ok(owner.start());
        const run=runs.launch(owner,supervisor.launch);
        live.set(key,{run,owner});
        assert.equal(await run.ready,true);
        specs.get(key).state='running';
      }
      plan.options.stoppedRoots=['edit'];
      specs.get('build').state='cancelled'; // Saved state can precede actual exit.
      assert.deepEqual(runs.applyStops(),[live.get('build').owner.attempt]);
      assert.deepEqual(runs.applyStops(),[]);
      const child=live.get('build'),peer=live.get('independent');
      assert.equal(await child.run.stopStatus,'cancelling');
      await child.run.closed;
      assert.equal(peer.run.retryStop(),false);
      assert.throws(()=>peer.owner.claims.stopped(peer.owner.request,peer.owner.attempt));
      const {claims,request,attempt,lease}=child.owner;
      assert.equal(claims.stopped(request,attempt).state,'cancelled');
      assert.ok(api.release(lease,{stopped:true,attempt,parentMiB:8,childrenMiB:2,
        units:1,micros:0,resetAt:100000}));
    } finally {
      runs.stopAll();
      await Promise.all([...live.values()].map(({run})=>run.closed));
    }
  });

test('controller routes a mid-launch stop and lost acknowledgement to the exact attempt',async t=>{
  const {api,plan,policy,claim}=fixture(t);
  const runs=plannedRuns({budget:api,readPlan:policy.readPlan});
  const owner=claim('build'),exit=Promise.withResolvers();
  assert.ok(owner.start());
  let calls=0;
  const handle=runs.launch(owner,()=>{
    plan.options.stoppedRoots=['build'];
    assert.deepEqual(runs.applyStops(),[owner.attempt]);
    return {closed:exit.promise,cancel(claims,input){
      const result=claims.cancel(input);
      if (++calls===1) throw Error('lost acknowledgement');
      return result;
    }};
  });
  assert.equal(await handle.stopStatus,'retry-stop');
  assert.deepEqual(runs.applyStops(),[]);
  assert.throws(()=>runs.launch(owner,()=>assert.fail()),/Duplicate/);
  owner.request.command='different';
  assert.equal(handle.retryStop(),true);
  assert.equal(handle.retryStop(),false);
  assert.equal(calls,2);
  exit.resolve();
  await handle.closed;
});

test('unavailable plans never select a partial subtree and explicit stop-all survives observation loss',async t=>{
  const {api,plan,policy,claim}=fixture(t);
  const runs=plannedRuns({budget:api,readPlan:policy.readPlan});
  const owner=claim('build',()=>false);
  assert.ok(owner.start());
  let calls=0;
  const run=runs.launch(owner,()=>({
    closed:Promise.reject(Error('lost observation')),
    cancel(claims,input){calls++;return claims.cancel(input);}
  }));
  assert.equal(await run.stopStatus,'exit-unknown');
  plan.options.stoppedRoots=['build','unknown'];
  assert.throws(()=>runs.applyStops());
  plan.current=false;
  assert.throws(()=>runs.applyStops(),/Refresh/);
  assert.equal(calls,0);
  assert.deepEqual(runs.stopAll(),[owner.attempt]);
  await Promise.resolve();
  assert.equal(calls,1);
  assert.deepEqual(runs.stopAll(),[]);
  assert.throws(()=>owner.claims.stopped(owner.request,owner.attempt));
});

test('a model review cannot recommend a different work plan using the original grant',t=>{
  const {dbFor,policy,plan,specs,job,device,quota}=fixture(t);
  const db=dbFor();
  for (const change of ['paths','outdated','consent','stable']) {
    let calls=0;
    const controller=workerBudget(db,{...policy,authorize:scope=>{
      calls++;
      const result=policy.authorize(scope);
      if (calls===1 && change==='paths') specs.get('build').writes=['new'];
      if (calls===1 && change==='outdated') plan.current=false;
      if (calls===2 && change==='consent') result.scope=null;
      return result;
    }});
    const [row]=controller.reviewModels(job('build'),device('one'),quota()).models;
    if (change==='stable') assert.equal(row.reason,'available');
    else assert.deepEqual(row,{model:'test',reason:'stale'});
    assert.equal(db.prepare('SELECT count(*) AS n FROM worker_reservation').get().n,0);
    specs.get('build').writes=['src'];
    plan.current=true;
  }
});

for (const change of ['move parent','remove completed prerequisite','replace indirect prerequisite','remote parent']) {
  test('reviewed execution context cannot change after activation: '+change,t=>{
    const {plan,claim,specs}=fixture(t);
    for (const key of ['edit','review','independent']) specs.get(key).state='done';
    const edges=plan.snapshot.edges=[
      {kind:'parent',from:'edit',to:'build'},
      {kind:'parent',from:'review',to:'edit'},
      {kind:'predecessor',from:'independent',to:'build'},
      {kind:'predecessor',from:'review',to:'independent'}
    ];
    if (change==='remote parent') {
      plan.snapshot={projectId:'example',tasks:plan.snapshot.tasks.map(({taskId})=>({
        taskId,state:'OPEN',stateReason:null,blockedBy:[],hasExternalBlockers:false,
        parentTaskId:taskId==='build'?'edit':null,hasExternalParent:false
      }))};
    }
    const owner=claim('build');
    assert.ok(owner.start());
    if (change==='move parent') edges[1].from='independent';
    if (change==='remove completed prerequisite') edges.splice(2,1);
    if (change==='replace indirect prerequisite') edges[3].from='edit';
    if (change==='remote parent') plan.snapshot.tasks[0].parentTaskId='review';
    let launches=0;
    assert.throws(()=>owner.launch(()=>({pid:++launches})));
    assert.equal(launches,0);
  });
}

test('relationship order, shared ancestors, provenance and unrelated work do not invalidate a reviewed assignment',t=>{
  const {plan,claim,specs}=fixture(t);
  for (const key of ['edit','review','independent']) specs.get(key).state='done';
  const edges=plan.snapshot.edges=[
    {kind:'predecessor',from:'edit',to:'build'},
    {kind:'parent',from:'review',to:'build'},
    {kind:'parent',from:'independent',to:'build'},
    {kind:'parent',from:'edit',to:'review'},
    {kind:'parent',from:'edit',to:'independent'}
  ];
  const owner=claim('build');
  assert.ok(owner.start());
  edges.reverse();
  edges.push({...edges[0]},{kind:'derived',from:'independent',to:'build'},
    {kind:'predecessor',from:'edit',to:'review'});
  assert.equal(owner.launch(()=>({pid:1})).pid,1);
});

test('removing a prerequisite requires fresh approval even after returning the original hold',t=>{
  const {api,plan,policy,dbFor,specs,reserve}=fixture(t);
  specs.get('edit').state='done';
  plan.snapshot.edges.push({kind:'predecessor',from:'edit',to:'build'});
  let approved;
  const fixed=workerBudget(dbFor(),{...policy,authorize:({grant})=>{
    approved ??= grant.digest;
    return {allowed:true,scope:approved};
  }});
  const original=reserve('build',fixed);
  assert.ok(original.lease);
  assert.ok(api.release(original.lease));
  plan.snapshot.edges.pop();
  assert.equal(reserve('build',fixed).reason,'permission');
  assert.ok(reserve('build').lease);
});

test('a cancelled local summary releases no capacity until independent exit confirmation',async t=>{
  const {api,specs,claim}=fixture(t);
  specs.get('build').state='done';
  let exited=false;
  const owner=claim('review',()=>exited);
  assert.ok(owner.start());
  const {lease,claims,request,attempt}=owner;
  const stop=new AbortController();
  const pending=Promise.withResolvers();
  const {candidate}=api.launchSummaryAssigned(lease,claims,request,attempt,[{source:'src',text:'Sample'}],{
    style:'brief',signal:stop.signal,approve:()=>true,infer:()=>pending.promise
  });
  assert.equal(claims.cancel(request).state,'cancelling');
  stop.abort(new Error('host-only'));
  await assert.rejects(candidate,{name:'AbortError'});
  const receipt={attempt,resetAt:100000,stopped:true,units:1,micros:0,parentMiB:10,childrenMiB:0};
  assert.throws(()=>claims.stopped(request,attempt));
  assert.throws(()=>api.release(lease,receipt));
  pending.reject(new Error('adapter stopped later'));
  exited=true;
  assert.equal(claims.stopped(request,attempt).state,'cancelled');
  assert.ok(api.release(lease,receipt));
});

for (const change of ['withdraw','expire','elapsed','stop','cancel']) {
  test('local summary never sends excerpts after final review changes: '+change,async t=>{
    let tick=0;
    const {api,specs,claim,control,plan}=fixture(t,()=>tick);
    specs.get('build').state='done';
    const owner=claim('review');
    assert.ok(owner.start());
    const {lease,claims,request,attempt}=owner;
    const stop=new AbortController();
    let sends=0,checks=0,initial;
    const submit=()=>api.launchSummaryAssigned(lease,claims,request,attempt,[{source:'src',text:'Review'}],{
      style:'brief',signal:stop.signal,
      approve:proof=>{
        if (++checks===1) {initial=proof;return true;}
        assert.equal(proof,initial);
        if (change==='expire') control.now=30100;
        if (change==='elapsed') tick=90000;
        if (change==='stop') plan.options.stopped=true;
        if (change==='cancel') stop.abort();
        return change!=='withdraw';
      },
      infer:()=>{sends++;return {summary:'late',inputTokens:3,outputTokens:1,durationMs:2};}
    });
    await assert.rejects(async ()=>submit().candidate);
    assert.equal(checks,2);
    assert.equal(sends,0);
  });
}

test('a second controller cannot reserve a case alias of a held directory',t=>{
  const {api,reserve,dbFor,policy,specs}=fixture(t);
  specs.get('build').writes=['src/Straße'];
  specs.get('edit').reads=['SRC/STRAẞE/file'];
  const first=reserve('build');
  assert.ok(first.lease);
  const second=workerBudget(dbFor(),policy);
  assert.equal(reserve('edit',second,'two').reason,'plan-conflict');
  assert.ok(reserve('independent',second,'two').lease);
  assert.ok(api.release(first.lease));
  specs.get('build').state='done';
  assert.ok(reserve('edit',second,'two').lease);
});
