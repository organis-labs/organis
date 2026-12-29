import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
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
const grant = (record=['read','send'])=>collectionPolicy({...ids,grants:{record}});
const event = message=>({type:'event_msg',payload:{type:'user_message',message}});
const digest = text=>createHash('sha256').update(text).digest('hex');
const connection = {vault,privateKey:device.privateKey};
function memory(t) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  return db;
}

test('exact scopes deny unapproved content, unknown grants and legacy fallback',async t=>{
  const db=memory(t);
  const fallback=collector({...input,db});
  const policy=collectionPolicy(ids);
  const reader=collector({...input,db,policy});
  assert.equal(await reader.ingest(1,event('original marker')),'excluded');
  assert.equal(await reader.ingest(2,{type:'attachment',mime:'text/plain',bytes:Buffer.from('attachment marker')}),'excluded');
  assert.equal(await reader.ingest(3,{type:'screenshot',bytes:Buffer.from('image marker')}),'excluded');
  assert.equal(await reader.ingest(4,{type:'tool_result',text:'tool marker'}),'excluded');
  assert.equal(db.prepare('SELECT count(envelope) n FROM vault_events').get().n,0);
  assert.deepEqual(reader.pending(),{unsent:0,blocked:0});
  await assert.rejects(fallback.ingest(5,event('legacy marker')),/policy denied/);
  assert.throws(()=>collector({...input,db}),/policy denied/);
  assert.throws(()=>collectionPolicy({...ids,grants:{screen:['read']}}),/policy denied/);
  assert.throws(()=>collectionPolicy({...ids,grants:{record:['all']}}),/policy denied/);
  for (const key of Object.keys(ids)) {
    const other=collectionPolicy({...ids,[key]:randomUUID(),grants:{record:['read']}});
    assert.throws(()=>collector({...input,db,policy:other}),/policy denied/);
  }
  const rights=['execute'];
  const execute=grant(rights);
  rights.push('read');
  assert.equal(execute.allows('record','execute'),true);
  assert.equal(execute.allows('record','send'),false);
  assert.equal(execute.allows('record','read'),false);
  assert.equal(execute.allows('attachment','execute'),false);
  assert.equal(grant().allows('record','execute'),false);
});

test('restart retains scoped gaps and pending counts without exposing originals or credentials',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'collection-'));
  const file=join(dir,'queue.sqlite');
  let db=new DatabaseSync(file);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const line=JSON.stringify({type:'assistant',message:{content:'synthetic marker'}});
  const open=policy=>collector({...input,provider:'claude',db,policy});
  const read=grant(['read']);
  const first=open(read);
  assert.equal((await first.ingestLines([line,'{"type":'])).resumeAt,2);
  assert.equal(await first.ingest(3,{type:'user',message:{content:'password=synthetic marker'}}),'excluded');
  assert.deepEqual(first.status(),{through:1,last:3,gaps:[[2,2]]});
  assert.deepEqual(first.pending(),{unsent:1,blocked:1});
  let sends=0;
  const request=async(path,envelope)=>{
    assert.equal(path,'append');
    return Response.json({seq:++sends,digest:digest(envelope)});
  };
  await assert.rejects(syncStore({...connection,db,policy:read,request}).flush(),/policy denied/);
  assert.equal(sends,0);
  db.close();
  db=new DatabaseSync(file);
  assert.throws(()=>syncStore({...connection,db,request}),/policy denied/);
  const policy=grant();
  const next=open(policy);
  assert.equal((await next.ingestLines([line,line])).duplicate,1);
  assert.deepEqual(next.status(),{through:3,last:3,gaps:[]});
  assert.deepEqual(next.pending(),{unsent:2,blocked:0});
  const store=syncStore({...connection,db,policy,request});
  assert.equal(await store.flush(),2);
  assert.equal(await store.flush(),0);
  assert.deepEqual(next.pending(),{unsent:0,blocked:0});
  assert.equal(readFileSync(file).includes('synthetic marker'),false);
});

