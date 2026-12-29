import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {generateKeyPair} from 'jose';
import {createVault} from '@organis/vault';
import {collectionPolicy} from '../packages/vault/src/collection-policy.mjs';
import {collector} from '../packages/vault/src/collector.mjs';
import {localSearch} from '../packages/vault/src/search.mjs';
import {syncStore} from '../packages/vault/src/sync.mjs';

const [device,recovery,writer] = await Promise.all(['RSA-OAEP-256','RSA-OAEP-256','EdDSA'].map(a=>generateKeyPair(a)));
const ids = {realmId:'fixture',logicalProjectId:'alpha',deviceId:'device-one',syncSpace:randomUUID()};
const vault = await createVault({...ids,epoch:1,writer:writer.publicKey,devices:[device.publicKey],recovery:recovery.publicKey});
const input = {vault,signingKey:writer.privateKey,epoch:1,provider:'codex',stream:randomUUID(),approve:()=>true};
const event = message=>({type:'event_msg',payload:{type:'user_message',message}});
const digest = text=>createHash('sha256').update(text).digest('hex');
const connection = {vault,privateKey:device.privateKey};
const credentials={epoch:1,signingKey:writer.privateKey};

async function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'vault-visibility-'));
  const databases=[],views=[],feed=[];
  t.after(()=>{
    for(const v of views) v.dispose();
    for(const db of databases) if(db.isOpen) db.close();
    rmSync(root,{recursive:true,force:true});
  });
  const request=async(path,body)=>{
    if(path==='append') return Response.json({seq:feed.push(body),digest:digest(body)});
    if(path.startsWith('after/')){
      const n=Number(path.slice(6));
      return Response.json(feed.slice(n).map((x,i)=>({seq:n+i+1,digest:digest(x)})));
    }
    return new Response(feed.find(x=>path.endsWith(digest(x))));
  };
  function open(name,authorizeDeletion=()=>true,transport=request) {
    const db=new DatabaseSync(join(root,name));
    databases.push(db);
    db.exec('PRAGMA journal_mode=WAL');
    const rights=['read','send'];
    const policy=collectionPolicy({...ids,deviceId:name,grants:{record:rights,attachment:rights,tombstone:rights}});
    const opts={db,...connection,policy,authorizeDeletion,request:transport};
    function view(reader=vault) {
      let current;
      const api=localSearch({db,projects:[{...ids,space:ids.syncSpace}],authenticate:async()=>true,
        acquire:async()=>({...opts,vault:reader}),render:state=>{current=state;}});
      views.push(api);
      return {...api,show:()=>current,open:()=>api.unlock(ids.syncSpace)};
    }
    return {db,policy,view,store:syncStore(opts)};
  }
  const sender=open('source');
  const reader=collector({...input,db:sender.db,policy:sender.policy});
  await reader.ingest(1,event('fixture one'));
  await reader.ingest(2,event('fixture two'));
  await reader.ingest(3,{type:'attachment',mime:'text/plain',bytes:Buffer.from('example')});
  await sender.store.flush();
  await sender.store.pullPage();
  return {sender,feed,open,request};
}

test('withdrawal locks views, survives duplicates, and quarantines a partial backup across restart',async t=>{
  const {sender,feed,open}=await fixture(t);
  const view=sender.view();
  await view.open();
  await view.search('fixture');
  assert.equal(view.show().results.length,2);
  const target=digest(feed[0]);
  await assert.rejects(open('source',()=>false).store.withdraw(target,credentials));
  assert.equal(view.show().locked,false);
  assert.equal((await sender.store.withdraw(target,credentials)).duplicate,false);
  assert.equal(view.show().locked,true);
  assert.equal((await sender.store.withdraw(target,credentials)).duplicate,true);
  await sender.store.withdraw(digest(feed[2]),credentials);
  await assert.rejects(sender.store.upload(feed[0]));
  await assert.rejects(sender.store.recoveryIndex());
  assert.equal(await sender.store.flush(),2);
  feed.push(feed[0]);
  await sender.store.pullPage();
  const index=await sender.store.recoveryIndex();
  const peer=open('peer');
  const markers=feed.splice(3);
  await assert.rejects(peer.store.restore(index));
  peer.db.close();
  const restored=open('peer');
  const ui=restored.view();
  await assert.rejects(ui.open(),/incomplete/);
  await assert.rejects(restored.store.restore({...index,digests:index.digests.slice(0,3)}));
  await assert.rejects(restored.store.upload(feed[0]),/incomplete/);
  feed.push(...markers);
  assert.deepEqual(await restored.store.restore(index),{positions:6,record:1,attachment:0,tombstone:2});
  for (const session of [ui,view]) {
    await session.open();
    await session.search('fixture');
    assert.deepEqual(session.show().results.map(r=>r.title),['fixture two']);
    assert.deepEqual(await session.exportAll(),[feed[1]]);
  }
});

for(const operation of ['search','exportAll']) test('withdrawal during '+operation+' discards earlier results',async t=>{
  const {sender,feed,open}=await fixture(t);
  const separate=open('source');
  const paused=Promise.withResolvers(),ready=Promise.withResolvers();
  let calls=0;
  const ui=sender.view({...vault,async readRecord(...args){
    if(++calls===2){ready.resolve();await paused.promise;}
    return vault.readRecord(...args);
  }});
  await ui.open();
  const pending=ui[operation]('fixture');
  await ready.promise;
  await separate.store.withdraw(digest(feed[0]),credentials);
  assert.equal(ui.show().locked,true);
  paused.resolve();
  await assert.rejects(pending);
  assert.equal(ui.show().locked,true);
  assert.equal(ui.show().results.length,0);
});

test('an earlier ordinary pull cannot publish into a pinned restoration',async t=>{
  const {sender,open,request}=await fixture(t);
  const ready=Promise.withResolvers(),paused=Promise.withResolvers();
  const late=open('peer',()=>true,async path=>{
    if (path.startsWith('object/')) {ready.resolve();await paused.promise;}
    return request(path);
  });
  const pending=late.store.pullPage();
  await ready.promise;
  const index=await sender.store.recoveryIndex();
  const broken=open('peer',()=>true,async()=>{throw new Error('offline');});
  await assert.rejects(broken.store.restore(index),/offline/);
  paused.resolve();
  await assert.rejects(pending,/rejected/);
  assert.equal(late.store.cursor(),0);
  const peer=open('peer');
  assert.deepEqual(await peer.store.restore(index),{positions:3,record:2,attachment:1});
});

test('a peer must authorize deletion markers before they advance the cursor',async t=>{
  const {sender,open,feed}=await fixture(t);
  const peer=open('peer',()=>false);
  await peer.store.pullPage();
  await sender.store.withdraw(digest(feed[0]),credentials);
  await sender.store.flush();
  await assert.rejects(peer.store.pullPage(),/rejected/);
  assert.equal(peer.store.cursor(),3);
  const renewed=open('peer');
  assert.equal(await renewed.store.pullPage(),1);
  const view=renewed.view();
  await view.open();
  await view.search('fixture');
  assert.deepEqual(view.show().results.map(r=>r.title),['fixture two']);
});
