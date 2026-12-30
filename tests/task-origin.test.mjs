import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,rmSync,readdirSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'organis-origin-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const project=join(dir,'checkout');
  mkdirSync(project);
  const run=(args,input)=>JSON.parse(execFileSync(process.execPath,
    ['apps/cli/src/main.mjs','project',...args,'--state-dir',join(dir,'state'),'--json'],
    {input:JSON.stringify(input),encoding:'utf8',stdio:['pipe','pipe','pipe']}));
  const registration=run(['add',project]).project.id;
  const cli=(cmd,args=[],input)=>run([cmd,registration,...args],input);
  cli('new-project',[randomUUID()]);
  function record(taskId,goal,changes='clean') {
    const eventId=randomUUID();
    cli('record-memory',[taskId],{eventId,status:'reassigned',assignee:'private-owner',
      files:['one'],verification:{command:'test',result:'pass'},unresolved:[goal],next:['review'],
      decision:'keep',rationale:'history',goal,commit:'a'.repeat(40),changes});
    return {taskId,eventId};
  }
  return {cli,record,project};
}

test('derive a selected historical event across CLI restarts without inheriting authority',t=>{
  const {cli,record,project}=fixture(t);
  const {taskId}=cli('new-task',['Original']);
  const old=record(taskId,'previous');
  const newer=record(taskId,'newer');
  const input={title:'Fork',eventId:randomUUID(),parents:[old]};
  const fork=cli('derive-task',[],input);
  assert.equal(fork.writeAllowed,false);
  assert.equal(fork.duplicate,false);
  assert.deepEqual(cli('derive-task',[],input),{...fork,duplicate:true});
  assert.throws(()=>cli('derive-task',[],{...input,parents:[newer]}));
  assert.throws(()=>cli('derive-task',[],{...input,eventId:old.eventId}));
  assert.throws(()=>cli('derive-task',[],{...input,eventId:randomUUID(),session:'not allowed'}));
  const memory=cli('memory',[fork.taskId]);
  assert.deepEqual(memory.origin,{eventId:input.eventId,parents:[old]});
  assert.equal(memory.latest.goal,'previous');
  assert.equal(memory.latest.verification.result,'not-run');
  assert.equal(memory.latest.assignee,undefined);
  assert.equal(cli('memory',[taskId]).latest.goal,'newer');
  assert.deepEqual(readdirSync(project),[]);
});

test('merge preserves both event references, checks patches and rolls back rejected requests',t=>{
  const {cli,record}=fixture(t);
  const a=record(cli('new-task',['First']).taskId,'one');
  const b=record(cli('new-task',['Second']).taskId,'two');
  const changed=record(b.taskId,'changed','sha256:'+'c'.repeat(64));
  const input={eventId:randomUUID(),title:'Combine',parents:[a,b],
    decision:'keep both',rationale:'reviewed',next:['verify']};
  for (const override of [{parents:[a,changed]},{parents:[a,a]},{parents:[a,{...b,eventId:a.eventId}]},
    {decision:null},{next:['']},{parents:[a,{...b,taskId:randomUUID()}]}]) {
    assert.throws(()=>cli('derive-task',[],{...input,...override}));
  }
  const merged=cli('derive-task',[],input);
  assert.deepEqual(cli('memory',[merged.taskId]).latest.unresolved,['one','two']);
  const later=record(merged.taskId,'later');
  const summary=cli('memory',[merged.taskId]);
  assert.deepEqual(summary.origin.parents,[a,b]);
  assert.equal(summary.latest.eventId,later.eventId);
  assert.equal(summary.count,2);
  assert.equal(cli('derive-task',[],input).duplicate,true);
  assert.throws(()=>cli('derive-task',[],{...input,decision:'changed'}));
});

test('lineage preserves both historical selections through a diamond without leaking notes',t=>{
  const {cli,record,project}=fixture(t);
  const root=cli('new-task',['private-title']).taskId;
  assert.throws(()=>cli('lineage',[root]));
  const first=record(root,'private-goal');
  const second=record(root,'later');
  function derive(parents) {
    const eventId=randomUUID();
    const {taskId}=cli('derive-task',[],{title:'private-title',eventId,parents,
      decision:'private-decision',rationale:'reviewed',next:['verify']});
    return {taskId,eventId};
  }
  const left=derive([first]),right=derive([second]);
  const joined=derive([left,right]);
  const tip=record(joined.taskId,'new tip');
  const report=cli('lineage',[joined.taskId]);
  assert.deepEqual(report,{taskId:joined.taskId,writeAllowed:false,tasks:[
    {taskId:joined.taskId,latestEventId:tip.eventId,originEventId:joined.eventId,
      parents:[{...left,isLatest:true},{...right,isLatest:true}]},
    {taskId:left.taskId,latestEventId:left.eventId,originEventId:left.eventId,
      parents:[{...first,isLatest:false}]},
    {taskId:right.taskId,latestEventId:right.eventId,originEventId:right.eventId,
      parents:[{...second,isLatest:true}]},
    {taskId:root,latestEventId:second.eventId,originEventId:null,parents:[]}
  ]});
  assert.throws(()=>cli('lineage',[randomUUID()]));
  assert.deepEqual(cli('lineage',[joined.taskId]),report);
  assert.deepEqual(readdirSync(project),[]);
});
