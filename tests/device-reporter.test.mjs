import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {ProjectRegistry} from '../packages/runtime/src/projects.mjs';

async function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'fleet-report-'));
  const registry=new ProjectRegistry(join(root,'state'));
  t.after(()=>{registry.close();rmSync(root,{recursive:true,force:true});});
  const realm=randomUUID();
  async function link(label) {
    const folder=join(root,label);
    mkdirSync(folder);
    const {id}=await registry.addProject(folder);
    const binding=await registry.bindCheckout(id,realm);
    return {id,binding};
  }
  const a=await link('a'), b=await link('b');
  await registry.realmDevices(a.id,'register',['builder','execution-only','Builder']);
  await registry.realmDevices(a.id,'pair',['builder']);
  return {registry,a,b,state:join(root,'state')};
}

test('report capability cannot read history and expires on re-login, revocation or unlink',async t=>{
  const {registry,a}=await fixture(t);
  const controller=new AbortController();
  let allowed=true;
  const grant={deviceId:'builder',generation:1,signal:controller.signal,
    authorize:scope=>allowed && scope.checkoutId===a.binding.checkoutId && scope.operation==='report'};
  const open=()=>registry.deviceReporter(a.id,grant);
  const old=await open();
  assert.deepEqual(Object.keys(old),['report']);
  const sample={sequence:1,connected:true,permissionReady:true,version:'v1',details:'PRIVATE'};
  await old.report(sample);
  const snapshot=()=>registry.realmDevices(a.id);
  assert.equal((await snapshot()).devices[0].status,'ready');
  assert.ok(!JSON.stringify(await snapshot()).includes('PRIVATE'));
  await assert.rejects(registry.deviceReporter(a.id,{...grant,generation:2}));
  await old.report({...sample,sequence:2});
  const session=await open();
  await assert.rejects(old.report({...sample,sequence:3}));
  await session.report(sample);
  allowed=false;
  assert.equal((await snapshot()).devices[0].status,'unobserved');
  await assert.rejects(session.report(sample));
  allowed=true;
  await assert.rejects(session.report({...sample,sequence:2}));
  const active=await open();
  await active.report(sample);
  controller.abort();
  const revoked=(await snapshot()).devices[0];
  assert.equal(revoked.status,'unobserved');
  assert.equal(revoked.version,null);
  assert.deepEqual(revoked.permissions,[]);
  await assert.rejects(active.report({...sample,sequence:2}));
  const fresh=await registry.deviceReporter(a.id,{...grant,signal:new AbortController().signal});
  registry.unlinkCheckout(a.id,a.binding.checkoutId);
  await registry.bindCheckout(a.id,a.binding.realmId,a.binding.logicalProjectId);
  await assert.rejects(fresh.report(sample));
});

test('controller task telemetry requires linked parent, current device and selected project',async t=>{
  const {registry,a,b}=await fixture(t);
  const {taskId:parent}=await registry.projectTasks(a.id,'create',['Parent']);
  const {taskId:child}=await registry.projectTasks(a.id,'create',['Child']);
  const update={deviceId:'builder',generation:1,state:'queued',taskId:parent};
  await assert.rejects(registry.recordDeviceTask(b.id,update));
  await assert.rejects(registry.recordDeviceTask(a.id,{...update,generation:2}));
  await registry.recordDeviceTask(a.id,update);
  const dependent={...update,taskId:child,parentTaskId:parent};
  await assert.rejects(registry.recordDeviceTask(a.id,dependent));
  await registry.projectTasks(a.id,'link',[parent,child,'parent']);
  for (const state of ['queued','running','awaiting_approval']) {
    await registry.recordDeviceTask(a.id,{...dependent,state});
  }
  const pending=(await registry.realmDevices(a.id)).tasks;
  assert.equal(pending[1].state,'awaiting_approval');
  assert.equal(pending[1].parentTaskId,parent);
  assert.deepEqual((await registry.realmDevices(b.id)).tasks,[]);
  await registry.recordDeviceTask(a.id,{...dependent,state:'failed',failure:'APPROVAL_TIMEOUT'});
  assert.equal((await registry.realmDevices(a.id)).tasks[1].failure,'APPROVAL_TIMEOUT');
});

test('an older controller disconnect cannot clear a newer connection',async t=>{
  const {registry,a,state}=await fixture(t);
  const controller=new AbortController();
  const grant={deviceId:'builder',generation:1,signal:controller.signal,authorize:()=>true};
  const old=await registry.deviceReporter(a.id,grant);
  const sample={sequence:1,connected:true,permissionReady:true,version:'v1'};
  await old.report(sample);
  const other=new ProjectRegistry(state);
  try {
    const next=await other.deviceReporter(a.id,{...grant,signal:new AbortController().signal});
    await next.report({...sample,version:'v2'});
    controller.abort();
    assert.equal((await registry.realmDevices(a.id)).devices[0].version,'v2');
  } finally {
    other.close();
  }
  assert.equal((await registry.realmDevices(a.id)).devices[0].status,'unobserved');
});
