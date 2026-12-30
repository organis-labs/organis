import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProjectRegistry } from '../packages/runtime/src/projects.mjs';
import { Store } from '../packages/runtime/src/store.mjs';

const cli = fileURLToPath(new URL('../apps/cli/src/main.mjs',import.meta.url));
const preload = new URL('./fixtures/codex-run-preload.mjs',import.meta.url).href;
async function setup(t) {
  const root = mkdtempSync(join(tmpdir(),'run-memory-'));
  const project = join(root,'project'), state = join(root,'state');
  mkdirSync(project);
  const registry = new ProjectRegistry(state);
  const stores=[];
  const openStore=()=>{
    const store=new Store(state);
    stores.push(store);
    return store;
  };
  t.after(()=>{
    for (const store of stores) store.close();
    registry.close();
    rmSync(root,{recursive:true,force:true});
  });
  const {id} = await registry.addProject(project);
  const scope = await registry.bindCheckout(id,randomUUID());
  const {taskId} = await registry.projectTasks(id,'create',['Synthetic']);
  const summary = ()=>registry.projectTasks(id,'summary',[taskId]);
  return {root,state,project,registry,id,scope,taskId,summary,openStore};
}

test('CLI handoff survives restart without copying inputs or replacing reviewed notes',{timeout:30000},async t=>{
  const {root,state,project,registry,id,taskId,summary}=await setup(t);
  const env = {...process.env,HOME:root,USERPROFILE:root,CODEX_HOME:join(root,'unused-profile'),
    ORGANIS_TEST_CODEX_SCENARIO:'complete',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(root,'unused')};
  execFileSync('git',['init','-q','-b','main',project],{env});
  const run = command=>JSON.parse(execFileSync(process.execPath,
    ['--import',preload,cli,...command,'--state-dir',state,'--json'],
    {encoding:'utf8',env,windowsHide:true}).trim().split('\n').at(-1));
  const {run:attempt,answer}=run(['run','codex',id,'--executable',process.execPath,
    '--prompt','SYNTHETIC_INPUT','--task-id',taskId]);
  const result=run(['project','memory',id,taskId]);
  assert.deepEqual(result,await summary());
  assert.equal(result.count,1);
  assert.equal(result.latest.status,'completed');
  assert.equal(result.latest.runId,attempt.id);
  const [alert]=await registry.projectAlerts(id);
  assert.deepEqual(alert,{ticket:alert.ticket,state:'completed',unread:true});
  assert.deepEqual(await registry.projectAlerts(id,alert.ticket),{state:'completed',sequence:1});
  assert.deepEqual(await registry.projectAlerts(id),[{...alert,unread:false}]);
  assert.equal(result.latest.eventId,'run:'+attempt.id);
  assert.equal(result.latest.verification,undefined);
  assert.deepEqual(run(['project','evidence',id,taskId,result.latest.eventId]),result.latest);
  const {history}=await registry.taskPreview(id);
  assert.deepEqual(history.memory[0].latest,result.latest);
  assert.equal(history.memory[0].comparison,'unknown');
  assert.ok(answer);
  for (const marker of ['SYNTHETIC_INPUT',answer,project,process.execPath]) {
    assert.ok(!JSON.stringify(result).includes(marker));
  }
  const note={eventId:randomUUID(),status:'reassigned',assignee:'reviewer',goal:'Review',
    decision:'Preserve this decision',rationale:'Checked',files:[],next:[],unresolved:[],
    verification:{command:'example',result:'not-run'},commit:'1'.repeat(40),changes:'clean'};
  await registry.projectTasks(id,'record',[taskId,note]);
  const combined=await summary();
  assert.equal(combined.count,2);
  assert.equal(combined.latest.eventId,note.eventId);
  assert.deepEqual(combined.execution.latest,result.latest);
  assert.deepEqual(await summary(),combined);
});

