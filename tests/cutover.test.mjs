import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,rmSync} from 'node:fs';
import {cutover} from '../packages/runtime/src/cutover.mjs';

const scope={realmId:'fixture',logicalProjectId:'demo',feature:'approval'};
const job={writer:'legacy',epoch:1,command:'one',inputDigest:'a'.repeat(64),decision:'approved'};
function snapshots(api) {
  const {revision,epoch}=api.status();
  const row={...scope,revision,epoch,complete:true,count:3,digest:'b'.repeat(64)};
  return {legacy:{...row,source:'legacy'},organis:{...row,source:'organis'}};
}
function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'cutover-'));
  const connections=[];
  t.after(()=>{
    for(const db of connections) if(db.isOpen) db.close();
    rmSync(dir,{recursive:true,force:true});
  });
  return (overrides={})=>{
    const db=new DatabaseSync(join(dir,'state.sqlite'));
    connections.push(db);
    return {api:cutover(db,{...scope,...overrides}),db};
  };
}

test('read-only parity is scoped, complete and invalidated by intervening requests',t=>{
  const open=setup(t);
  const {api}=open();
  const pair=snapshots(api);
  assert.deepEqual(api.compare(pair),{equal:true,blocked:false});
  for (const change of [{count:2},{digest:'f'.repeat(64)},{complete:false},{realmId:'other'},{revision:9}]) {
    assert.throws(()=>api.change('organis',{...pair,organis:{...pair.organis,...change}}));
  }
  assert.equal(api.status().revision,0);
  for (const decision of ['denied','expired']) {
    const req={...job,command:decision};
    assert.equal(api.begin({...req,decision}).dispatch,false);
    assert.deepEqual(api.begin(req),{dispatch:false,state:decision});
  }
  assert.throws(()=>api.change('organis',pair));
  api.change('organis',snapshots(api));
  assert.equal(open({feature:'skills'}).api.status().writer,'legacy');
  assert.equal(open({realmId:'second'}).api.status().writer,'legacy');
  assert.equal(open({logicalProjectId:'second'}).api.status().writer,'legacy');
});

test('unconfirmed dispatch survives restart and blocks rollback until exact receipt',t=>{
  const open=setup(t);
  const {api,db}=open();
  api.change('organis',snapshots(api));
  const req={...job,writer:'organis',epoch:2};
  const issued=api.begin(req);
  assert.equal(issued.dispatch,true);
  db.close();
  const resumed=open().api;
  assert.equal(resumed.unresolved()[0].attempt,issued.attempt);
  assert.deepEqual(resumed.begin(req),{dispatch:false,state:'uncertain'});
  assert.throws(()=>resumed.change('legacy',snapshots(resumed)));
  const receipt={...req,attempt:issued.attempt,outcome:'applied'};
  for (const changed of [{attempt:'late'},{epoch:1},{outcome:'timeout'}]) {
    assert.throws(()=>resumed.reconcile({...receipt,...changed}));
  }
  assert.ok(resumed.reconcile(receipt));
  assert.deepEqual(resumed.unresolved(),[]);
  resumed.change('legacy',snapshots(resumed));
  assert.equal(resumed.reconcile(receipt),false);
  assert.throws(()=>resumed.begin(job));
  assert.throws(()=>resumed.begin(req));
  assert.deepEqual(resumed.begin({...job,epoch:3}),{dispatch:false,state:'applied'});
  assert.throws(()=>resumed.begin({...job,epoch:3,inputDigest:'c'.repeat(64)}));
});

test('competing writers fail closed and a confirmed non-start requires a fresh command',t=>{
  const open=setup(t);
  const a=open(), b=open();
  a.db.exec('BEGIN IMMEDIATE');
  try { assert.throws(()=>b.api.begin(job),/locked/); }
  finally { a.db.exec('ROLLBACK'); }
  const {attempt}=a.api.begin(job);
  assert.ok(b.api.reconcile({...job,attempt,outcome:'not-applied'}));
  assert.equal(a.api.begin(job).dispatch,false);
  assert.equal(b.api.begin({...job,command:'two'}).dispatch,true);
});