test('revocation while awaiting approval or encryption leaves the original position retryable',async t=>{
  const db=memory(t);
  const before=grant();
  await assert.rejects(collector({...input,db,policy:before,approve:()=>{before.revoke();return true;}})
    .ingest(1,event('example')),/policy denied/);
  const after=grant();
  const wrapped={...vault,async seal(...args){const result=await vault.seal(...args);after.revoke();return result;}};
  await assert.rejects(collector({...input,db,vault:wrapped,policy:after}).ingest(1,event('example')),/policy denied/);
  const retry=collector({...input,db,policy:grant()});
  assert.equal(retry.status().through,0);
  assert.equal(await retry.ingest(1,event('example')),'stored');
});

test('revocation closes the view and stops a verified upload or download before dispatch or commit',async t=>{
  const db=memory(t);
  const policy=grant();
  const source=collector({...input,db,policy});
  await source.ingest(1,event('example'));
  let view;
  const api=localSearch({db,projects:[{...ids,space:ids.syncSpace}],authenticate:async()=>true,
    acquire:async()=>({...connection,policy}),render:v=>{view=v;}});
  t.after(()=>api.dispose());
  await api.unlock(ids.syncSpace);
  await api.search('example');
  assert.equal(view.results.length,1);
  const [body]=await api.exportAll();
  const revokeAfterOpen=p=>({...vault,async readRecord(...args){
    const data=await vault.readRecord(...args);
    p.revoke();
    return data;
  }});
  let calls=0;
  const sender=syncStore({...connection,db,policy,vault:revokeAfterOpen(policy),request:()=>{calls++;}});
  await assert.rejects(sender.flush(),/policy denied/);
  assert.equal(calls,0);
  assert.deepEqual(view,{locked:true,query:'',results:[],preview:null});
  assert.deepEqual(source.pending(),{unsent:1,blocked:1});
  const receive=grant(['read']);
  const target=syncStore({...connection,db,policy:receive,vault:revokeAfterOpen(receive),request:async path=>
    path==='after/0'?Response.json([{seq:1,digest:digest(body)}]):new Response(body)});
  await assert.rejects(target.pullPage(),/policy denied/);
  assert.equal(target.cursor(),0);
});

test('separate realms never mix in search, export or dispatch from a shared database',async t=>{
  const db=memory(t);
  const otherIds={...ids,realmId:'second',syncSpace:randomUUID()};
  const other=await createVault({...otherIds,epoch:1,writer:writer.publicKey,devices:[device.publicKey],recovery:recovery.publicKey});
  const foreign=collectionPolicy({...otherIds,grants:{record:['read','send']}});
  const policy=grant();
  const personal=collector({...input,db,policy});
  await personal.ingest(1,event('local example'));
  await collector({...input,db,vault:other,policy:foreign}).ingest(1,event('foreign example'));
  const attachment={type:'attachment',get bytes(){throw new Error('denied attachment accessed');}};
  assert.equal(await personal.ingest(2,attachment),'excluded');
  let view;
  const api=localSearch({db,projects:[{...ids,space:ids.syncSpace}],authenticate:async()=>true,
    acquire:async()=>({...connection,policy}),render:v=>{view=v;}});
  t.after(()=>api.dispose());
  await api.unlock(ids.syncSpace);
  await api.search('example');
  assert.deepEqual(view.results.map(result=>result.title),['local example']);
  const exported=await api.exportAll();
  assert.equal(exported.length,1);
  const uploaded=[];
  const sender=syncStore({...connection,db,policy,request:async(path,body)=>{
    uploaded.push(body);
    return Response.json({seq:1,digest:digest(body)});
  }});
  assert.equal(await sender.flush(),1);
  assert.deepEqual(uploaded,exported);
  const foreignBody=db.prepare('SELECT envelope FROM vault_events WHERE envelope<>?').get(exported[0]).envelope;
  const receiver=syncStore({...connection,db,policy,request:async path=>
    path==='after/0'?Response.json([{seq:1,digest:digest(foreignBody)}]):new Response(foreignBody)});
  await assert.rejects(receiver.pullPage(),/sync rejected/);
  assert.equal(receiver.cursor(),0);
});

