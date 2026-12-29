import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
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
  t.after(()=>{registry.close();rmSync(root,{recursive:true,force:true});});
  const {id} = await registry.addProject(project);
  const scope = await registry.bindCheckout(id,randomUUID());
  const {taskId} = await registry.projectTasks(id,'create',['Synthetic']);
  const summary = ()=>registry.projectTasks(id,'summary',[taskId]);
  return {root,state,project,registry,id,scope,taskId,summary};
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
