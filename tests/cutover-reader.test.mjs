import {claimControl,localClaims} from '../packages/runtime/src/local-claim.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {taskGraph} from '../packages/runtime/src/task-graph.mjs';
import {taskMemory} from '../packages/runtime/src/task-memory.mjs';

import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {Store} from '../packages/runtime/src/store.mjs';
import {cutover} from '../packages/runtime/src/cutover.mjs';
import {readParity} from '../packages/runtime/src/cutover-parity.mjs';
import {switchOfflineRecords,offlineReader,readSearchParity,readOfflineProjectParity} from '../packages/runtime/src/cutover-reader.mjs';

const scope={realmId:'demo',logicalProjectId:'app',feature:'control'};
const binding={hostId:'worker',realmId:'demo',logicalProjectId:'app',taskId:'task'};
const schema=`
  CREATE TABLE parity_checkpoint(snapshot TEXT PRIMARY KEY,source TEXT,hostId TEXT,
    realmId TEXT,logicalProjectId TEXT,feature TEXT,epoch INTEGER,revision INTEGER,
    complete INTEGER,total INTEGER,position INTEGER) STRICT;
  CREATE TABLE parity_rows(snapshot TEXT,payload TEXT) STRICT;`;
function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'read-parity-'));
  const handles=[];
  t.after(()=>{
    for (const db of handles.reverse()) db.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const store=new Store(dir);
  const legacyFile=join(dir,'legacy.sqlite');
  const legacy=new DatabaseSync(legacyFile);
  const journal=new DatabaseSync(':memory:');
  handles.push(store,legacy,journal);
  const api=cutover(journal,scope);
  for(const [source,db] of [['organis',store.db],['legacy',legacy]]) {
    db.exec(schema);
    db.prepare("INSERT INTO parity_checkpoint VALUES ('snapshot',?,'worker','demo','app','control',1,0,1,1,3)").run(source);
  }
  store.tx(()=>{
    for(const [id,project] of [['one','app'],['two','other']]) {
      store.run("INSERT INTO runs(id,state,task_id) VALUES (?,'queued','task')",id);
      store.addEvent(id,'run_created',{binding:{...binding,logicalProjectId:project}});
    }
    store.run("UPDATE runs SET state='awaiting_approval' WHERE id='one'");
    store.addEvent('one','approval_requested');
  });
  legacy.prepare("INSERT INTO parity_rows VALUES ('snapshot',?)")
    .run(JSON.stringify({id:'one',state:'awaiting_approval',sequence:3}));
  const left=offlineReader(legacyFile,{source:'legacy',hostId:'worker'});
  const right=offlineReader(store.path,{source:'organis',hostId:'worker',nativeControl:true});
  return {api,store,legacy,legacyFile,dir,handles,left,right,journal,compare:()=>readParity(api,scope,left,right)};
}

test('native Store and independent export agree without changing either database',t=>{
  const {api,store,legacy,compare}=setup(t);
  const versions=()=>[store.db,legacy].map(db=>db.prepare('pragma data_version').get().data_version);
  const before=versions();
  const pair=compare();
  assert.equal(pair.equal,true);
  assert.equal(pair.snapshots.organis.count,1);
  assert.deepEqual(versions(),before);
  assert.equal(api.change('organis',pair.snapshots).epoch,2);
  assert.throws(compare,/checkpoint/);
  legacy.exec('UPDATE parity_checkpoint SET epoch=2');
  assert.throws(compare,/checkpoint/);
  store.db.exec('UPDATE parity_checkpoint SET epoch=2');
  assert.equal(api.change('legacy',compare().snapshots).epoch,3);
});

test('stale journal position, retained ownership and mismatched bindings block a switch',t=>{
  for(const sql of [
    "UPDATE runs SET ownership_retained=1 WHERE id='one'",
    "UPDATE runs SET task_id='other' WHERE id='one'",
    "DELETE FROM runs WHERE id='one'",
    "UPDATE events SET data='{}' WHERE sequence=1",
    "UPDATE parity_checkpoint SET position=2",
    "UPDATE parity_checkpoint SET hostId='elsewhere'",
    "INSERT INTO parity_checkpoint SELECT 'copy',source,hostId,realmId,logicalProjectId,feature,epoch,revision,complete,total,position FROM parity_checkpoint"
  ]) {
    const {store,compare}=setup(t);
    store.db.exec('BEGIN; '+sql+'; COMMIT');
    assert.throws(compare,/checkpoint/);
  }
});

test('missing, incomplete and truncated exports never masquerade as a current view',t=>{
  const {api,legacy,dir,right,compare}=setup(t);
  const missing=join(dir,'absent.sqlite');
  assert.throws(()=>readParity(api,scope,offlineReader(missing,{source:'legacy',hostId:'worker'}),right));
  assert.equal(existsSync(missing),false);
  legacy.exec('UPDATE parity_checkpoint SET complete=0');
  assert.throws(compare,/checkpoint/);
  legacy.exec('UPDATE parity_checkpoint SET complete=1; DELETE FROM parity_rows');
  assert.throws(compare,/checkpoint/);
  assert.equal(api.status().epoch,1);
});

test('offline exports compare persisted per-feature checkpoints independently',t=>{
  const {legacy,store,left}=setup(t);
  const right=offlineReader(store.path,{source:'organis',hostId:'worker'});
  const digest='a'.repeat(64);
  for (const [feature,item] of Object.entries({
    skills:{version:'1.0',manifestDigest:digest},
    search:{rank:0,contentDigest:digest},
    handoff:{sequence:1,contentDigest:digest},
    approval:{decision:'denied',inputDigest:digest}
  })) {
    const project={...scope,feature};
    const api=cutover(newJournal(t),project);
    for(const [source,db] of [['legacy',legacy],['organis',store.db]]) {
      db.prepare("INSERT INTO parity_checkpoint VALUES (?,?,'worker','demo','app',?,1,0,1,1,0)")
        .run(feature,source,feature);
      db.prepare('INSERT INTO parity_rows VALUES (?,?)').run(feature,JSON.stringify({id:'same',...item}));
    }
    const compare=()=>readParity(api,project,left,right);
    const match=compare();
    assert.equal(match.equal,true);
    const receipts=feature==='approval'?[{id:'same',...item}]:undefined;
    api.change('organis',match.snapshots,receipts);
    assert.throws(compare,/checkpoint/);
    for(const db of [legacy,store.db]) db.prepare('UPDATE parity_checkpoint SET epoch=2,revision=? WHERE feature=?').run(api.status().revision,feature);
    assert.equal(api.change('legacy',compare().snapshots,receipts).writer,'legacy');
  }
});
function newJournal(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  return db;
}

function handoffPair(t) {
  const {legacy,store,left,legacyFile}=setup(t);
  const project={...scope,feature:'handoff'};
  const db=store.db;
  const api=cutover(newJournal(t),project);
  const memory=taskMemory(db,project);
  const graph=taskGraph(db,project);
  const makeEvent=()=>({eventId:randomUUID(),status:'interrupted',goal:'private goal',
    decision:'keep',rationale:'still needed',files:['local.md'],
    verification:{command:'example',result:'not-run'},unresolved:[],next:['inspect'],
    commit:'b'.repeat(40),changes:'clean'});
  const refs=[];
  const exportEvent=(id,title,event,parents,sequence)=>{
    const contentDigest=createHash('sha256')
      .update(JSON.stringify(['handoff-v1',id,title,event,parents])).digest('hex');
    legacy.prepare("INSERT INTO parity_rows VALUES ('memory',?)")
      .run(JSON.stringify({id:event.eventId,sequence,contentDigest}));
  };
  for (const title of ['first','second']) {
    const event=makeEvent();
    const {taskId}=graph.createTask(title);
    memory.append(taskId,event);
    refs.push({taskId,eventId:event.eventId});
    exportEvent(taskId,title,event,[],refs.length);
    const outside={...project,logicalProjectId:'elsewhere'};
    const foreign=taskGraph(db,outside).createTask('outside');
    taskMemory(db,outside).append(foreign.taskId,makeEvent());
  }
  const child=memory.derive({parents:refs,eventId:randomUUID(),title:'merged',
    decision:'combine',rationale:'reviewed',next:[]});
  const {taskId,...event}=memory.get(child.taskId,child.eventId);
  exportEvent(taskId,'merged',event,refs,3);
  for (const [source,client] of [['organis',db],['legacy',legacy]]) {
    client.prepare("INSERT INTO parity_checkpoint VALUES ('memory',?,'worker','demo','app','handoff',1,0,1,3,5)").run(source);
  }
  const right=offlineReader(store.path,{source:'organis',hostId:'worker',nativeHandoff:true});
  return {db,refs,api,store,legacy,legacyFile,compare:()=>readParity(api,project,left,right)};
}

test('native handoff parity binds the task, order and both origins without returning text',t=>{
  const {db,refs,api,compare}=handoffPair(t);
  const version=()=>db.prepare('PRAGMA data_version').get().data_version;
  const before=version();
  const pair=compare();
  assert.equal(version(),before);
  assert.equal(pair.equal,true);
  assert.equal(pair.snapshots.organis.count,3);
  assert.doesNotMatch(JSON.stringify(pair),/private goal|local[.]md/);
  db.prepare("UPDATE graph_tasks SET title='edited' WHERE id=?").run(refs[0].taskId);
  assert.equal(compare().equal,false);
  db.prepare("UPDATE graph_tasks SET title='first' WHERE id=?").run(refs[0].taskId);
  db.prepare('UPDATE task_origins SET parents=?').run(JSON.stringify([...refs].reverse()));
  const mismatch=compare();
  assert.equal(mismatch.equal,false);
  assert.throws(()=>api.change('organis',mismatch.snapshots));
  db.prepare('UPDATE task_origins SET parents=?').run(JSON.stringify(refs));
  assert.equal(api.change('organis',compare().snapshots).writer,'organis');
});

test('native handoff parity rejects damaged links, missing origins and stale snapshots',t=>{
  for(const sql of [
    "DELETE FROM graph_edges WHERE kind='derived'",
    "UPDATE task_origins SET parents='[]'",
    "UPDATE parity_checkpoint SET position=4 WHERE feature='handoff'",
    "UPDATE parity_checkpoint SET total=4 WHERE feature='handoff'"
  ]) {
    const {db,compare}=handoffPair(t);
    db.exec(sql);
    assert.throws(compare,/Inconsistent handoff/);
  }
  const {db,compare}=handoffPair(t);
  db.exec('DELETE FROM task_origins');
  assert.equal(compare().equal,false);
});


function approvalPair(t,decisions) {
  const {legacy,store,left,legacyFile}=setup(t);
  const db=store.db;
  const project={...scope,feature:'approval'};
  const api=cutover(newJournal(t),project);
  const target='worker',controller='reviewer';
  const requests=decisions.map((decision,i)=>({command:'cmd'+i,requester:'operator',
    task:'task'+i,target,controller,artifact:'fixture',args:['private input'],expires:100}));
  const claimTarget={...project,target,controller,generation:1,requests};
  claimControl(db,target).enroll(controller);
  let time=1;
  const claims=localClaims(db,{target,controller,generation:1,now:()=>time,elapsed:()=>time,
    permitted:()=>true,verifyExit:()=>true});
  for (const [i,decision] of decisions.entries()) {
    const request=requests[i];
    claims.submit(request);
    if (decision==='denied') claims.reject(request);
    if (decision==='expired') { time=100; claims.approve(request); time=1; }
    if (decision==='revoked') claims.revoke(request);
    if (decision==='cancelled') claims.cancel(request);
    if (['approved','waiting','claimed','cancelling'].includes(decision)) claims.approve(request);
    if (['approved','claimed','cancelling'].includes(decision)) {
      const {attempt}=claims.claim(request);
      if (decision==='approved') claims.stopped(request,attempt);
      if (decision==='cancelling') claims.cancel(request);
    }
    const inputDigest=createHash('sha256').update(JSON.stringify([1,request.command,
      request.requester,request.task,target,controller,request.artifact,request.args,100])).digest('hex');
    legacy.prepare("INSERT INTO parity_rows VALUES ('claims',?)").run(
      JSON.stringify({id:request.command,decision:['pending','waiting','claimed','cancelling'].includes(decision)
        ? 'approved' : decision,inputDigest}));
  }
  for (const [source,client] of [['organis',db],['legacy',legacy]]) {
    client.prepare("INSERT INTO parity_checkpoint VALUES ('claims',?,'worker','demo','app','approval',1,0,1,?,1)")
      .run(source,requests.length);
  }
  const reader=overrides=>offlineReader(store.path,{source:'organis',hostId:target,
    claimTarget:{...claimTarget,...overrides}});
  const change=(digest,approve,target='organis')=>switchOfflineRecords(api,project,{
    legacy:{file:legacyFile,hostId:'worker'},organis:{file:store.path,hostId:'worker',claimTarget},
    digest,target},approve);
  return {api,db,requests,reader,legacy,change,compare:(right=reader())=>readParity(api,project,left,right)};
}

test('native claim parity compares five final outcomes without exposing arguments',t=>{
  const {api,db,legacy,compare,reader,requests}=approvalPair(t,['approved','denied','expired','revoked','cancelled']);
  const pinned=reader();
  const pair=compare(pinned);
  assert.equal(pair.equal,true);
  assert.equal(pair.snapshots.organis.count,5);
  assert.ok(!JSON.stringify(pair).includes('private input'));
  requests[0].args[0]='different';
  assert.throws(()=>compare(),/claim/);
  assert.equal(compare(pinned).equal,true);
  db.exec("UPDATE local_claim SET state='revoked' WHERE state='rejected'");
  const changed=compare(pinned);
  assert.equal(changed.equal,false);
  assert.throws(()=>api.change('organis',changed.snapshots));
  db.exec("UPDATE local_claim SET state='rejected' WHERE command='cmd1'");
  assert.throws(()=>api.change('organis',compare(pinned).snapshots),/stale/);
  assert.equal(api.change('organis',compare(pinned).snapshots,approvalCommands(legacy)).writer,'organis');
});

test('unresolved claim states cannot pass approval cutover',t=>{
  for (const state of ['pending','waiting','claimed','cancelling']) {
    const {compare,api}=approvalPair(t,[state]);
    assert.throws(()=>compare(),/claim/);
    assert.equal(api.status().writer,'legacy');
  }
});

test('native claims refuse missing scope, mixed generations, retained locks and partial lists',t=>{
  for (const sql of [
    "UPDATE local_claim SET attempt=NULL WHERE state='finished'",
    "UPDATE local_claim_scope SET generation=2",
    "UPDATE local_control SET ready=0",
    "UPDATE local_claim SET task='other'",
    "DELETE FROM local_claim_scope",
    "INSERT INTO local_checkout_writer VALUES ('checkout','cmd0')",
    "INSERT INTO local_directory_writer VALUES ('worker','1:2','cmd0')"
  ]) {
    const {compare,db}=approvalPair(t,['approved']);
    db.exec(sql);
    assert.throws(()=>compare(),/claim/);
  }
  const {reader,compare,requests}=approvalPair(t,['denied','expired']);
  assert.throws(()=>compare(reader({requests:requests.slice(1)})),/claim/);
  assert.throws(()=>compare(reader({realmId:'another'})),/claim/);
  assert.throws(()=>reader({requests:[requests[0],requests[0]]}),/claim/);
});

function searchPair(t,mode='automatic') {
  const {legacy,store,dir}=setup(t);
  const project={...scope,feature:'search'};
  const db=store.db;
  const api=cutover(newJournal(t),project);
  const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const graph=taskGraph(db,project);
  const memory=taskMemory(db,project);
  const {taskId}=graph.createTask('review');
  const other=graph.createTask('related').taskId;
  const failure=mode==='failure';
  const omitted=mode==='omitted' || mode==='stale-count';
  const record=(id,goal)=>{
    const eventId=randomUUID();
    memory.append(id,{eventId,status:'interrupted',goal,decision:'pause',rationale:'review',
      files:['private.txt'],verification:{command:'private command',result:failure && goal==='old'?'fail':'pass'},
      unresolved:omitted && id===other?['x'.repeat(321),'private context']:[],next:[],commit:'c'.repeat(40),changes:'clean'});
    return eventId;
  };
  const old=record(taskId,'old');
  const current=record(taskId,'context');
  const second=record(other,omitted?'notice':'context');
  const automatic=!['manual','stale-manual'].includes(mode);
  const selected=automatic?[]:[old];
  const dismissed=['dismiss','old-dismiss','guided-dismiss'].includes(mode)?[current]:[];
  const byteBudget=mode==='empty'?2:4096;
  const guided=mode==='guided' || mode==='guided-dismiss';
  const request={taskId,query:guided?'맥락':'context',byteBudget,automatic,selected,dismissed,
    ...(failure?{latestFailure:true}:{}),...(guided?{matchAll:true,alternatives:['context']}: {})};
  const filtered=dismissed.length && mode!=='old-dismiss';
  const paged=mode==='paged';
  if (paged) request.candidatePage=2;
  const key=hash([paged?'summary-v5':failure?'summary-v4':filtered?'summary-v3':guided?'summary-v2':'summary-v1',project.realmId,project.logicalProjectId,taskId,
    request.query,byteBudget,automatic,selected,dismissed,...(paged?[false,[],false,2]:failure?[false,[],true]:guided?[true,['context']]:filtered?[false,[]]:[])]);
  const entries=paged||mode==='empty'?[]:!automatic||failure?[old]:dismissed.length?[second]:[current,second];
  for(const [source,client] of [['organis',db],['legacy',legacy]]) {
    client.prepare("INSERT INTO parity_checkpoint VALUES (?,?,'worker','demo','app','search',1,0,1,?,3)")
      .run(key,source,entries.length);
  }
  for (const [rank,id] of entries.entries()) {
    const goal=id===old?'old':omitted && id===second?'notice':'context';
    const contentDigest=hash([key,id===second?other:taskId,goal+'\npause\nreview\n',
      id===old||guided?[]:['context'],id!==second,id!==old,...(guided?[['context']]:[]),
      ...(omitted && id===second?[['open-items',2,mode==='stale-count'?1:2,true]]:[]),
      ...(id===old && mode!=='stale-manual'?[['superseded',failure?'fail':'pass']]:[])]);
    legacy.prepare('INSERT INTO parity_rows VALUES (?,?)').run(key,JSON.stringify({id,rank,contentDigest}));
  }
  const inputs={
    legacy:{file:join(dir,'legacy.sqlite'),hostId:'worker'},
    organis:{file:store.path,hostId:'worker'},request};
  const compare=(adjust={})=>readSearchParity(api,project,{...inputs,request:{...request,...adjust}});
  return {compare,api,legacy,db,current,second,taskId,record,inputs};
}

test('search parity uses omitted-item matches and rejects conflicting omission counts',async t=>{
  for (const mode of ['omitted','stale-count']) {
    const {compare}=searchPair(t,mode);
    const result=await compare();
    assert.equal(result.equal,mode==='omitted');
    assert.doesNotMatch(JSON.stringify(result),/private context|notice/);
  }
});

test('native summary parity respects rank, manual older evidence, dismissal and byte limits',async t=>{
  for(const [mode,count] of [['automatic',2],['manual',1],['dismiss',1],['guided-dismiss',1],['empty',0]]) {
    const {compare,api}=searchPair(t,mode);
    const match=await compare();
    assert.equal(match.equal,true);
    assert.equal(match.snapshots.organis.count,count);
    assert.doesNotMatch(JSON.stringify(match),/context|private|pause/);
    assert.equal(api.change('organis',match.snapshots).writer,'organis');
  }
});

test('automatic dismissal rejects an export from before candidate filtering',async t=>{
  await assert.rejects(searchPair(t,'old-dismiss').compare(),/checkpoint/);
});

test('even empty summaries reject a changed query, task, budget, dismissal or journal',async t=>{
  const {compare,current,taskId,record}=searchPair(t,'empty');
  for (const change of [{query:'other'},{taskId:randomUUID()},{byteBudget:3},{dismissed:[current]},
    {automatic:false,selected:[current]}]) await assert.rejects(compare(change),/checkpoint/);
  record(taskId,'new');
  await assert.rejects(compare(),/checkpoint/);
});

test('search results cannot survive a ranking mismatch or an intervening command',async t=>{
  const {compare,legacy,api}=searchPair(t);
  legacy.exec("UPDATE parity_rows SET payload=json_set(payload,'$.rank',1-json_extract(payload,'$.rank')) WHERE snapshot!='snapshot'");
  const mismatch=await compare();
  assert.equal(mismatch.equal,false);
  assert.throws(()=>api.change('organis',mismatch.snapshots));
  const pending=compare();
  api.begin({command:'new',inputDigest:'e'.repeat(64),writer:'legacy',epoch:1,decision:'denied'});
  await assert.rejects(pending,/stale/);
});

test('summary parity refuses a foreign project header even when both results are empty',async t=>{
  const {compare,legacy}=searchPair(t,'empty');
  legacy.exec("UPDATE parity_checkpoint SET logicalProjectId='foreign' WHERE feature='search'");
  await assert.rejects(compare(),/checkpoint/);
});

import {readDirectoryParity,reviewOfflineSearch,switchOfflineSearch} from '../packages/runtime/src/cutover-reader.mjs';

function directoryFixture(t,empty=false) {
  const {store,legacy,dir,handles}=setup(t);
  const journal=new DatabaseSync(':memory:');
  const registry=new DatabaseSync(join(dir,'registry.sqlite'));
  handles.push(registry,journal);
  const search={...scope,feature:'search'};
  const authority=cutover(journal,search);
  const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
  const query=empty?'absent':'thread';
  const key=digest(['directory-v1','demo','app','worker','checkout','reg',query,100,null]);
  registry.exec(schema+`
    CREATE TABLE session_withdrawals(digest TEXT PRIMARY KEY) STRICT;
    CREATE TABLE local_registry(host_id TEXT);
    INSERT INTO local_registry VALUES('worker');
    CREATE TABLE checkout_links(registration TEXT,identity TEXT,realm TEXT,logical TEXT,checkout TEXT);
    INSERT INTO checkout_links VALUES('reg','identity','demo','app','checkout');
    CREATE TABLE projects(id TEXT,identity TEXT);
    INSERT INTO projects VALUES('reg','identity');
    CREATE TABLE graph_tasks(realm TEXT,project TEXT,id TEXT,title TEXT);
    INSERT INTO graph_tasks VALUES('demo','app','task','private title');`);
  store.tx(()=>{
    store.run("INSERT INTO runs(id,task_id,mode,updated_at) VALUES('extra','task','codex-read-only','2026-01-01T00:00:00Z')");
    store.addEvent('extra','run_created',{binding:{...binding,registrationId:'reg',checkoutId:'checkout'}});
    store.addEvent('extra','codex_turn_started',{threadId:'thread-id'});
  });
  for(const [db,source] of [[legacy,'legacy'],[registry,'organis'],[store.db,'organis']]) {
    db.prepare("INSERT INTO parity_checkpoint VALUES(?,?,'worker','demo','app','search',1,0,1,?,5)")
      .run(key,source,empty?0:1);
  }
  if(!empty) legacy.prepare('INSERT INTO parity_rows VALUES(?,?)').run(key,JSON.stringify({
    id:digest(['codex','thread-id']),rank:0,contentDigest:digest([key,'private title',Date.UTC(2026,0,1)])
  }));
  const inputs={
    legacy:{file:join(dir,'legacy.sqlite'),hostId:'worker'},
    organis:{file:store.path,registry:join(dir,'registry.sqlite'),hostId:'worker',
      registrationId:'reg',checkoutId:'checkout'},request:{query}};
  const compare=(options={})=>readDirectoryParity(authority,search,{...inputs,request:{query,...options}});
  return {store,registry,compare,legacy,inputs};
}

test('directory comparison uses actual run events and task titles without exporting them',t=>{
  const {registry,compare}=directoryFixture(t);
  const result=compare();
  assert.equal(result.equal,true);
  assert.doesNotMatch(JSON.stringify(result),/thread-id|private title/);
  registry.exec("UPDATE graph_tasks SET title='changed'");
  assert.equal(compare().equal,false);
});

test('an empty directory still pins query, provider, limit, registration identity and event cursor',t=>{
  const {store,compare}=directoryFixture(t,true);
  assert.equal(compare().equal,true);
  for(const change of [{query:'nothing'},{provider:'codex'},{limit:1},{checkoutId:'other'}])
    assert.throws(()=>compare(change));
  store.tx(()=>store.addEvent('extra','completed'));
  assert.throws(()=>compare());
});

test('offline directory rejects a committed registry change even for empty results',t=>{
  for(const statement of ["UPDATE projects SET identity='new'","DELETE FROM checkout_links",
    "UPDATE local_registry SET host_id='new'","UPDATE parity_checkpoint SET position=6"]) {
    const {registry,compare}=directoryFixture(t,true);
    registry.exec(statement);
    assert.throws(()=>compare());
  }
});

test('commits to either search source during ranking invalidate even empty comparisons',async t=>{
  for (const source of ['legacy','organis','restored']) {
    const {compare,legacy,record,taskId,api}=searchPair(t,'empty');
    const pending=compare();
    if (source==='organis') record(taskId,'intervening event');
    else {
      legacy.exec("UPDATE parity_checkpoint SET complete=0 WHERE feature='search'");
      if (source==='restored') legacy.exec("UPDATE parity_checkpoint SET complete=1 WHERE feature='search'");
    }
    await assert.rejects(pending,/stale/);
    assert.equal(api.status().writer,'legacy');
    if (source==='restored') assert.equal((await compare()).equal,true);
  }
});

test('guided recall binds all search options and the matching alternative to the checkpoint',async t=>{
  const {compare,legacy}=searchPair(t,'guided');
  assert.equal((await compare()).equal,true);
  for (const change of [{matchAll:false},{alternatives:['changed']},{alternatives:['context','additional']}]) {
    await assert.rejects(compare(change),/checkpoint/);
  }
  legacy.exec("UPDATE parity_rows SET payload=json_set(payload,'$.contentDigest',lower(hex(randomblob(32)))) WHERE snapshot!='snapshot'");
  assert.equal((await compare()).equal,false);
  const empty=searchPair(t,'empty');
  assert.equal((await empty.compare({matchAll:false,alternatives:[]})).equal,true);
  await assert.rejects(empty.compare({matchAll:true}),/checkpoint/);
  await assert.rejects(empty.compare({alternatives:['other']}),/checkpoint/);
});


test('manual parity rejects missing supersession even when both readers report verified false',async t=>{
  const {compare}=searchPair(t,'stale-manual');
  const match=await compare();
  assert.equal(match.equal,false);
  assert.equal(match.snapshots.organis.count,1);
});

test('offline project report rejects a late edit to an already compared source',async t=>{
  const {api,store,legacy,dir,left,right,journal}=setup(t);
  const authorities={control:api};
  const sources=[{file:join(dir,'legacy.sqlite')},{file:store.path}];
  const exported=offlineReader(store.path,{source:'organis',hostId:'worker'});
  const digest='b'.repeat(64);
  const rows={
    search:{rank:0,contentDigest:digest},handoff:{sequence:2,contentDigest:digest},
    skills:{version:'1',manifestDigest:digest},approval:{decision:'expired',inputDigest:digest}
  };
  for (const [feature,row] of Object.entries(rows)) {
    authorities[feature]=cutover(journal,{...scope,feature});
    for (const [source,db] of [['organis',store.db],['legacy',legacy]]) {
      db.prepare("INSERT INTO parity_checkpoint VALUES (?,?,'worker','demo','app',?,1,0,1,1,3)")
        .run(feature,source,feature);
      db.prepare('INSERT INTO parity_rows VALUES (?,?)').run(feature,JSON.stringify({id:'one',...row}));
    }
  }
  const run=edit=>readOfflineProjectParity(scope,authorities,sources,async (reader,current)=>{
    const result=readParity(reader,current,left,current.feature==='control'?right:exported);
    if (current.feature==='approval') edit?.();
    return result;
  });
  const version=()=>[store.db,legacy].map(db=>db.prepare('PRAGMA data_version').get().data_version);
  const before=version();
  assert.equal((await run()).equal,true);
  assert.deepEqual(version(),before);
  await assert.rejects(run(()=>legacy.exec("UPDATE parity_checkpoint SET complete=0 WHERE feature='control'")),
    /source is stale/);
  legacy.exec("UPDATE parity_checkpoint SET complete=1 WHERE feature='control'");
  await assert.rejects(run(()=>store.db.exec("UPDATE runs SET state='running' WHERE id='one'")),
    /source is stale/);
  assert.equal((await run()).equal,false);
});

test('failure recall binds its own checkpoint and preserves previous verification',async t=>{
  const {compare}=searchPair(t,'failure');
  assert.equal((await compare()).equal,true);
  await assert.rejects(compare({latestFailure:false}),/checkpoint/);
  await assert.rejects(compare({latestFailure:'true'}),/checkpoint/);
  const standard=searchPair(t,'empty');
  await assert.rejects(standard.compare({latestFailure:true}),/checkpoint/);
});

for (const [feature,fixture] of [['control',setup],['handoff',handoffPair]]) {
  function transition(t) {
    const {api,store,legacy,legacyFile,compare}=fixture(t);
    const digest=compare().snapshots.organis.digest;
    const options={legacy:{file:legacyFile,hostId:'worker'},
      organis:{file:store.path,hostId:'worker'},digest,target:'organis'};
    const change=(approve,overrides={})=>switchOfflineRecords(api,{...scope,feature},
      {...options,...overrides},approve);
    return {api,db:store.db,legacy,compare,change,options};
  }

  test(feature+' switch and rollback each require their own reviewed checkpoint',t=>{
    const {api,db,legacy,compare,change,options}=transition(t);
    const unreachable=()=>assert.fail('unexpected approval');
    assert.throws(()=>change(unreachable,{digest:'0'.repeat(64)}),/checkpoint/);
    assert.throws(()=>change(unreachable,{organis:options.legacy}),/checkpoint/);
    assert.throws(()=>change(()=>false),/checkpoint/);
    assert.throws(()=>change(()=>Promise.resolve(true)),/checkpoint/);
    assert.equal(api.status().writer,'legacy');
    assert.equal(change(decision=>{
      assert.ok(Object.isFrozen(decision));
      assert.equal(decision.feature,feature);
      assert.equal(decision.digest,options.digest);
      assert.equal(decision.count,feature==='control'?1:3);
      assert.doesNotMatch(JSON.stringify(decision),/private goal|local[.]md|sqlite/);
      return true;
    }).writer,'organis');
    for (const file of [db,legacy]) {
      file.prepare('UPDATE parity_checkpoint SET epoch=2 WHERE feature=?').run(feature);
    }
    assert.throws(()=>change(unreachable,{target:'legacy'}),/checkpoint/);
    const digest=compare().snapshots.organis.digest;
    assert.equal(change(d=>d.writer==='organis' && d.target==='legacy' && d.epoch===2,
      {target:'legacy',digest}).writer,'legacy');
  });

  test(feature+' detects edits to either frozen input even after restoration',t=>{
    const {api,db,legacy,change}=transition(t);
    for (const file of [db,legacy]) {
      assert.throws(()=>change(()=>{
        const update=file.prepare('UPDATE parity_checkpoint SET complete=? WHERE feature=?');
        update.run(0,feature);
        update.run(1,feature);
        return true;
      }),/checkpoint/);
      assert.equal(api.status().writer,'legacy');
    }
  });
}

function approvalCommands(legacy) {
  return legacy.prepare("SELECT payload FROM parity_rows WHERE snapshot='claims'").all()
    .map(({payload})=>JSON.parse(payload));
}

test('approval switch reserves all prior commands through rollback without inventing receipts',t=>{
  const {api,db,legacy,change,compare}=approvalPair(t,['approved','denied','expired','cancelled','revoked']);
  const records=approvalCommands(legacy);
  const digest=compare().snapshots.organis.digest;
  const moved=change(digest,d=>{
    assert.equal(d.generation,1);
    assert.equal(d.controller,'reviewer');
    assert.doesNotMatch(JSON.stringify(d),/private input|cmd0/);
    return true;
  });
  assert.equal(moved.revision,5);
  function replay(writer,epoch) {
    for(const {id,decision,inputDigest} of records) {
      const command={command:id,writer,epoch,decision:'approved',inputDigest};
      assert.deepEqual(api.begin(command),{dispatch:false,state:decision==='approved'?'historical':decision});
      assert.throws(()=>api.begin({...command,inputDigest:'0'.repeat(64)}),/stale/);
    }
    assert.deepEqual(api.unresolved(),[]);
  }
  replay('organis',2);
  for (const file of [db,legacy]) {
    file.exec("UPDATE parity_checkpoint SET revision=5,epoch=2 WHERE feature='approval'");
  }
  const back=change(compare().snapshots.organis.digest,()=>true,'legacy');
  assert.equal(back.revision,5);
  replay('legacy',3);
});

test('approval cutover rejects unresolved claims and intervening dispatch',t=>{
  const unreachable=()=>assert.fail('unexpected approval');
  for (const state of ['pending','waiting','claimed','cancelling']) {
    const {change,api}=approvalPair(t,[state]);
    assert.throws(()=>change('0'.repeat(64),unreachable),/claim/);
    assert.equal(api.status().writer,'legacy');
  }
  const {api,legacy,db,change,compare}=approvalPair(t,['approved']);
  const digest=compare().snapshots.organis.digest;
  assert.throws(()=>change(digest,()=>{
    assert.equal(api.begin({writer:'legacy',epoch:1,command:'lost',decision:'approved',
      inputDigest:'c'.repeat(64)}).dispatch,true);
    return true;
  }));
  for(const file of [db,legacy]) file.exec("UPDATE parity_checkpoint SET revision=1 WHERE feature='approval'");
  assert.throws(()=>change(compare().snapshots.organis.digest,unreachable),/checkpoint/);
  assert.equal(api.status().writer,'legacy');
  assert.equal(api.unresolved().length,1);
});

test('approval import rolls back partial reservations on conflict or incomplete coverage',t=>{
  for(const command of ['cmd1','absent']) {
    const {api,db,legacy,change,compare}=approvalPair(t,['approved','denied']);
    api.begin({writer:'legacy',epoch:1,command,decision:'expired',inputDigest:'a'.repeat(64)});
    for(const file of [db,legacy]) file.exec("UPDATE parity_checkpoint SET revision=1 WHERE feature='approval'");
    const pair=compare();
    const rows=approvalCommands(legacy);
    assert.throws(()=>api.change('organis',pair.snapshots,rows.slice(1)),/stale/);
    assert.throws(()=>change(pair.snapshots.organis.digest,()=>true),/stale/);
    assert.equal(api.status().revision,1);
    assert.equal(api.status().writer,'legacy');
  }
});

function combinedSearch(t,empty=false) {
  const summary=searchPair(t,empty?'empty':'automatic');
  const directory=directoryFixture(t,empty);
  const project={...scope,feature:'search'};
  const inputs={summary:summary.inputs,directory:directory.inputs};
  const files=[summary.db,summary.legacy,directory.store.db,directory.legacy,directory.registry];
  const review=()=>reviewOfflineSearch(summary.api,project,inputs);
  const change=(digest,approve,target='organis')=>
    switchOfflineSearch(summary.api,project,{...inputs,digest,target},approve);
  return {summary,directory,review,change,files,inputs,api:summary.api};
}

test('search transfers recall and directory together and requires fresh rollback evidence',async t=>{
  const {review,change,files,api}=combinedSearch(t);
  const first=await review();
  assert.equal(first.summaryCount,2);
  assert.equal(first.directoryCount,1);
  const moved=await change(first.digest,decision=>{
    assert.ok(Object.isFrozen(decision));
    assert.equal(decision.target,'organis');
    assert.doesNotMatch(JSON.stringify(decision),/private|context|thread|sqlite|snapshots/);
    return true;
  });
  assert.equal(moved.epoch,2);
  for(const db of files) db.exec("UPDATE parity_checkpoint SET epoch=2 WHERE feature='search'");
  const back=await review();
  await assert.rejects(change(first.digest,()=>assert.fail('stale approval'),'legacy'),/checkpoint/);
  assert.equal(api.status().writer,'organis');
  assert.equal((await change(back.digest,()=>true,'legacy')).epoch,3);
});

test('search detects restored edits to each of five sources across approval',async t=>{
  const {files,review,change,api}=combinedSearch(t,true);
  const {digest}=await review();
  for(const db of files) {
    await assert.rejects(change(digest,()=>{
      db.exec("UPDATE parity_checkpoint SET complete=0 WHERE feature='search'; UPDATE parity_checkpoint SET complete=1 WHERE feature='search'");
      return true;
    }),/checkpoint/);
    assert.equal(api.status().writer,'legacy');
  }
});

test('matching empty lists cannot authorize another directory query',async t=>{
  const {inputs,directory,review,change}=combinedSearch(t,true);
  const first=await review();
  inputs.directory.request.query='other';
  const key=createHash('sha256').update(JSON.stringify(
    ['directory-v1','demo','app','worker','checkout','reg','other',100,null])).digest('hex');
  for(const db of [directory.legacy,directory.store.db,directory.registry]) {
    db.prepare("UPDATE parity_checkpoint SET snapshot=? WHERE feature='search'").run(key);
  }
  assert.notEqual((await review()).digest,first.digest);
  await assert.rejects(change(first.digest,()=>assert.fail('unexpected approval')),/checkpoint/);
});

test('search refuses drift, reused files, async consent and unresolved dispatch',async t=>{
  const {summary,inputs,review,change,api}=combinedSearch(t);
  const {digest}=await review();
  await assert.rejects(change(digest,async()=>true),/checkpoint/);
  const file=inputs.directory.legacy.file;
  inputs.directory.legacy.file=inputs.summary.legacy.file;
  await assert.rejects(review(),/checkpoint/);
  inputs.directory.legacy.file=file;
  const flip=()=>summary.legacy.exec("UPDATE parity_rows SET payload=json_set(payload,'$.rank',1-json_extract(payload,'$.rank')) WHERE snapshot!='snapshot'");
  await assert.rejects(change(digest,()=>{flip();return true;}),/checkpoint/);
  flip();
  await assert.rejects(change(digest,()=>{
    api.begin({writer:'legacy',epoch:1,decision:'approved',command:'pending',inputDigest:'a'.repeat(64)});
    return true;
  }),/checkpoint|stale/);
  assert.equal(api.unresolved().length,1);
  assert.equal(api.status().writer,'legacy');
});

test('search checkpoints bind the candidate page and preserve first-page keys',async t=>{
  const {compare}=searchPair(t,'paged');
  assert.equal((await compare()).equal,true);
  for(const candidatePage of [1,3,17]) await assert.rejects(compare({candidatePage}),/checkpoint/);
  await assert.rejects(compare({latestFailure:true}),/checkpoint/);
  const standard=searchPair(t,'empty');
  assert.equal((await standard.compare({candidatePage:1})).equal,true);
  await assert.rejects(standard.compare({candidatePage:2}),/checkpoint/);
});