test('only explicit terminal bindings are summarized, including retained ownership',async t=>{
  const {registry,id,state,scope,taskId,summary}=await setup(t);
  const store=new Store(state);
  const binding={...scope,taskId};
  function add(state,link,duplicate=false) {
    const run=randomUUID();
    store.tx(()=>{
      store.run('INSERT INTO runs(id,task_id,attempt_id,mode,state,ownership_retained) VALUES(?,?,?,?,?,?)',
        run,taskId,randomUUID(),'codex-read-only',state,Number(state==='interrupted'));
      store.addEvent(run,'run_created',{binding:link});
      store.addEvent(run,state,{reason:'SYNTHETIC_RAW_ERROR'});
      if (duplicate) store.addEvent(run,state);
    });
    return 'run:'+run;
  }
  let event,foreign;
  try {
    add('completed',undefined);
    add('completed',{...binding,hostId:randomUUID()});
    add('completed',{...binding,logicalProjectId:randomUUID()});
    add('completed',{...binding,taskId:randomUUID()});
    foreign=add('completed',{...binding,realmId:randomUUID()});
    add('running',binding);
    add('failed',binding);
    add('cancelled',binding);
    event=add('interrupted',binding,true);
  } finally {store.close();}
  const result=await summary();
  assert.equal(result.count,3);
  assert.equal(result.latest.eventId,event);
  assert.equal(result.latest.ownershipRetained,true);
  assert.match(result.latest.next[0],/Reconcile/);
  assert.ok(!JSON.stringify(result).includes('SYNTHETIC_RAW_ERROR'));
  await assert.rejects(registry.projectTasks(id,'evidence',[taskId,foreign]),/Unknown run evidence/);
});

test('resume requires a current verified assignment and clean matching checkout',async t=>{
  const {project,registry,id,taskId,scope,root,state}=await setup(t);
  const env={...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(root,'unused')};
  const git=(...args)=>execFileSync('git',['-c','user.name=Fixture','-c','user.email=test@example.invalid',
    '-c','commit.gpgSign=false','-c','core.hooksPath=.no-hooks',...args],{cwd:project,encoding:'utf8',env}).trim();
  git('init','-q','-b','main');
  git('commit','--allow-empty','-qm','first');
  const commit=git('rev-parse','HEAD');
  const note={eventId:randomUUID(),status:'reassigned',assignee:'second',goal:'Review',
    decision:'resume after step four',rationale:'private notes',files:[],next:[],unresolved:[],
    verification:{command:'fixture',result:'pass'},commit,changes:'clean'};
  const record=change=>registry.projectTasks(id,'record',[taskId,{...note,...change}]);
  const read=(change={})=>registry.resumeEvidence(id,{...scope,taskId,eventId:note.eventId,assignee:note.assignee,...change});
  await record({});
  assert.deepEqual(await read(),{taskId,eventId:note.eventId,decision:note.decision,commit});
  for (const field of ['realmId','logicalProjectId','checkoutId','taskId','eventId','assignee']) {
    await assert.rejects(read({[field]:randomUUID()}));
  }
  writeFileSync(join(project,'pending.txt'),'untransferred');
  await assert.rejects(read());
  rmSync(join(project,'pending.txt'));
  const next=randomUUID();
  await record({eventId:next,assignee:'third'});
  await assert.rejects(read());
  const failed=randomUUID();
  await record({eventId:failed,verification:{command:'fixture',result:'fail'}});
  await assert.rejects(read({eventId:failed}));
  const pending=randomUUID(), unresolved=['PRIVATE_HOLD','PRIVATE_EXIT'];
  await record({eventId:pending,unresolved});
  for (const reviewedUnresolved of [undefined,[],true,['PRIVATE_HOLD'],unresolved.toReversed(),['PRIVATE_HOLD','changed']])
    await assert.rejects(read({eventId:pending,reviewedUnresolved}),/complete unresolved/);
  const copy=[...unresolved];
  const result=read({eventId:pending,reviewedUnresolved:copy});
  copy.length=0;
  assert.deepEqual((await result).unresolved,unresolved);
  const report=JSON.parse(execFileSync(process.execPath,[cli,'project','resume-preview',id,
    taskId,scope.hostId,'codex','--state-dir',state,'--json'],{encoding:'utf8'}));
  assert.equal(report.unresolvedCount,2);
  assert.equal(report.resolutions[0].code,'review-unresolved');
  assert.doesNotMatch(JSON.stringify(report),/PRIVATE_|resume after step four/);
  const latest=randomUUID();
  await record({eventId:latest});
  await assert.rejects(read({eventId:latest,reviewedUnresolved:unresolved}),/complete unresolved/);
  assert.equal((await read({eventId:latest})).commit,commit);
  git('commit','--allow-empty','-qm','second');
  await assert.rejects(read({eventId:latest}));
});