test('revoked collection cannot consume positions before or after an approval denial',async t=>{
  const db=memory(t);
  const policy=grant();
  const source=collector({...input,db,policy,approve:()=>{policy.revoke();return false;}});
  await assert.rejects(source.ingest(1,event('retry me')),/policy denied/);
  await assert.rejects(source.ingest(2,event('retry later')),/policy denied/);
  await assert.rejects(source.ingestLines(['invalid']),/policy denied/);
  const retry=collector({...input,db,policy:grant()});
  assert.deepEqual(retry.status(),{through:0,last:0,gaps:[]});
  assert.equal(await retry.ingest(1,event('retry me')),'stored');
  assert.equal(await retry.ingest(2,event('retry later')),'stored');
  await assert.rejects(source.ingest(1,event('duplicate')),/policy denied/);
});

test('adopting a policy also closes old metadata paths and clears a stale search',async t=>{
  const db=memory(t);
  const source=collector({...input,db});
  const store=syncStore({...connection,db,request:()=>assert.fail('no transport')});
  await source.ingest(1,event('example'));
  let view;
  const api=localSearch({db,projects:[{...ids,space:ids.syncSpace}],authenticate:async()=>true,
    acquire:async()=>connection,render:v=>{view=v;}});
  t.after(()=>api.dispose());
  await api.unlock(ids.syncSpace);
  await api.search('example');
  assert.equal(view.results.length,1);
  collector({...input,db,policy:grant()});
  await assert.rejects(source.ingest(1,event('duplicate')),/policy denied/);
  assert.throws(()=>source.status(),/policy denied/);
  assert.throws(()=>source.pending(),/policy denied/);
  assert.throws(()=>store.cursor(),/policy denied/);
  await assert.rejects(api.exportAll(),/policy denied/);
  assert.deepEqual(view,{locked:true,query:'',results:[],preview:null});
});

test('an already revoked handle cannot claim a previously unbound space',t=>{
  const db=memory(t);
  const policy=grant();
  policy.revoke();
  assert.throws(()=>collector({...input,db,policy}),/policy denied/);
  const other=collectionPolicy({...ids,deviceId:'fixture-new',grants:{record:['read']}});
  assert.doesNotThrow(()=>collector({...input,db,policy:other}));
});

test('a copied stream in another sync space cannot observe or consume attachment positions',async t=>{
  const db=memory(t);
  const owner=collectionPolicy({...ids,grants:{attachment:['read','send']}});
  const first=collector({...input,db,policy:owner});
  await first.ingest(1,{type:'attachment',mime:'text/plain',bytes:Buffer.from('attachment example')});
  const nextIds={...ids,syncSpace:randomUUID()};
  const nextVault=await createVault({...nextIds,epoch:1,writer:writer.publicKey,devices:[device.publicKey],recovery:recovery.publicKey});
  const second=collector({...input,db,vault:nextVault});
  assert.deepEqual(second.status(),{through:0,last:0,gaps:[]});
  assert.deepEqual(second.pending(),{unsent:0,blocked:0});
  assert.equal(await second.ingest(1,event('example')),'stored');
  assert.deepEqual(first.pending(),{unsent:1,blocked:0});
  assert.deepEqual(second.pending(),{unsent:1,blocked:0});
  assert.equal(await collector({...input,db,policy:owner}).ingest(1,event('example')),'duplicate');
});

test('pre-scope encrypted queues retain their original position only in the matching space',async t=>{
  const db=memory(t);
  const policy=grant();
  const first=collector({...input,db,policy});
  await first.ingest(1,event('preserve me'));
  await first.ingest(2,{type:'tool_result'});
  const legacy=digest(JSON.stringify([ids.realmId,ids.logicalProjectId,input.stream,input.provider]));
  db.prepare('UPDATE vault_events SET source=?').run(legacy);
  const reopened=collector({...input,db,policy});
  assert.equal(reopened.status().through,2);
  assert.equal(await reopened.ingest(1,event('duplicate')),'duplicate');
  const local=await createVault({...ids,syncSpace:undefined,epoch:1,writer:writer.publicKey,
    devices:[device.publicKey],recovery:recovery.publicKey});
  assert.equal(collector({...input,db,vault:local}).status().last,0);
  assert.equal(await reopened.ingest(3,event('additional')),'stored');
  assert.deepEqual(reopened.pending(),{unsent:2,blocked:0});
});
