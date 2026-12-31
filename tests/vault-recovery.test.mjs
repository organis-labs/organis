import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {generateKeyPair} from 'jose';
import {createVault} from '../packages/vault/src/index.mjs';
import {collector} from '../packages/vault/src/collector.mjs';
import {localSearch} from '../packages/vault/src/search.mjs';
import {syncStore} from '../packages/vault/src/sync.mjs';

const [old,device,recovery,writer] = await Promise.all(
  ['RSA-OAEP-256','RSA-OAEP-256','RSA-OAEP-256','EdDSA'].map(alg=>generateKeyPair(alg)));
const digest = text => createHash('sha256').update(text).digest('hex');
const message = text => ({type:'event_msg',payload:{type:'user_message',message:text}});

async function fixture(t) {
  const db = new DatabaseSync(':memory:');
  const policy = {syncSpace:randomUUID(),realmId:'test',logicalProjectId:'demo',epoch:1,
    devices:[old.publicKey],recovery:recovery.publicKey,writer:writer.publicKey};
  const next = {...policy,epoch:2,devices:[device.publicKey]};
  const stream = randomUUID();
  const vault = await createVault(policy);
  const ingest = epoch=>collector({db,vault,signingKey:writer.privateKey,stream,epoch,provider:'codex',approve:()=>true});
  await ingest(1).ingest(1,message('example old'));
  await vault.rotate(next);
  await assert.rejects(ingest(1).ingest(2,message('example stale')));
  assert.equal(await ingest(2).ingest(2,message('example current')),'stored');
  const grant = {policy,privateKey:old.privateKey};
  const restart = authorizeHistory=>createVault(next,{authorizeHistory});
  const access = await restart(()=>grant);
  const objects = db.prepare('SELECT envelope FROM vault_events ORDER BY seq').all().map(row=>row.envelope);
  const connect = (request,v=access)=>syncStore({db,vault:v,privateKey:device.privateKey,request});
  t.after(()=>db.close());
  return {db,policy,grant,access,restart,objects,connect};
}

test('offline search, export and queue require separate trusted epoch access after restart',async t=>{
  const {db,policy,grant,restart,objects,connect} = await fixture(t);
  const space=policy.syncSpace;
  let view, allowed;
  const vault=await restart(({purpose})=>purpose===allowed ? grant : null);
  const api=localSearch({db,projects:[{...policy,space}],authenticate:async()=>true,
    acquire:async()=>({vault,privateKey:device.privateKey}),render:v=>{view=v;}});
  t.after(()=>api.dispose());
  await api.unlock(space);
  await assert.rejects(api.search('example'),/Unavailable epoch 1/);
  allowed='search';
  await api.search('example');
  assert.equal(view.results.length,2);
  await assert.rejects(api.exportAll(),/Unavailable epoch 1/);
  allowed='export';
  assert.deepEqual(await api.exportAll(),objects);
  const sent=[];
  const store=connect(async(path,body)=>{
    assert.equal(path,'append');
    sent.push(body);
    return Response.json({seq:sent.length,digest:digest(body)});
  },vault);
  await assert.rejects(store.flush(),/Unavailable epoch 1/);
  assert.equal(sent.length,0);
  allowed='upload';
  assert.equal(await store.flush(),2);
  assert.equal(await store.flush(),0);
  assert.deepEqual(sent,objects);
  const wrong=await restart(()=>({...grant,policy:{...policy,logicalProjectId:'other'}}));
  await assert.rejects(connect(null,wrong).upload(objects[0]),/Invalid vault/);
});

test('authenticated duplicate advances durable cursor without duplicating search or export',async t=>{
  const {db,objects,connect,policy,restart,access}=await fixture(t);
  const feed=[objects[0],objects[0],objects[1]];
  let interrupt=true;
  async function request(path) {
    if (path.startsWith('after/')) {
      const n=Number(path.slice(6));
      return Response.json(feed.slice(n).map((body,i)=>({seq:n+i+1,digest:digest(body)})));
    }
    if (interrupt && path.endsWith(digest(objects[1]))) throw new Error('offline');
    return new Response(objects.find(body=>path.endsWith(digest(body))));
  }
  const denied=connect(request,await restart());
  await assert.rejects(denied.pullPage(),/Unavailable epoch 1/);
  assert.equal(denied.cursor(),0);
  await assert.rejects(connect(request).pullPage(),/offline/);
  const resumed=connect(request);
  assert.equal(resumed.cursor(),2);
  interrupt=false;
  assert.equal(await resumed.pullPage(),1);
  assert.equal(await resumed.pullPage(),0);
  assert.equal(resumed.cursor(),3);
  assert.equal(db.prepare('SELECT count(*) AS n FROM vault_inbox').get().n,2);
  const space=policy.syncSpace;
  let view;
  const api=localSearch({db,projects:[{...policy,space}],authenticate:async()=>true,
    acquire:async()=>({vault:access,privateKey:device.privateKey}),render:v=>{view=v;}});
  t.after(()=>api.dispose());
  await api.unlock(space);
  await api.search('example');
  assert.equal(view.results.length,2);
  assert.deepEqual(await api.exportAll(),objects);
});

