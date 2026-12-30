import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fleet } from '../packages/runtime/src/fleet.mjs';

const settings = {realmId:'lab',controllerId:'control'};
const host = {deviceId:'node',label:'Demo',role:'execution-only'};
const sample = {sequence:1,connected:true,permissionReady:true,tools:['test','test'],
  skills:['build'],permissions:['read'],version:'1.0'};
function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let at = 100;
  const api = fleet(db,{...settings,now:()=>at,staleMs:10});
  api.register(host);
  return {db,api,read:()=>api.snapshot().devices[0],tick:value=>{at = value;}};
}

test('registration and pairing grant no authority and stable identity survives a rename',t=>{
  const {api,read} = setup(t);
  assert.equal(read().status,'registered');
  assert.deepEqual(read().permissions,[]);
  assert.throws(()=>api.observer('node'),{code:'SCOPE_DENIED'});
  assert.throws(()=>api.register({...host,label:'Other'}));
  assert.throws(()=>api.register({...host,deviceId:'control'}));
  api.rename('node','Demo 2');
  api.pair('node');
  assert.throws(()=>api.pair('node'));
  assert.equal(read().status,'unobserved');
  assert.deepEqual(read().permissions,[]);
  const handle = api.observer('node');
  assert.deepEqual(Object.keys(handle),['report']);
  assert.ok(Object.isFrozen(handle));
  handle.report({...sample,controllerId:'node',deviceId:'control',role:'controller',command:'ignore',history:'ignore'});
  assert.deepEqual(read(),{deviceId:'node',label:'Demo 2',generation:1,role:'execution-only',
    paired:true,status:'ready',lastSeen:100,version:'1.0',tools:['test'],models:[],skills:['build'],permissions:['read']});
  assert.equal(api.snapshot().controllerId,'control');
  assert.deepEqual(api.snapshot().tasks,[]);
  assert.equal(api.execute,undefined);
});

test('agent health distinguishes re-login, listener loss, permission gaps, stale and offline',t=>{
  const {api,tick} = setup(t);
  api.register({...host,deviceId:'agent',role:'agent'});
  api.pair('agent');
  const status = ()=>api.snapshot().devices.find(x=>x.deviceId==='agent').status;
  const session = api.observer('agent');
  session.report(sample);
  assert.equal(status(),'listener-missing');
  session.report({...sample,sequence:2,listener:true,permissionReady:false});
  assert.equal(status(),'permission-missing');
  session.report({...sample,sequence:3,listener:true,models:['model']});
  assert.equal(status(),'ready');
  tick(110);
  assert.equal(status(),'stale');
  assert.throws(()=>session.report({...sample,sequence:3}));
  assert.equal(status(),'stale');
  const replacement = api.observer('agent');
  assert.equal(status(),'unobserved');
  assert.throws(()=>session.report({...sample,sequence:4}),{code:'SCOPE_DENIED'});
  replacement.report({sequence:1,connected:false});
  assert.equal(status(),'disconnected');
  assert.throws(()=>replacement.report({...sample,sequence:2,connected:'yes'}));
  assert.throws(()=>replacement.report({...sample,sequence:2,models:['bad\nvalue']}));
  assert.equal(status(),'disconnected');
});

test('retirement persists across restarts and never revives old observers or task ownership',t=>{
  const temp = mkdtempSync(join(tmpdir(),'organis-fleet-'));
  let first, second;
  t.after(()=>{
    if (second?.isOpen) second.close();
    if (first?.isOpen) first.close();
    rmSync(temp,{force:true,recursive:true});
  });
  const file = join(temp,'fleet.sqlite');
  first = new DatabaseSync(file);
  const a = fleet(first,settings);
  a.register(host);
  a.pair('node');
  const handle = a.observer('node');
  handle.report(sample);
  const job = {taskId:'one',deviceId:'node',state:'queued'};
  a.recordTask(job);
  second = new DatabaseSync(file);
  assert.equal(fleet(second,settings).snapshot().devices[0].status,'ready');
  fleet(second,settings).retire('node');
  second.close();
  assert.equal(a.snapshot().devices[0].status,'retired');
  assert.throws(()=>a.register(host));
  assert.throws(()=>a.pair('node'));
  assert.deepEqual(a.reregister('node'),{deviceId:'node',generation:2});
  assert.throws(()=>a.reregister('node'));
  a.pair('node',2);
  assert.throws(()=>handle.report({...sample,sequence:2}),{code:'SCOPE_DENIED'});
  assert.throws(()=>a.recordTask({...job,state:'running'}));
  const view = a.snapshot();
  assert.equal(view.devices.length,1);
  assert.deepEqual(view.devices[0].permissions,[]);
  assert.equal(view.devices[0].lastSeen,null);
  assert.equal(view.tasks[0].generation,1);
  assert.equal(view.tasks[0].state,'queued');
});