test('handoff checks ownership beyond the last fifty runs on both sides',async t=>{
  const {registry,id,state,scope,taskId,project,openStore}=await setup(t);
  const {resumePreview}=await import('../packages/runtime/src/resume-preview.mjs');
  const {reviewTransfer,compareTransfer}=await import('../packages/runtime/src/resume-transfer.mjs');
  execFileSync('git',['init','-q','-b','main',project]);
  const store=openStore();
  const binding={...scope,taskId};
  const add=(status,retained,link=binding)=>{
    const run=randomUUID();
    store.tx(()=>{
      store.run('INSERT INTO runs(id,task_id,attempt_id,mode,state,ownership_retained) VALUES(?,?,?,?,?,?)',
        run,link.taskId,randomUUID(),'codex-read-only',status,retained);
      store.addEvent(run,'run_created',{binding:link});
      store.addEvent(run,status);
    });
    return run;
  };
  const old=add('interrupted',1);
  for (let i=0;i<50;i++) add('completed',0);
  const target=scope.hostId, checkout=scope.checkoutId;
  const latest={eventId:randomUUID(),unresolved:[],goal:'fixture',next:['verify'],commit:'a'.repeat(40),
    changes:'clean',verification:{result:'pass'}};
  const memory=[{taskId,latest,comparison:'same-commit',recordedHere:true}];
  const source={binding:{...scope,hostId:randomUUID(),checkoutId:randomUUID()},tasks:[{taskId}],runs:[],memory};
  const ticket=reviewTransfer(source,{taskId,target,checkout,generation:1,provider:'claude',command:randomUUID(),expires:100});
  async function check(expected) {
    const preview=await registry.taskPreview(id);
    assert.equal(preview.history.runs.length,50);
    assert.ok(preview.history.runs.every(run=>run.state==='completed'));
    for (const provider of ['codex','claude']) {
      const result=resumePreview(preview.history,taskId,target,provider);
      assert.equal(result.blockers.includes('reconcile-ownership'),expected);
    }
    const review=()=>reviewTransfer({...preview.history,memory},{taskId,target:source.binding.hostId,
      checkout:source.binding.checkoutId,generation:1,provider:'codex',command:randomUUID(),expires:100});
    if (expected) assert.throws(review,/Resolve source blockers/);
    else assert.doesNotThrow(review);
    const cliResult=JSON.parse(execFileSync(process.execPath,[cli,'project','resume-preview',id,
      taskId,target,'claude','--state-dir',state,'--json'],{encoding:'utf8',windowsHide:true}));
    assert.equal(cliResult.blockers.includes('reconcile-ownership'),expected);
    assert.equal(cliResult.writeAllowed,false);
    assert.equal(compareTransfer(ticket,preview,1).blockers.includes('reconcile-ownership'),expected);
  }
  await check(true);
  store.run('UPDATE runs SET ownership_retained=0 WHERE id=?',old);
  await check(false);
  const otherTask=randomUUID(),otherCheckout=randomUUID();
  add('running',0,{...binding,taskId:otherTask,checkoutId:otherCheckout});
  for (let i=0;i<50;i++) add('completed',0);
  await check(false);
  for (const change of [{taskId:otherTask},{checkoutId:otherCheckout}]) {
    const held=add('interrupted',1,{...binding,...change});
    for (let i=0;i<50;i++) add('completed',0);
    await check(true);
    store.run('UPDATE runs SET ownership_retained=0 WHERE id=?',held);
    await check(false);
  }
  add('running',0,{...binding,realmId:randomUUID()});
  await check(false);
  add('running',0);
  for (let i=0;i<50;i++) add('completed',0);
  await check(true);
});

test('selected resume checks survive a crowded project without ignoring sibling owners',async t=>{
  const {root,state,id,taskId,registry,scope,project,openStore}=await setup(t);
  execFileSync('git',['init','-q','-b','main',project]);
  const run=execFileSync(process.execPath,['--import',preload,cli,'run','codex',id,'--executable',
    process.execPath,'--prompt','fixture','--task-id',taskId,'--state-dir',state,'--json','--keep-session'],
    {encoding:'utf8',env:{...process.env,HOME:root,USERPROFILE:root,ORGANIS_TEST_CODEX_SCENARIO:'keep'}});
  const saved=JSON.parse(run.trim().split('\n').at(-1)).run.id;
  const sibling=(await registry.projectTasks(id,'create',['Sibling'])).taskId;
  const store=openStore();
  const add=(task,status)=>store.tx(()=>{
    const key=randomUUID();
    store.run('INSERT INTO runs(id,task_id,attempt_id,mode,state,ownership_retained) VALUES(?,?,?,?,?,0)',
      key,task,randomUUID(),'codex-read-only',status);
    store.addEvent(key,'run_created',{binding:{...scope,taskId:task}});
    store.addEvent(key,status);
  });
  for (let n=0;n<50;n++) add(sibling,'completed');
  const check=(host=scope.hostId,provider='codex')=>JSON.parse(execFileSync(process.execPath,
    [cli,'project','resume-preview',id,taskId,host,provider,'--state-dir',state,'--json'],{encoding:'utf8'}));
  const recent=(await registry.taskPreview(id)).history.runs;
  assert.equal(recent.length,50);
  assert.ok(recent.every(row=>row.taskId===sibling));
  const report=check();
  assert.equal(report.route,'original-session');
  assert.equal(report.writeAllowed,false);
  assert.ok(!report.blockers.includes('reconcile-ownership'));
  const selected=(await registry.taskPreview(id,{resumeTaskId:taskId})).history.runs;
  assert.deepEqual(selected.map(row=>row.runId),[saved]);
  assert.ok(!JSON.stringify(report).includes(selected[0].session.sessionId));
  assert.equal(check(randomUUID()).route,'new-session');
  assert.equal(check(scope.hostId,'claude').route,'new-session');
  add(sibling,'running');
  assert.ok(check().blockers.includes('reconcile-ownership'));
  add(taskId,'failed');
  for (let n=0;n<50;n++) add(sibling,'completed');
  assert.equal(check().route,'new-session');
});

