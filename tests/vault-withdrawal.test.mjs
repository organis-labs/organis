import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync,copyFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {generateKeyPair} from 'jose';
import {createVault,collectionPolicy,syncStore,recoveryAuthority,recoveryClient,witnessedRecoveryClient,backupReader} from '@organis/vault';
import {MessageChannel} from 'node:worker_threads';
import {collector} from '../packages/vault/src/collector.mjs';
import {localSearch} from '../packages/vault/src/search.mjs';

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
  function open(name,authorizeDeletion=()=>true,transport=request,recoveryTrust,receiver=vault) {
    const db=new DatabaseSync(join(root,name));
    databases.push(db);
    db.exec('PRAGMA journal_mode=WAL');
    const rights=['read','send'];
    const policy=collectionPolicy({...ids,deviceId:name,grants:{record:rights,attachment:rights,tombstone:rights}});
    const opts={db,...connection,vault:receiver,policy,authorizeDeletion,request:transport,recoveryTrust};
    function view(reader=receiver) {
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


test('independent backup head rejects stale and modified lists and preserves withdrawal on restart',async t=>{
  const {sender,feed,open,request}=await fixture(t);
  const key=await generateKeyPair('EdDSA');
  const old=await sender.store.signedRecoveryIndex(key.privateKey);
  await sender.store.withdraw(digest(feed[0]),credentials);
  await sender.store.flush();
  await sender.store.pullPage();
  const latest=await sender.store.signedRecoveryIndex(key.privateKey);
  let current=latest.signature, reads=0;
  const trust={publicKey:key.publicKey,current:space=>space===ids.syncSpace ? current : null};
  const peer=open('receiver',()=>true,async path=>{reads++;return request(path);},trust);
  for (const index of [old,{...latest,signature:undefined},{...latest,digests:old.digests},
                       {...latest,digests:[...latest.digests].reverse()}]) {
    await assert.rejects(peer.store.restore(index));
  }
  assert.equal(reads,0);
  assert.equal(peer.store.cursor(),0);
  const result=await peer.store.restore(latest);
  assert.equal(result.tombstone,1);
  const view=peer.view();
  await view.open();
  await view.search('fixture');
  assert.deepEqual(view.show().results.map(r=>r.title),['fixture two']);
  const raw=await sender.store.recoveryIndex();
  await assert.rejects(open('receiver').store.restore(raw));
  await assert.rejects(open('fresh').store.restore(latest));
  current=old.signature;
  await assert.rejects(peer.store.restore(old));
});

test('changed independent head keeps partial data locked until an authenticated extension succeeds',async t=>{
  const {sender,feed,open,request}=await fixture(t);
  const key=await generateKeyPair('EdDSA');
  const first=await sender.store.signedRecoveryIndex(key.privateKey);
  await sender.store.withdraw(digest(feed[0]),credentials);
  await sender.store.flush();
  await sender.store.pullPage();
  const latest=await sender.store.signedRecoveryIndex(key.privateKey);
  let current=first.signature;
  const trust={publicKey:key.publicKey,current:()=>current};
  const peer=open('partial',()=>true,async path=>{
    const response=await request(path);
    if(path.startsWith('object/')) current=latest.signature;
    return response;
  },trust);
  await assert.rejects(peer.store.restore(first));
  const restarted=open('partial',()=>true,request,trust);
  await assert.rejects(restarted.view().open(),/incomplete/);
  await assert.rejects(restarted.store.restore(first));
  await assert.rejects(open('partial').store.restore({version:1,space:first.space,digests:first.digests}));
  const other=await generateKeyPair('EdDSA');
  const foreign=await sender.store.signedRecoveryIndex(other.privateKey);
  await assert.rejects(open('partial',()=>true,request,{publicKey:other.publicKey,current:()=>foreign.signature}).store.restore(foreign));
  assert.equal((await restarted.store.restore(latest)).tombstone,1);
  const view=restarted.view();
  await view.open();
  await view.search('fixture');
  assert.deepEqual(view.show().results.map(r=>r.title),['fixture two']);
});

test('a signed divergent history cannot replace the unseen tail of an interrupted backup',async t=>{
  const {sender,feed,open,request}=await fixture(t);
  const key=await generateKeyPair('EdDSA');
  const original=await sender.store.signedRecoveryIndex(key.privateKey);
  let current=original.signature;
  const trust={publicKey:key.publicKey,current:()=>current};
  const peer=open('fenced',()=>true,async path=>{
    if (path.endsWith(original.digests[1])) throw Error('offline');
    return request(path);
  },trust);
  await assert.rejects(peer.store.restore(original),/offline/);
  assert.equal(peer.store.cursor(),1);
  [feed[1],feed[2]]=[feed[2],feed[1]];
  const alternative=open('alternative');
  await alternative.store.pullPage();
  const fork=await alternative.store.signedRecoveryIndex(key.privateKey);
  assert.equal(fork.digests[0],original.digests[0]);
  assert.notEqual(fork.digests[1],original.digests[1]);
  current=fork.signature;
  let calls=0;
  const restarted=open('fenced',()=>true,async path=>{calls++;return request(path);},trust);
  await assert.rejects(restarted.store.restore(fork));
  assert.equal(calls,0);
  await assert.rejects(restarted.view().open(),/incomplete/);
  [feed[1],feed[2]]=[feed[2],feed[1]];
  current=original.signature;
  assert.equal((await restarted.store.restore(original)).positions,3);
});


async function independent(t) {
  const {sender,feed,open}=await fixture(t);
  const key=await generateKeyPair('EdDSA'), authority=await generateKeyPair('EdDSA');
  const space=ids.syncSpace;
  const directory=mkdtempSync(join(tmpdir(),'recovery-head-'));
  let db,allowed=true;
  function restart() {
    if(db?.isOpen) db.close();
    db=new DatabaseSync(join(directory,'authority.sqlite'));
    return recoveryAuthority({db,space,publicKey:key.publicKey,signingKey:authority.privateKey,allow:()=>allowed});
  }
  t.after(()=>{if(db?.isOpen) db.close();rmSync(directory,{recursive:true,force:true,maxRetries:5});});
  const service=restart();
  const initial=await sender.store.signedRecoveryIndex(key.privateKey);
  const backup=new Map(feed.map(text=>[digest(text),text]));
  const archive=index=>backupReader(index,id=>backup.get(id));
  const connect=(exchange,overrides={})=>recoveryClient({space,publicKey:key.publicKey,
    authorityKey:authority.publicKey,exchange,signal:new AbortController().signal,...overrides});
  async function withdraw() {
    await sender.store.withdraw(digest(feed[0]),credentials);
    await sender.store.flush();
    await sender.store.pullPage();
    for(const text of feed) backup.set(digest(text),text);
    return sender.store.signedRecoveryIndex(key.privateKey);
  }
  function snapshot() {
    db.close();
    copyFileSync(join(directory,'authority.sqlite'),join(directory,'archived.sqlite'));
    return restart();
  }
  function rollback() {
    db.close();
    copyFileSync(join(directory,'archived.sqlite'),join(directory,'authority.sqlite'));
    return restart();
  }
  return {open,service,initial,archive,connect,space,restart,withdraw,snapshot,rollback,
    publicKey:key.publicKey,authorityKey:authority.publicKey,deny:()=>{allowed=false;},source:sender.db};
}

test('independent confirmation over message ports restores a separate archive with the source closed',async t=>{
  const {service,initial,archive,open,connect,restart,withdraw,source}=await independent(t);
  assert.equal(await service.publish(initial),3);
  const latest=await withdraw();
  assert.equal(await service.publish(latest),4);
  source.close();
  const live=restart();
  await assert.rejects(live.publish(initial));
  assert.equal(await live.publish(latest),4);
  const {port1,port2}=new MessageChannel();
  t.after(()=>{port1.close();port2.close();});
  const packets=[];
  port1.on('message',async packet=>{
    packets.push(packet);
    try { port1.postMessage(await live.respond(packet)); }
    catch { port1.postMessage(null); }
  });
  const client=connect(request=>new Promise(resolve=>{
    port2.once('message',resolve);
    port2.postMessage(request);
  }));
  const peer=open('offsite',()=>true,archive(latest),client);
  await assert.rejects(peer.store.restore(initial));
  assert.equal(peer.store.cursor(),0);
  assert.deepEqual(await peer.store.restore(latest),{positions:4,record:1,attachment:1,tombstone:1});
  const ui=peer.view();
  await ui.open();
  await ui.search('fixture');
  assert.deepEqual(ui.show().results.map(r=>r.title),['fixture two']);
  assert.ok(packets.length>=4);
  assert.equal(new Set(packets.map(x=>x.nonce)).size,packets.length);
  for(const packet of packets) assert.deepEqual(Object.keys(packet).sort(),['nonce','space']);
});

test('a replay at unlock keeps the receiver locked until a fresh independent reply',async t=>{
  const {service,initial,archive,open,connect}=await independent(t);
  await service.publish(initial);
  let first,round=0;
  const peer=open('replay',()=>true,archive(initial),connect(async request=>{
    if(++round===3) return first;
    const response=await service.respond(request);
    first??=response;
    return response;
  }));
  await assert.rejects(peer.store.restore(initial));
  assert.equal(peer.store.cursor(),3);
  await assert.rejects(peer.view().open(),/incomplete/);
  const resumed=open('replay',()=>true,archive(initial),connect(service.respond));
  assert.equal((await resumed.store.restore(initial)).positions,3);
});

test('authority checks scope, publication signature, reader key, permission, timeout and abort',async t=>{
  const {service,initial,connect,space,deny}=await independent(t);
  await assert.rejects(service.respond({space,nonce:randomUUID()}));
  await assert.rejects(service.publish({...initial,digests:initial.digests.slice(1)}));
  await service.publish(initial);
  await assert.rejects(service.respond({space:randomUUID(),nonce:randomUUID()}));
  await assert.rejects(connect(service.respond,{authorityKey:writer.publicKey}).confirm(space));
  const controller=new AbortController();
  const entered=Promise.withResolvers();
  const pending=connect(()=>{entered.resolve();return new Promise(()=>{});},{signal:controller.signal}).confirm(space);
  await entered.promise;
  controller.abort();
  await assert.rejects(pending,/cancelled/);
  await assert.rejects(connect(service.respond,{publicKey:writer.publicKey,authorityKey:writer.publicKey}).confirm(space));
  const late=connect(()=>new Promise(()=>{}),{timeoutMs:5});
  await assert.rejects(late.confirm(space),/cancelled/);
  deny();
  await assert.rejects(service.publish(initial));
  await assert.rejects(connect(service.respond).confirm(space));
});

async function twoAuthorities(t) {
  const base=await independent(t);
  const {publicKey,authorityKey,space,initial,service}=base;
  const key=await generateKeyPair('EdDSA');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const second=recoveryAuthority({publicKey,signingKey:key.privateKey,db,space,allow:()=>true});
  await Promise.all([service.publish(initial),second.publish(initial)]);
  const connectPair=(primary=service.respond,witness=second.respond,overrides={})=>
    witnessedRecoveryClient({space,publicKey,signal:new AbortController().signal,
      primary:{authorityKey,exchange:primary},witness:{authorityKey:key.publicKey,exchange:witness},...overrides});
  return {...base,second,connectPair};
}

test('rolling back the archive and primary cannot restore withdrawn content onto a blank receiver',async t=>{
  const {initial,withdraw,archive,open,connect,connectPair,snapshot,rollback,second}=await twoAuthorities(t);
  const active=snapshot();
  const latest=await withdraw();
  await Promise.all([active.publish(latest),second.publish(latest)]);
  const previous=open('previous',()=>true,archive(latest),connect(active.respond));
  await previous.store.restore(latest);
  const rolled=rollback();
  // Control: the rolled-back service still signs a fresh challenge for the old list.
  assert.equal((await connect(rolled.respond).confirm(ids.syncSpace))(ids.syncSpace),initial.signature);
  await assert.rejects(open('previous',()=>true,archive(initial),connect(rolled.respond)).store.restore(initial));
  let reads=0;
  const trust=await connectPair(rolled.respond);
  const peer=open('blank',()=>true,async()=>{reads++;throw Error('unexpected archive read');},trust);
  await assert.rejects(peer.store.restore(initial),/authority unavailable/);
  await assert.rejects(peer.store.restore(latest),/authority unavailable/);
  assert.equal(reads,0);
  assert.equal(peer.store.cursor(),0);
  const fallback=open('blank',()=>true,archive(initial),connect(rolled.respond));
  await assert.rejects(fallback.store.restore(initial));
  await assert.rejects(fallback.store.pullPage(),/incomplete/);
  await assert.rejects(fallback.view().open(),/incomplete/);
  await rolled.publish(latest);
  const restored=open('blank',()=>true,archive(latest),trust);
  assert.equal((await restored.store.restore(latest)).tombstone,1);
  const ui=restored.view();
  await ui.open();
  await ui.search('fixture');
  assert.deepEqual(ui.show().results.map(row=>row.title),['fixture two']);
});

test('lost witness at unlock retains the pair across restart and rejects one-server fallback',async t=>{
  const {initial,archive,open,connectPair,connect,service,second,space,authorityKey,publicKey}=await twoAuthorities(t);
  let n=0;
  const broken=await connectPair(service.respond,async msg=>{
    if(++n===3) throw Error('offline witness');
    return second.respond(msg);
  });
  const partial=open('locked',()=>true,archive(initial),broken);
  await assert.rejects(partial.store.restore(initial),/offline witness/);
  assert.equal(partial.store.cursor(),3);
  partial.db.close();
  const single=open('locked',()=>true,archive(initial),connect(service.respond));
  await assert.rejects(single.store.restore(initial));
  await assert.rejects(single.view().open(),/incomplete/);
  const replaced=await connectPair(undefined,undefined,{witness:{authorityKey:writer.publicKey,exchange:second.respond}});
  await assert.rejects(open('locked',()=>true,archive(initial),replaced).store.restore(initial),/sync rejected/);
  const original=open('locked',()=>true,archive(initial),await connectPair());
  assert.equal((await original.store.restore(initial)).positions,3);
  await assert.rejects(single.store.restore(initial));
  for(const key of [authorityKey,publicKey]) {
    await assert.rejects(connectPair(undefined,undefined,{witness:{authorityKey:key,exchange:service.respond}}));
  }
  await assert.rejects((await connectPair()).confirm(randomUUID()));
  assert.equal(space,initial.space);
});

test('partial publication cannot unlock the prior list and cancels a pending peer on failure',async t=>{
  const {initial,withdraw,archive,open,connectPair,service,second,space}=await twoAuthorities(t);
  const latest=await withdraw();
  await service.publish(latest);
  const client=await connectPair();
  const peer=open('split',()=>true,archive(latest),client);
  await assert.rejects(peer.store.restore(initial));
  await assert.rejects(peer.store.restore(latest));
  await second.publish(latest);
  assert.equal((await peer.store.restore(latest)).positions,4);
  const started=Promise.withResolvers();
  let stopped=false;
  const broken=await connectPair(async()=>{
    await started.promise;
    throw Error('primary down');
  },(_,signal)=>{
    signal.addEventListener('abort',()=>{stopped=true;},{once:true});
    started.resolve();
    return new Promise(()=>{});
  });
  await assert.rejects(broken.confirm(space),/primary down/);
  assert.equal(stopped,true);
});

test('opt-in queue timing survives restart, failed sends and duplicate input until receipt commit',async t=>{
  const {vaultOperations}=await import('../packages/vault/src/operations.mjs');
  const root=mkdtempSync(join(tmpdir(),'vault-queue-'));
  const file=join(root,'fixture.db');
  let db=new DatabaseSync(file);
  t.after(()=>{ if (db.isOpen) db.close(); rmSync(root,{recursive:true,force:true}); });
  const options={...input,trackQueueTime:true};
  const source=collector({...options,db});
  assert.equal(await source.ingest(1,event('queued fixture')),'stored');
  assert.equal(await source.ingest(2,event('password=excluded')),'excluded');
  const times=()=>db.prepare('SELECT * FROM vault_queue_times').all();
  assert.equal(times().length,1);
  assert.equal(times()[0].space,ids.syncSpace);
  assert.ok(!JSON.stringify(times()).includes('fixture'));
  db.prepare('UPDATE vault_queue_times SET queued=?').run(Date.now()-60000);
  const initial=times();
  db.close();
  db=new DatabaseSync(file);
  const reopened=collector({...options,db});
  assert.equal(await reopened.ingest(1,event('changed fixture')),'duplicate');
  const operations=vaultOperations({...ids,space:ids.syncSpace});
  let accept=false;
  const store=syncStore({...connection,operations,db,request:async(path,body)=>{
    assert.equal(path,'append');
    return Response.json({seq:1,digest:accept?digest(body):'bad'});
  }});
  await assert.rejects(store.flush());
  assert.deepEqual(times(),initial);
  assert.equal(operations.snapshot().upload.status,'failed');
  accept=true;
  assert.equal(await store.flush(),1);
  assert.equal(times().length,0);
  const latest=operations.snapshot().upload;
  assert.equal(latest.status,'succeeded');
  assert.ok(latest.queueMs>=60000);
  assert.ok(Number.isSafeInteger(latest.durationMs));
  assert.equal(await store.flush(),0);
  assert.deepEqual(operations.snapshot().upload,latest);
});

test('queue timing is optional, ignores a future enqueue date and rolls back with the event',async t=>{
  const {vaultOperations}=await import('../packages/vault/src/operations.mjs');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const operations=vaultOperations({...ids,space:ids.syncSpace});
  let seq=0;
  const store=syncStore({...connection,operations,db,request:async(path,body)=>
    Response.json({seq:++seq,digest:digest(body)})});
  await collector({...input,db}).ingest(1,event('legacy fixture'));
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='vault_queue_times'").get(),undefined);
  await store.flush();
  assert.equal(operations.snapshot().upload.queueMs,null);
  const source=collector({...input,db,trackQueueTime:true});
  db.exec("CREATE TRIGGER reject_time BEFORE INSERT ON vault_queue_times BEGIN SELECT RAISE(ABORT,'timing failed'); END");
  await assert.rejects(source.ingest(2,event('retry fixture')),/timing failed/);
  db.exec('DROP TRIGGER reject_time');
  assert.equal(await source.ingest(2,event('retry fixture')),'stored');
  db.prepare('UPDATE vault_queue_times SET queued=?').run(Date.now()+86400000);
  await store.flush();
  assert.equal(operations.snapshot().upload.queueMs,null);
  assert.equal(db.prepare('SELECT count(*) n FROM vault_queue_times').get().n,0);
});

test('withdrawal after a lost receipt removes only the matching local queue clock',async t=>{
  const {open,feed,request}=await fixture(t);
  const peer=open('lost',()=>true,async(path,body)=>{
    const response=await request(path,body);
    if (path==='append') throw Error('lost receipt');
    return response;
  });
  const {db,policy,store}=peer;
  const source=collector({...input,db,policy,trackQueueTime:true});
  await source.ingest(1,event('lost receipt fixture'));
  await source.ingest(2,event('other pending fixture'));
  await assert.rejects(store.flush(),/lost receipt/);
  const id=digest(feed.at(-1));
  const queued=()=>db.prepare('SELECT digest FROM vault_queue_times').all().map(row=>row.digest);
  assert.equal(queued().length,2);
  assert.ok(queued().includes(id));
  await store.pullPage();
  await assert.rejects(open('lost',()=>false).store.withdraw(id,credentials));
  assert.equal(queued().length,2);
  await store.withdraw(id,credentials);
  assert.equal(queued().length,1);
  assert.ok(!queued().includes(id));
});

test('rotation during final confirmation keeps verified pages locked until a fresh restore',async t=>{
  const {initial,archive,open,connectPair,service,second}=await twoAuthorities(t);
  const policy={...ids,epoch:1,writer:writer.publicKey,devices:[device.publicKey],recovery:recovery.publicKey};
  const receiver=await createVault(policy);
  let n=0;
  const trust=await connectPair(service.respond,async msg=>{
    if (++n===3) await receiver.rotate({...policy,epoch:2});
    return second.respond(msg);
  });
  const partial=open('rotating',()=>true,archive(initial),trust,receiver);
  await assert.rejects(partial.store.restore(initial),/policy changed/);
  assert.equal(partial.store.cursor(),3);
  await assert.rejects(partial.view().open(),/incomplete/);
  partial.db.close();
  const retry=open('rotating',()=>true,archive(initial),await connectPair(),
    await createVault({...policy,epoch:2},{authorizeHistory:()=>({policy,privateKey:device.privateKey})}));
  assert.equal((await retry.store.restore(initial)).positions,3);
  await retry.view().open();
});

test('rotation after sealing cannot commit a stale withdrawal',async t=>{
  const {sender,feed,open,request}=await fixture(t);
  const policy={...ids,epoch:1,writer:writer.publicKey,devices:[device.publicKey],recovery:recovery.publicKey};
  const receiver=await createVault(policy);
  const source=open('source',()=>true,request,undefined,{...receiver,async seal(...args) {
    const envelope=await receiver.seal(...args);
    await receiver.rotate({...policy,epoch:2});
    return envelope;
  }});
  const target=digest(feed[0]);
  await assert.rejects(source.store.withdraw(target,credentials),/policy changed/);
  assert.equal(sender.db.prepare('SELECT count(*) n FROM vault_withdrawals').get().n,0);
  assert.equal((await sender.store.withdraw(target,credentials)).duplicate,false);
});