test('oversize pages, damaged objects and concurrent sequence conflicts cannot advance twice',async t=>{
  const {connect,objects}=await fixture(t);
  const tooBig=connect(async()=>new Response(' '.repeat(32768)+'[]'));
  await assert.rejects(tooBig.pullPage(),/rejected/);
  const store=(body,actual=body)=>connect(async path=>path.startsWith('after/')
    ? Response.json([{seq:1,digest:digest(body)}]) : new Response(actual));
  await assert.rejects(store(objects[0],'bad').pullPage(),/rejected/);
  await assert.rejects(store('broken').pullPage());
  assert.equal(tooBig.cursor(),0);
  const outcomes=await Promise.allSettled(objects.map(body=>store(body).pullPage()));
  assert.deepEqual(outcomes.map(x=>x.status).sort(),['fulfilled','rejected']);
  assert.equal(tooBig.cursor(),1);
});

test('a new process must reacquire scope and past access to search and flush a disk queue',async t=>{
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {fileURLToPath}=await import('node:url');
  const {execFileSync}=await import('node:child_process');
  const {exportJWK,importJWK}=await import('jose');
  const {collectionPolicy}=await import('../packages/vault/src/collection-policy.mjs');
  const dir=mkdtempSync(join(tmpdir(),'vault-reopen-'));
  let db,api;
  t.after(()=>{
    api?.dispose();
    if (db?.isOpen) db.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const path=join(dir,'offline.sqlite');
  const scope={syncSpace:randomUUID(),realmId:'test',logicalProjectId:'demo',deviceId:'fixture'};
  const keys=await Promise.all([old,device,recovery].map(pair=>exportJWK(pair.publicKey)));
  const child=fileURLToPath(new URL('./fixtures/vault-offline-writer.mjs',import.meta.url));
  const publicKey=execFileSync(process.execPath,[child],{
    input:JSON.stringify({path,scope,keys}),encoding:'utf8',timeout:30000
  });
  const base={...scope,writer:await importJWK(JSON.parse(publicKey),'EdDSA'),recovery:recovery.publicKey};
  let allowed=false;
  const vault=await createVault({...base,epoch:2,devices:[device.publicKey]},{
    authorizeHistory:()=>allowed ? {policy:{...base,epoch:1,devices:[old.publicKey]},privateKey:old.privateKey} : null
  });
  db=new DatabaseSync(path);
  const sent=[];
  const connection={db,vault,privateKey:device.privateKey,request:async(route,body)=>{
    assert.equal(route,'append');
    sent.push(body);
    return Response.json({seq:sent.length,digest:digest(body)});
  }};
  assert.throws(()=>syncStore(connection),/policy denied/);
  const policy=collectionPolicy({...scope,grants:{record:['read','send']}});
  const store=syncStore({...connection,policy});
  await assert.rejects(store.flush(),/Unavailable epoch 1/);
  assert.equal(sent.length,0);
  allowed=true;
  let view;
  api=localSearch({db,projects:[{...scope,space:scope.syncSpace}],authenticate:async()=>true,
    acquire:async()=>({...connection,policy}),render:v=>{view=v;}});
  await api.unlock(scope.syncSpace);
  await api.search('offline sample');
  assert.equal(view.results.length,2);
  assert.equal(await store.flush(),2);
  assert.equal(await store.flush(),0);
  assert.deepEqual(await api.exportAll(),sent);
});

test('gaps, reordered pages and duplicate sequence numbers are rejected before object reads',async t=>{
  const {objects,connect}=await fixture(t);
  for (const seqs of [[2],[1,3],[2,1],[1,1]]) {
    const calls=[];
    const store=connect(async path=>{
      calls.push(path);
      return Response.json(seqs.map(seq=>({seq,digest:digest(objects[0])})));
    });
    await assert.rejects(store.pullPage(),/sync rejected/);
    assert.deepEqual(calls,['after/0']);
    assert.equal(store.cursor(),0);
  }
});

test('pinned recovery detects swapped versions, truncated history, stale keys and local damage',async t=>{
  const {objects,connect,db,policy,restart}=await fixture(t);
  const index={version:1,space:policy.syncSpace,digests:objects.map(digest)};
  let feed=objects.slice().reverse();
  const request=async path=>{
    if (path.startsWith('after/')) {
      const n=Number(path.slice(6));
      return Response.json(feed.slice(n,n+1).map(body=>({seq:n+1,digest:digest(body)})));
    }
    return new Response(objects.find(body=>path.endsWith(digest(body))));
  };
  const store=connect(request);
  await assert.rejects(store.restore({...index,space:randomUUID()}));
  await assert.rejects(store.restore(index));
  assert.equal(store.cursor(),0);
  feed=[objects[0]];
  await assert.rejects(store.restore(index));
  assert.equal(store.cursor(),1);
  await assert.rejects(store.recoveryIndex());
  feed=objects;
  assert.deepEqual(await connect(request).restore(index),{positions:2,record:2,attachment:0});
  assert.deepEqual(await store.recoveryIndex(),index);
  await assert.rejects(connect(request,await restart()).restore(index),/Unavailable epoch/);
  feed=[];
  await assert.rejects(store.restore(index));
  feed=objects;
  db.prepare('UPDATE vault_inbox SET envelope=? WHERE seq=1').run(objects[1]);
  await assert.rejects(store.restore(index));
  await assert.rejects(store.recoveryIndex());
});

test('upload acknowledgements are sparse but fence conflicting positions across reconnects',async t=>{
  const {objects,connect,db}=await fixture(t);
  const acknowledge=connect(async (_,body)=>Response.json({seq:3,digest:digest(body)}));
  await acknowledge.upload(objects[1]);
  await assert.rejects(acknowledge.upload(objects[0]),/rejected/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM vault_sent').get().n,1);
  let feed=[];
  const reader=connect(async path=>path.startsWith('after/')?
    Response.json(feed.map((body,i)=>({seq:i+1,digest:digest(body)}))):
    new Response(objects.find(body=>path.endsWith(digest(body)))));
  await assert.rejects(reader.pullPage(),/rejected/);
  feed=[objects[0],objects[0],objects[0]];
  await assert.rejects(reader.pullPage(),/rejected/);
  assert.equal(reader.cursor(),0);
  feed[2]=objects[1];
  assert.equal(await reader.pullPage(),3);
  const late=connect(async (_,body)=>Response.json({seq:2,digest:digest(body)}));
  await assert.rejects(late.upload(objects[1]),/rejected/);
  db.prepare('DELETE FROM vault_duplicates WHERE seq=2').run();
  await assert.rejects(connect(()=>assert.fail('gap should stop requests')).pullPage(),/rejected/);
});

// Simulate a rotation between a successful vault read and its caller resuming.
function rotateAfterRead(vault,policy,remaining=1) {
  return {...vault,async readRecord(...args) {
    const bytes=await vault.readRecord(...args);
    if (--remaining===0) {
      await vault.rotate({...policy,epoch:3});
    }
    return bytes;
  }};
}

test('rotation after inspection prevents a stale dispatch',async t=>{
  const {access,policy,objects,connect,db}=await fixture(t);
  let sent=0;
  const store=connect(async(_,body)=>Response.json({seq:++sent,digest:digest(body)}),
    rotateAfterRead(access,policy));
  await assert.rejects(store.upload(objects[0]),/policy changed/);
  assert.equal(sent,0);
  assert.equal(db.prepare('SELECT count(*) n FROM vault_sent').get().n,0);
});

test('rotation before inbox commit preserves the cursor for a fresh pull',async t=>{
  const {access,policy,objects,connect}=await fixture(t);
  const request=async path=>path==='after/0'
    ? Response.json([{seq:1,digest:digest(objects[0])}]) : new Response(objects[0]);
  const store=connect(request,rotateAfterRead(access,policy));
  await assert.rejects(store.pullPage(),/policy changed/);
  assert.equal(store.cursor(),0);
  assert.equal(await store.pullPage(),1);
  assert.equal(store.cursor(),1);
});

test('an export cannot return an index verified across a rotation',async t=>{
  const {access,policy,objects,connect}=await fixture(t);
  const request=async path=>path==='after/0'
    ? Response.json(objects.map((body,i)=>({seq:i+1,digest:digest(body)})))
    : new Response(objects.find(body=>path==='object/'+digest(body)));
  assert.equal(await connect(request).pullPage(),2);
  const store=connect(request,rotateAfterRead(access,policy,2));
  await assert.rejects(store.recoveryIndex(),/policy changed/);
});

test('batch rotation preserves the in-flight receipt but stops the next dispatch',async t=>{
  const {access,policy,connect,db}=await fixture(t);
  let sent=0;
  const store=connect(async(_,body)=>{
    if (!sent) await access.rotate({...policy,epoch:3});
    return Response.json({seq:++sent,digest:digest(body)});
  });
  await assert.rejects(store.flush(),/policy changed/);
  assert.equal(sent,1);
  assert.equal(db.prepare('SELECT count(*) n FROM vault_sent').get().n,1);
});

test('a failed rotation while awaiting a page stops object requests until retry',async t=>{
  const {access,policy,objects,connect}=await fixture(t);
  let reads=0;
  const store=connect(async path=>{
    if (path==='after/0') {
      if (reads++===0) await assert.rejects(access.rotate(policy));
      return Response.json([{seq:1,digest:digest(objects[0])}]);
    }
    reads++;
    return new Response(objects[0]);
  });
  await assert.rejects(store.pullPage(),/policy changed/);
  assert.equal(reads,1);
  assert.equal(store.cursor(),0);
  assert.equal(await store.pullPage(),1);
  assert.equal(reads,3);
});