test('explicit saved CLI runs resume only the latest local task on a matching provider account', {timeout:30000},async t=>{
  const {root,state,id,taskId,registry,scope,project}=await setup(t);
  execFileSync('git',['init','-q','-b','main',project]);
  const {spawnSync}=await import('node:child_process');
  const execute=(scenario,...args)=>spawnSync(process.execPath,
    ['--import',preload,cli,'run','codex',id,'--executable',process.execPath,'--prompt','fixture',
      '--task-id',taskId,'--state-dir',state,'--json',...args],
    {encoding:'utf8',timeout:10000,env:{...process.env,HOME:root,USERPROFILE:root,
      ORGANIS_TEST_CODEX_SCENARIO:scenario}});
  const success=result=>{
    assert.equal(result.status,0,result.stderr+result.stdout);
    assert.doesNotMatch(result.stdout,/private-email-marker/);
    return JSON.parse(result.stdout.trim().split('\n').at(-1)).run.id;
  };
  const start=()=>success(execute('keep','--keep-session'));
  const resume=(run,scenario='resume-ok')=>execute(scenario,'--resume-run',run);
  const first=start();
  const {resumePreview}=await import('../packages/runtime/src/resume-preview.mjs');
  const preview=async()=>resumePreview((await registry.taskPreview(id)).history,taskId,scope.hostId,'codex');
  assert.equal((await preview()).route,'original-session');
  const directory=()=>registry.projectTasks(id,'sessions',[{query:''}]);
  const [entry]=await directory();
  assert.equal(entry.runId,first);
  assert.equal(entry.taskId,taskId);
  assert.equal(entry.resumable,true);
  const second=success(resume(first));
  assert.notEqual(first,second);
  // The first run's wall clock was ahead. Creation order still wins.
  const mutate=(sql,...args)=>{
    const store=new Store(state);
    try { store.run(sql,...args); } finally { store.close(); }
  };
  mutate('UPDATE runs SET created_at=?,updated_at=? WHERE id=?',
    '2099-01-01T00:00:00.000Z','2099-01-01T00:00:00.000Z',first);
  assert.equal((await directory())[0].runId,second);
  assert.equal((await registry.taskPreview(id)).history.runs[0].runId,second);
  assert.equal((await preview()).route,'original-session');
  mutate('UPDATE runs SET ownership_retained=1 WHERE id=?',second);
  assert.equal((await preview()).route,'new-session');
  assert.equal((await directory())[0].resumable,false);
  assert.equal(resume(second).status,2);
  mutate('UPDATE runs SET ownership_retained=0 WHERE id=?',second);
  mutate('DELETE FROM codex_local_session WHERE run=?',second);
  assert.equal((await preview()).route,'new-session');
  assert.equal((await directory())[0].resumable,false);
  assert.equal(resume(second).status,2);
  assert.equal(resume(first).status,2);
  for (const scenario of ['resume-account','resume-stale']) {
    const rejected=resume(start(),scenario);
    assert.notEqual(rejected.status,0);
    assert.match(rejected.stdout+rejected.stderr,/CODEX_POLICY_UNVERIFIED/);
  }
  const ephemeral=success(execute('complete'));
  assert.equal(resume(ephemeral).status,2);
  assert.equal((await directory())[0].resumable,false);
  const saved=start();
  registry.applySessionWithdrawals(id,[{...scope,provider:'codex',sessionId:'fixture-thread',deleted:true}]);
  assert.deepEqual(await directory(),[]);
  assert.equal((await preview()).route,'new-session');
  const withdrawn=resume(saved);
  assert.notEqual(withdrawn.status,0);
  assert.match(withdrawn.stdout+withdrawn.stderr,/CODEX_POLICY_UNVERIFIED/);
});