test('controller snapshot joins child jobs and pending approvals without exposing commands or other scopes',t=>{
  const {db,api} = setup(t);
  const parent = {taskId:'one',deviceId:'node',state:'queued'};
  const child = {taskId:'two',deviceId:'other',parentTaskId:'one',state:'queued'};
  api.register({...host,deviceId:'other'});
  api.pair('other');
  assert.throws(()=>api.recordTask(parent));
  assert.throws(()=>api.recordTask(child));
  api.pair('node');
  api.recordTask(parent);
  api.recordTask(parent);
  api.recordTask({...parent,state:'running'});
  api.recordTask(child);
  api.recordTask({...child,state:'running'});
  api.recordTask({...child,state:'awaiting_approval',payload:'omitted'});
  assert.equal(api.snapshot().tasks[1].state,'awaiting_approval');
  assert.equal(api.snapshot().tasks[1].parentTaskId,'one');
  assert.throws(()=>api.recordTask({...child,state:'failed',failure:'private detail'}));
  api.recordTask({...child,state:'failed',failure:'APPROVAL_TIMEOUT'});
  assert.throws(()=>api.recordTask({...child,state:'running'}),{code:'INVALID_TRANSITION'});
  assert.equal(api.snapshot().tasks[1].failure,'APPROVAL_TIMEOUT');
  assert.ok(!JSON.stringify(api.snapshot()).includes('omitted'));
  for (const scope of [{...settings,realmId:'different'},{...settings,controllerId:'node'}]) {
    const isolated = fleet(db,scope);
    assert.deepEqual(isolated.snapshot(),{...scope,devices:[],tasks:[]});
    assert.throws(()=>isolated.observer('other'));
    assert.throws(()=>isolated.recordTask(child));
  }
});

test('a delayed controller action cannot modify a replacement generation with the same ID and label',t=>{
  const {api,db,read}=setup(t);
  const old=fleet(db,settings);
  api.pair('node');
  api.retire('node');
  api.reregister('node');
  for (const generation of [undefined,1,3,'2',null,2.5]) {
    assert.throws(()=>old.pair('node',generation));
    assert.throws(()=>old.rename('node','outdated',generation));
    assert.throws(()=>old.retire('node',generation));
  }
  assert.equal(read().status,'registered');
  assert.equal(read().label,'Demo');
  api.pair('node',2);
  const live=api.observer('node',2);
  live.report(sample);
  for (const generation of [undefined,1,3,'2',null]) {
    assert.throws(()=>old.observer('node',generation));
    assert.throws(()=>old.recordTask({deviceId:'node',taskId:'stale',state:'queued'},generation));
  }
  live.report({...sample,sequence:2});
  assert.equal(read().status,'ready');
  assert.deepEqual(api.snapshot().tasks,[]);
  api.recordTask({deviceId:'node',taskId:'current',state:'queued'},2);
  api.rename('node','new',2);
  api.retire('node',2);
  assert.throws(()=>old.reregister('node'));
  assert.throws(()=>old.reregister('node',1));
  assert.equal(read().status,'retired');
  assert.equal(api.reregister('node',2).generation,3);
  assert.equal(read().label,'new');
});

test('task reports keep their original time and cannot inherit readiness from a replacement',t=>{
  const {api,tick,db}=setup(t);
  api.pair('node');
  const task={deviceId:'node',taskId:'original'};
  for (const state of ['queued','running','awaiting_approval']) api.recordTask({...task,state});
  const read=()=>api.snapshot().tasks[0];
  assert.equal(read().deviceStatus,'unobserved');
  const source=api.observer('node');
  source.report(sample);
  assert.equal(read().deviceStatus,'ready');
  tick(110);
  assert.equal(read().deviceStatus,'stale');
  source.report({...sample,sequence:2,connected:false});
  assert.equal(read().deviceStatus,'disconnected');
  api.retire('node');
  assert.equal(read().deviceStatus,'retired');
  api.reregister('node');
  api.pair('node',2);
  api.observer('node',2).report(sample);
  api.recordTask({deviceId:'node',taskId:'current',state:'queued'},2);
  const reopened=fleet(db,{...settings,now:()=>110});
  const [old,current]=reopened.snapshot().tasks;
  assert.equal(old.deviceStatus,'previous-enrollment');
  assert.equal(old.state,'awaiting_approval');
  assert.equal(old.updatedAt,100);
  assert.equal(current.deviceStatus,'ready');
  assert.equal(current.updatedAt,110);
});
