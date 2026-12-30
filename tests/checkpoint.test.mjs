import assert from 'node:assert/strict';
import {generateKeySync} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {checkpointStore,pressureGate,handlePressure} from '../packages/runtime/src/checkpoint.mjs';

const task={task:'one',attempt:'a',source:'first',target:'second',expires:5000};
const payload={plan:'fixture plan',conversation:'sample history',gitPatch:'example diff',completedTools:'tool result'};
function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'checkpoint-'));
  const path=join(dir,'db');
  const connections=[];
  t.after(()=>{
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const current={time:10,exit:null,allowed:true};
  const options={realm:'fixture',project:'demo',key:generateKeySync('aes',{length:256}),
    authorize:()=>current.allowed,stopped:row=>row.attempt===current.exit,now:()=>current.time};
  function open(overrides={}) {
    const db=new DatabaseSync(path);
    connections.push(db);
    return {store:checkpointStore(db,{...options,...overrides}),db};
  }
  return {current,open,...open()};
}

test('pressure blocks admission on warning, missing observations or unsafe disk space',()=>{
  const options={now:100,maxAgeMs:10,minDiskMiB:500,maxSwapMiBPerMinute:50};
  const sample={level:'normal',at:100,freeDiskMiB:1000,swapMiBPerMinute:0,treeMiB:64};
  const gate=fields=>pressureGate({...sample,...fields},options);
  assert.equal(gate({}).paused,false);
  for (const fields of [{at:89},{at:101},{treeMiB:-1},{level:'warning'},{swapMiBPerMinute:50}]) {
    assert.equal(gate(fields).paused,true);
  }
  assert.deepEqual(gate({level:'emergency',freeDiskMiB:200}),
    {level:'emergency',paused:true,checkpoint:true,localDisk:false});
  assert.equal(gate({level:'critical'}).checkpoint,true);
});

test('restart preserves scoped encrypted state and requires the correct stopped attempt',async t=>{
  const {store,db,current,open}=setup(t);
  const token=store.save(task,payload);
  assert.throws(()=>store.save({...task,attempt:'b'},payload));
  db.close();
  const restored=open().store;
  current.exit='other';
  await assert.rejects(restored.restore(token,'second'));
  current.exit='a';
  await assert.rejects(restored.restore(token,'third'));
  await assert.rejects(open({realm:'other'}).store.restore(token,'second'));
  await assert.rejects(open({key:generateKeySync('aes',{length:256})}).store.restore(token,'second'));
  await assert.rejects(restored.restore(token,'second',{transfer:bytes=>{
    assert.ok(!Buffer.from(bytes).includes(payload.conversation));
    bytes[13]^=1;
    return bytes;
  }}));
  assert.deepEqual(await restored.restore(token,'second'),payload);
  await assert.rejects(restored.restore(token,'second'));
  assert.throws(()=>restored.save(task,payload));
});

test('a blocked, delayed or revoked transfer cannot consume a backup',async t=>{
  const {store,current}=setup(t);
  current.exit='a';
  const token=store.save(task,payload);
  current.allowed=false;
  let calls=0;
  await assert.rejects(store.restore(token,'second',{transfer:()=>calls++}));
  assert.equal(calls,0);
  current.allowed=true;
  const late=Promise.withResolvers();
  let received;
  await assert.rejects(store.restore(token,'second',{timeoutMs:10,transfer:(bytes,signal)=>{
    received=bytes;
    signal.addEventListener('abort',()=>calls++);
    return late.promise;
  }}),/cancelled/);
  assert.equal(calls,1);
  late.resolve(received);
  const controller=new AbortController();
  const waiting=store.restore(token,'second',{signal:controller.signal,transfer:()=>new Promise(()=>{})});
  controller.abort();
  await assert.rejects(waiting,/cancelled/);
  await assert.rejects(store.restore(token,'second',{transfer:bytes=>{ current.allowed=false;return bytes; }}));
  current.allowed=true;
  assert.deepEqual(await store.restore(token,'second'),payload);
});

test('two independent connections cannot both accept the same restored state',async t=>{
  const {store,current,open}=setup(t);
  current.exit='a';
  const token=store.save(task,payload);
  const result=await Promise.allSettled([store.restore(token,'second'),open().store.restore(token,'second')]);
  assert.deepEqual(result.map(r=>r.status).sort(),['fulfilled','rejected']);
});

test('lease expiry during transfer keeps the original encrypted backup',async t=>{
  const {store,current,db}=setup(t);
  current.exit='a';
  const token=store.save(task,payload);
  await assert.rejects(store.restore(token,'second',{transfer:bytes=>{current.time=task.expires;return bytes;}}));
  const original=db.prepare('SELECT state,body FROM local_checkpoint WHERE ticket=?');
  const before=original.get(token);
  assert.equal(before.state,'saved');
  assert.throws(()=>store.save({...task,expires:6000},payload));
  assert.deepEqual(original.get(token),before);
  const replacement=store.save({...task,attempt:'b',expires:6000},payload);
  assert.deepEqual({...original.get(token)},{...before,state:'expired'});
  current.exit='b';
  assert.deepEqual(await store.restore(replacement,'second'),payload);
});

test('critical checkpoint bypasses a stalled cache transfer and respects disk floor',async t=>{
  const {store,current}=setup(t);
  const limits={now:100,maxAgeMs:10,minDiskMiB:500,maxSwapMiBPerMinute:50};
  const pending=Promise.withResolvers();
  let snapshots=0,transfers=0;
  const cache={spill(){ transfers++; return pending.promise; }};
  const handle=(level,extra={})=>handlePressure({level,at:100,freeDiskMiB:1000,
    swapMiBPerMinute:0,treeMiB:64,...extra},limits,{cache,spill:{idleMs:5,replicas:['a']},
    store,task,capture:()=>{ snapshots++; return payload; }});
  assert.equal(handle('normal').gate.paused,false);
  assert.equal(handle('critical',{at:1}).gate.level,'unknown');
  assert.equal(handle('emergency',{freeDiskMiB:10}).blocked,'insufficient-disk');
  assert.equal(snapshots,0);
  assert.equal(transfers,0);
  const warning=handle('warning');
  assert.equal(warning.gate.paused,true);
  const {ticket}=handle('critical');
  assert.equal(snapshots,1);
  assert.equal(transfers,1);
  current.exit='a';
  assert.deepEqual(await store.restore(ticket,'second'),payload);
  pending.resolve(null);
  assert.equal(await warning.transfer,null);
});

test('a clock rollback while restoring cannot consume the encrypted backup',async t=>{
  const {store,current}=setup(t);
  current.exit='a';
  const ticket=store.save(task,payload);
  await assert.rejects(store.restore(ticket,'second',{transfer:bytes=>{
    current.time--;
    return bytes;
  }}));
  current.time++;
  assert.deepEqual(await store.restore(ticket,'second'),payload);
});

test('reopening before save time or after observed expiry never sends the backup',async t=>{
  for (const expired of [false,true]) {
    const {store,current,open,db}=setup(t);
    current.exit='a';
    const ticket=store.save(task,payload);
    if (expired) {
      current.time=task.expires;
      await assert.rejects(store.restore(ticket,'second'));
    }
    db.close();
    current.time=expired ? task.expires-1 : 9;
    const reopened=open().store;
    let sent=0;
    await assert.rejects(reopened.restore(ticket,'second',{transfer:bytes=>{sent++;return bytes;}}));
    assert.equal(sent,0);
    if (!expired) {
      current.time=10;
      assert.deepEqual(await reopened.restore(ticket,'second'),payload);
    }
  }
});

test('expiry at final restore rolls back consumption but persists the deadline',async t=>{
  const {store,current,open,db}=setup(t);
  const ticket=store.save(task,payload);
  current.exit='a';
  const late=open({authorize:({action})=>{
    if (action==='restore') current.time=task.expires;
    return true;
  }});
  await assert.rejects(late.store.restore(ticket,'second'));
  assert.equal(late.db.isTransaction,false);
  const row=db.prepare('SELECT state,observed FROM local_checkpoint JOIN checkpoint_clock USING(ticket) WHERE ticket=?').get(ticket);
  assert.equal(row.state,'saved');
  assert.equal(row.observed,task.expires);
  current.time=task.expires-1;
  await assert.rejects(store.restore(ticket,'second'));
});

test('frozen wall time cannot renew a checkpoint after restart or timer loss',async t=>{
  for (const fault of ['elapsed','rollback','missing']) {
    const {open,current}=setup(t);
    let tick=100;
    const elapsed=()=>tick;
    const first=open({elapsed});
    const ticket=first.store.save(task,payload);
    if (fault==='missing') first.db.prepare('DELETE FROM checkpoint_clock WHERE ticket=?').run(ticket);
    first.db.close();
    current.exit='a';
    tick=fault==='rollback'?99: fault==='elapsed'?5090:101;
    let sent=0;
    const probe=()=>open({elapsed}).store.restore(ticket,'second',{transfer:bytes=>{sent++;return bytes;}});
    await assert.rejects(probe());
    tick=102;
    await assert.rejects(probe());
    assert.equal(sent,0);
  }
});

test('a wall jump followed by a stall cannot extend the shortened checkpoint window',async t=>{
  const {open,current}=setup(t);
  let tick=100;
  const {store}=open({elapsed:()=>tick});
  const ticket=store.save(task,payload);
  current.exit='a';
  current.time=4900;
  await assert.rejects(store.restore(ticket,'second',{transfer:bytes=>{tick+=100;return bytes;}}));
  assert.equal(open().db.prepare('SELECT state FROM local_checkpoint').get().state,'saved');
});

test('upgrading a wall-only ledger preserves the backup without minting a new deadline',async t=>{
  const {store,db,open,current}=setup(t);
  const ticket=store.save(task,payload);
  const backup=()=>db.prepare('SELECT body,state FROM local_checkpoint WHERE ticket=?').get(ticket);
  const before=backup();
  db.exec('ALTER TABLE checkpoint_clock DROP COLUMN tick; ALTER TABLE checkpoint_clock DROP COLUMN remaining');
  current.exit='a';
  let sends=0;
  await assert.rejects(open().store.restore(ticket,'second',{transfer:bytes=>{sends++;return bytes;}}));
  assert.equal(sends,0);
  assert.deepEqual(backup(),before);
  const next=open().store;
  const fresh=next.save({...task,task:'two',attempt:'b'},payload);
  current.exit='b';
  assert.deepEqual(await next.restore(fresh,'second'),payload);
});

test('a failed transfer records expiry before clock rollback and reopening',async t=>{
  for (const failure of ['disconnect','corrupt','abort']) {
    const {store,current,open,db}=setup(t);
    current.exit='a';
    const ticket=store.save(task,payload);
    const controller=new AbortController();
    await assert.rejects(store.restore(ticket,'second',{signal:controller.signal,transfer:bytes=>{
      current.time=task.expires;
      if (failure==='disconnect') throw new Error('offline');
      if (failure==='abort') controller.abort();
      return bytes.subarray(0,4);
    }}));
    assert.equal(db.prepare('SELECT state FROM local_checkpoint WHERE ticket=?').get(ticket).state,'saved');
    db.close();
    current.time=task.expires-1;
    let sent=0;
    await assert.rejects(open().store.restore(ticket,'second',{transfer:bytes=>{sent++;return bytes;}}));
    assert.equal(sent,0,failure);
  }
});

test('synchronous cancellation followed by a transport throw leaves no orphan rejection',async t=>{
  const {store,current}=setup(t);
  current.exit='a';
  const ticket=store.save(task,payload);
  const controller=new AbortController();
  await assert.rejects(store.restore(ticket,'second',{signal:controller.signal,transfer:()=>{
    controller.abort();
    throw new Error('offline');
  }}),/cancelled|offline/);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(await store.restore(ticket,'second'),payload);
});
