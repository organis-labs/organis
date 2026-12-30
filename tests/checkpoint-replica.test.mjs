import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomUUID,randomBytes} from 'node:crypto';
import {checkpointReplica} from '../packages/runtime/src/checkpoint-replica.mjs';

function setup(t) {
  const root=mkdtempSync(join(tmpdir(),'replica-test-'));
  const path=join(root,'store.sqlite');
  const connections=[];
  t.after(()=>{
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(root,{recursive:true,force:true});
  });
  const ctrl={time:100,allowed:true};
  const body=randomBytes(128);
  const pin={ticket:randomUUID(),fingerprint:'a'.repeat(64),expires:200,target:'node',
    digest:createHash('sha256').update(body).digest('hex')};
  const signal=new AbortController().signal;
  function open(options={}) {
    const db=new DatabaseSync(path);
    connections.push(db);
    const api=checkpointReplica(db,{target:'node',maxBytes:128,now:()=>ctrl.time,
      grant:()=>ctrl.allowed ? pin : null,...options});
    return {db,stage:(bytes=body,scope={})=>api.stage({...pin,action:'stage',...scope},bytes,signal),
      read:(scope={})=>api.read({...pin,action:'read',...scope},signal),sweep:api.sweep};
  }
  return {pin,body,ctrl,open,...open()};
}

test('a replica rejects overwritten data, unrelated clients and modified grants across connections',t=>{
  const {db,stage,open,pin,body,ctrl}=setup(t);
  const other=open();
  assert.deepEqual(Buffer.from(stage()),body);
  assert.deepEqual(Buffer.from(other.stage()),body);
  assert.throws(()=>other.read({fingerprint:'b'.repeat(64)}));
  ctrl.allowed=false;
  assert.throws(()=>other.read());
  ctrl.allowed=true;
  pin.expires++;
  assert.throws(()=>other.read());
  pin.expires--;
  assert.throws(()=>other.stage(randomBytes(128)));
  assert.deepEqual(Buffer.from(other.read()),body);
  db.exec('UPDATE replica_body SET body=zeroblob(128)');
  assert.throws(()=>other.read());
  assert.throws(()=>stage());
  assert.throws(()=>open({target:'wrong'}));
});

test('capacity is shared and an observed deadline survives a rejected read, restart and wall clock rollback',t=>{
  const {db,stage,open,pin,ctrl}=setup(t);
  stage();
  const other=open();
  const first=pin.ticket;
  pin.ticket=randomUUID();
  assert.throws(()=>other.stage());
  const second=pin.ticket;
  pin.ticket=first;
  ctrl.time=pin.expires;
  assert.throws(()=>other.read());
  assert.equal(db.prepare('SELECT count(*) n FROM replica_body').get().n,0);
  db.close();
  other.db.close();
  ctrl.time--;
  const next=open();
  assert.throws(()=>next.stage());
  ctrl.time++;
  pin.ticket=second;
  pin.expires++;
  next.stage();
  ctrl.time++;
  next.sweep();
  assert.equal(next.db.prepare('SELECT count(*) n FROM replica_body').get().n,0);
});

test('a policy change during the write rolls back the replica and weak durability settings fail closed',t=>{
  const {pin,open,db,stage}=setup(t);
  let calls=0;
  const changing=open({grant:()=>++calls===1 ? pin : null});
  assert.throws(()=>changing.stage());
  assert.equal(calls,2);
  assert.equal(db.prepare('SELECT count(*) n FROM replica_body').get().n,0);
  db.exec('PRAGMA synchronous=OFF');
  assert.throws(()=>stage());
});

import {once} from 'node:events';
import {checkpointServer} from '../packages/runtime/src/checkpoint-transport.mjs';
import {statusCertificates} from './fixtures/status-certificates.mjs';

test('receiver collects idle replicas, retries after contention and sweeps before serving after restart',async t=>{
  const {db,stage,open,ctrl,pin,sweep}=setup(t);
  const other=open().db;
  const count=()=>db.prepare('SELECT count(*) n FROM replica_body').get().n;
  const listen=async server=>{
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
  };
  const close=server=>new Promise(resolve=>server.close(resolve));
  const credentials=statusCertificates().server;
  const settings={credentials,stage:()=>assert.fail(),authorize:()=>false,sweep,intervalMs:1000};
  const server=checkpointServer(settings);
  t.after(async ()=>{if (server.listening) await close(server);});
  t.mock.timers.enable({apis:['setInterval']});
  let failures=0;
  server.on('replicaSweepFailed',()=>failures++);
  stage();
  ctrl.time=pin.expires;
  assert.equal(count(),1);
  await listen(server);
  assert.equal(count(),0);
  pin.ticket=randomUUID();
  pin.expires=300;
  stage();
  ctrl.time=300;
  other.exec('BEGIN IMMEDIATE');
  try {
    t.mock.timers.tick(1000);
    assert.equal(failures,1);
    assert.equal(count(),1);
  } finally {other.exec('ROLLBACK');}
  t.mock.timers.tick(1000);
  assert.equal(count(),0);
  await close(server);
  pin.ticket=randomUUID();
  pin.expires=400;
  stage();
  ctrl.time=400;
  t.mock.timers.tick(2000);
  assert.equal(count(),1);
  await listen(server);
  assert.equal(count(),0);
  await close(server);
  assert.throws(()=>checkpointServer({...settings,intervalMs:0}));
});
