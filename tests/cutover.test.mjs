import {readParity} from '../packages/runtime/src/cutover-parity.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,rmSync} from 'node:fs';
import {cutover,resumeCutover} from '../packages/runtime/src/cutover.mjs';

const scope={realmId:'fixture',logicalProjectId:'demo',feature:'approval'};
const job={writer:'legacy',epoch:1,command:'one',inputDigest:'a'.repeat(64),decision:'approved'};
const finished=[{id:job.command,inputDigest:job.inputDigest,decision:'approved'}];
const rejected=['denied','expired'].map(decision=>({id:decision,inputDigest:job.inputDigest,decision}));
function snapshots(api,rows=[]) {
  const reader=source=>checkpoint=>({...checkpoint,source,complete:true,count:rows.length,rows});
  return readParity(api,scope,reader('legacy'),reader('organis')).snapshots;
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
  api.change('organis',snapshots(api,rejected),rejected);
  assert.equal(open({feature:'skills'}).api.status().writer,'legacy');
  assert.equal(open({realmId:'second'}).api.status().writer,'legacy');
  assert.equal(open({logicalProjectId:'second'}).api.status().writer,'legacy');
});

test('unconfirmed dispatch survives restart and blocks rollback until exact receipt',t=>{
  const open=setup(t);
  const {api,db}=open();
  api.change('organis',snapshots(api),[]);
  const req={...job,writer:'organis',epoch:2};
  const issued=api.begin(req);
  assert.equal(issued.dispatch,true);
  db.close();
  const resumed=open().api;
  assert.equal(resumed.unresolved()[0].attempt,issued.attempt);
  assert.deepEqual(resumed.begin(req),{dispatch:false,state:'uncertain'});
  assert.throws(()=>resumed.change('legacy',snapshots(resumed,finished),finished));
  const receipt={...req,attempt:issued.attempt,outcome:'applied'};
  for (const changed of [{attempt:'late'},{epoch:1},{outcome:'timeout'}]) {
    assert.throws(()=>resumed.reconcile({...receipt,...changed}));
  }
  assert.ok(resumed.reconcile(receipt));
  assert.deepEqual(resumed.unresolved(),[]);
  resumed.change('legacy',snapshots(resumed,finished),finished);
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

test('a lost dispatch record cannot reauthorize the same command',t=>{
  const open=setup(t);
  const {api,db}=open();
  assert.equal(api.begin(job).dispatch,true);
  db.exec('DELETE FROM cutover_command');
  assert.throws(()=>api.begin(job));
  assert.throws(()=>api.unresolved());
  assert.throws(()=>open());
});

test('incomplete authority cannot silently reset its owner, command table or switch history',t=>{
  for (const sql of ['DELETE FROM cutover_owner','DROP TABLE cutover_command',
    'DELETE FROM cutover_history',"UPDATE cutover_owner SET writer='legacy'"]) {
    const open=setup(t);
    const {api,db}=open();
    api.change('organis',snapshots(api),[]);
    db.exec(sql);
    const before=db.prepare('SELECT total_changes() AS n').get().n;
    assert.throws(()=>open());
    assert.equal(db.prepare('SELECT total_changes() AS n').get().n,before);
    if(sql.startsWith('DROP')) assert.equal(db.prepare(
      "SELECT 1 FROM sqlite_master WHERE name='cutover_command'").get(),undefined);
  }
});

function separate(t) {
  const dir=mkdtempSync(join(tmpdir(),'writer-checkpoint-'));
  const handles=[];
  t.after(()=>{
    for (const db of handles) if (db.isOpen) db.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const file=name=>join(dir,name+'.sqlite');
  const open=name=>{
    const db=new DatabaseSync(file(name));
    handles.push(db);
    return db;
  };
  const db=open('journal'), witness=open('latest');
  const api=cutover(db,scope,witness);
  return {db,witness,api,open,file};
}

test('an intact pre-dispatch backup and an already-open fork cannot repeat a grant',t=>{
  const {api,db,witness,open,file}=separate(t);
  db.prepare('VACUUM INTO ?').run(file('old'));
  const old=open('old');
  const fork=resumeCutover(old,scope,witness);
  assert.deepEqual(fork.status(),api.status());
  const issued=api.begin(job);
  assert.equal(issued.dispatch,true);
  assert.throws(()=>fork.begin(job),/cutover/);
  assert.throws(()=>resumeCutover(old,scope,witness),/cutover/);
  assert.throws(()=>cutover(old,scope),/cutover/);
  assert.equal(old.prepare('SELECT count(*) AS n FROM cutover_command').get().n,0);
  db.close();
  witness.close();
  const latest=open('latest'),current=open('journal');
  const recovered=resumeCutover(current,scope,latest);
  assert.equal(recovered.begin(job).dispatch,false);
  recovered.reconcile({...job,attempt:issued.attempt,outcome:'applied'});
  recovered.change('organis',snapshots(recovered,finished),finished);
  recovered.change('legacy',snapshots(recovered,finished),finished);
  assert.deepEqual(resumeCutover(current,scope,latest).begin({...job,epoch:3}),
    {dispatch:false,state:'applied'});
});

test('same revision with different content and missing or unsafe checkpoints fail closed',t=>{
  const {api,db,witness,open}=separate(t);
  assert.throws(()=>resumeCutover(db,scope));
  assert.throws(()=>resumeCutover(db,scope,db));
  assert.throws(()=>resumeCutover(db,scope,open('journal')));
  assert.throws(()=>resumeCutover(db,scope,open('unrelated')));
  assert.throws(()=>cutover(open('replacement'),scope,witness));
  witness.exec('BEGIN');
  assert.throws(()=>api.begin(job),/cutover/);
  witness.exec('ROLLBACK; PRAGMA synchronous=NORMAL');
  assert.throws(()=>api.begin(job),/cutover/);
  witness.exec('PRAGMA synchronous=FULL');
  assert.equal(api.begin(job).dispatch,true);
  db.exec("UPDATE cutover_command SET command='another'");
  assert.throws(()=>api.begin(job),/cutover/);
  assert.throws(()=>resumeCutover(db,scope,witness),/cutover/);
});

test('failed independent write rolls back and failed local commit blocks recovery',t=>{
  const {api,db,witness,open}=separate(t);
  witness.exec('PRAGMA query_only=ON');
  assert.throws(()=>api.begin(job),/readonly/);
  witness.exec('PRAGMA query_only=OFF');
  assert.equal(api.status().revision,0);
  db.exec('PRAGMA journal_mode=DELETE; PRAGMA busy_timeout=0');
  const reader=open('journal');
  reader.exec('BEGIN; SELECT * FROM cutover_owner');
  try { assert.throws(()=>api.begin(job),/locked/); }
  finally { reader.exec('ROLLBACK'); }
  assert.equal(db.prepare('SELECT count(*) AS n FROM cutover_command').get().n,0);
  assert.throws(()=>api.begin(job),/cutover/);
  assert.throws(()=>resumeCutover(db,scope,witness),/cutover/);
});

test('a competing copy advancing the checkpoint during a switch wins only once',t=>{
  const {api,db,witness,open,file}=separate(t);
  db.prepare('VACUUM INTO ?').run(file('fork'));
  const fork=open('fork');
  const peer=resumeCutover(fork,scope,witness);
  const pair=snapshots(peer);
  let issued;
  const overlapping={...pair,get legacy(){
    issued??=api.begin(job);
    return pair.legacy;
  }};
  assert.throws(()=>peer.change('organis',overlapping,[]),/cutover/);
  assert.equal(issued.dispatch,true);
  assert.equal(fork.prepare('SELECT count(*) AS n FROM cutover_history').get().n,0);
  assert.equal(api.begin(job).dispatch,false);
  assert.equal(api.unresolved().length,1);
});

test('the documented offline writer drill survives a lost reply and returns to legacy',async t=>{
  const {spawnSync}=await import('node:child_process');
  const {readdirSync}=await import('node:fs');
  const temp=mkdtempSync(join(tmpdir(),'switch drill '));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const run=spawnSync(process.execPath,['scripts/cutover-drill.mjs'],{
    env:{...process.env,TMPDIR:temp,TMP:temp,TEMP:temp},timeout:20000,encoding:'utf8'
  });
  assert.equal(run.status,0,run.stderr);
  assert.deepEqual(JSON.parse(run.stdout),{
    synthetic:true,features:5,decisions:3,lostReplyBlocked:true,missingRowDetected:true,
    effects:1,unresolved:0,writer:'legacy'
  });
  assert.deepEqual(readdirSync(temp),[]);
});
