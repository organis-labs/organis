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

test('JSONL requires record read before opening a source and never skips denied lines',async t=>{
  const db=memory(t);
  for (const provider of ['codex','claude']) {
    let opened=0;
    function* lines() {
      opened++;
      yield JSON.stringify(provider==='codex' ? event('fixture') : {type:'user',message:{content:'fixture'}});
    }
    for (const grants of [{},{record:['send','execute']},{attachment:['read']}]) {
      const policy=collectionPolicy({...ids,grants});
      const denied=collector({...input,db,provider,policy});
      await assert.rejects(denied.ingestLines(lines()),/policy denied/);
      assert.equal(opened,0);
      assert.equal(denied.status().through,0);
    }
    const reader=collector({...input,db,provider,policy:grant(['read'])});
    assert.equal((await reader.ingestLines(lines())).stored,1);
    assert.equal(opened,1);
    assert.equal(reader.status().through,1);
  }
});

test('JSONL rejects a line received after revocation and closes the iterator',async t=>{
  const db=memory(t);
  const policy=grant();
  const reader=collector({...input,db,policy});
  let closed=false;
  async function* lines() {
    try {
      yield JSON.stringify(event('first'));
      policy.revoke();
      yield '{';
    } finally { closed=true; }
  }
  await assert.rejects(reader.ingestLines(lines()),/policy denied/);
  assert.equal(closed,true);
  assert.equal(collector({...input,db,policy:grant()}).status().through,1);
});

test('byte streams retry an unterminated event at its exact byte offset across restarts',async t=>{
  for (const provider of ['codex','claude']) {
    const db=memory(t);
    const approved=[];
    const make=()=>collector({...input,db,provider,policy:grant(),approve:scope=>{approved.push(scope);return true;}});
    const line=text=>JSON.stringify(provider==='codex' ? event(text) : {type:'user',message:{content:text}});
    const prefix=Buffer.from(line('첫 기록 🌊')+'\r\n');
    const data=Buffer.concat([prefix,Buffer.from(line('second'))]);
    const chunks=Array.from(data,(_,i)=>data.subarray(i,i+1));
    const first=await make().ingestChunks(chunks);
    assert.deepEqual(first,{stored:1,excluded:0,duplicate:0,malformed:0,resumeAt:2,consumedBytes:prefix.length,partial:true});
    assert.equal(approved.length,1);
    assert.equal(approved[0].deviceId,ids.deviceId);
    assert.equal(approved[0].syncSpace,ids.syncSpace);
    assert.equal(approved[0].sha256,digest(JSON.stringify({role:'user',text:'첫 기록 🌊'})));
    const next=await make().ingestChunks([data.subarray(first.consumedBytes),Buffer.from('\n')],first.resumeAt);
    assert.equal(next.stored,1);
    assert.equal(next.partial,false);
    assert.equal(next.consumedBytes,data.length-prefix.length+1);
    assert.equal((await make().ingestChunks([data,Buffer.from('\n')])).duplicate,2);
    assert.equal(approved.length,2);
  }
});

test('byte reader stops before invalid UTF-8 or JSON and never consumes later lines',async t=>{
  const db=memory(t);
  const reader=collector({...input,db,policy:grant()});
  const good=Buffer.from(JSON.stringify(event('later'))+'\n');
  for (const bad of [Buffer.from('{\n'),Buffer.from([34,255,34,10])]) {
    const result=await reader.ingestChunks([Buffer.concat([bad,good])]);
    assert.equal(result.malformed,1);
    assert.equal(result.consumedBytes,0);
    assert.equal(result.resumeAt,1);
    assert.equal(reader.status().last,0);
  }
});

test('byte reader gates opening and stops buffered events after revocation',async t=>{
  const db=memory(t);
  let opened=false,closed=false;
  function* source(){
    opened=true;
    try {yield Buffer.from((JSON.stringify(event('first'))+'\n').repeat(2));}
    finally {closed=true;}
  }
  await assert.rejects(collector({...input,db,policy:grant([])}).ingestChunks(source()),/policy denied/);
  assert.equal(opened,false);
  const policy=grant();
  const reader=collector({...input,db,policy,approve:()=>{policy.revoke();return true;}});
  await assert.rejects(reader.ingestChunks(source()),/policy denied/);
  assert.equal(closed,true);
  assert.equal(collector({...input,db,policy:grant()}).status().last,0);
});

test('byte reader retains the valid prefix and retries a split codepoint from its line start',async t=>{
  const db=memory(t);
  const reader=collector({...input,db,policy:grant()});
  const prefix=Buffer.from(JSON.stringify(event('prefix'))+'\n');
  const tail=Buffer.from(JSON.stringify(event('끝'))+'\n');
  const split=tail.indexOf('끝')+1;
  const first=await reader.ingestChunks([prefix,tail.subarray(0,split)]);
  assert.equal(first.partial,true);
  assert.equal(first.consumedBytes,prefix.length);
  const bad=await reader.ingestChunks([Buffer.concat([prefix,Buffer.from('{\n'),tail])]);
  assert.equal(bad.malformed,1);
  assert.equal(bad.consumedBytes,prefix.length);
  assert.equal(bad.resumeAt,2);
  assert.equal((await reader.ingestChunks([tail],bad.resumeAt)).stored,1);
  await assert.rejects(reader.ingestChunks([Buffer.alloc(16*1024*1024+1)],3),/Invalid line/);
  assert.equal(reader.status().through,2);
});

async function fileFixture(t) {
  const {open,writeFile,appendFile,rename} = await import('node:fs/promises');
  const root=mkdtempSync(join(tmpdir(),'collection-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path=join(root,'private-source.jsonl');
  return {
    database:join(root,'positions.sqlite'),
    open:()=>open(path,'r'),
    write:text=>writeFile(path,text),
    append:text=>appendFile(path,text),
    rotate:()=>rename(path,join(root,'old.jsonl')),
  };
}

test('file polls resume after SQLite reopen without retaining paths or replaying accepted lines',async t=>{
  const file=await fileFixture(t);
  const first=JSON.stringify(event('메모 내용'))+'\r\n';
  const second=JSON.stringify(event('second'));
  await file.write(first+second);
  const db=new DatabaseSync(file.database);
  try {
    const result=await collector({...input,db,policy:grant()}).pollFile(file.open);
    assert.equal(result.offset,Buffer.byteLength(first));
    assert.equal(result.partial,true);
    assert.equal(result.stored,1);
  } finally {db.close();}
  await file.append('\n');
  const reopened=new DatabaseSync(file.database);
  try {
    const reader=collector({...input,db:reopened,policy:grant()});
    const next=await reader.pollFile(file.open);
    assert.equal(next.stored,1);
    assert.equal(next.duplicate,0);
    assert.equal(next.offset,Buffer.byteLength(first+second+'\n'));
    assert.equal((await reader.pollFile(file.open)).consumedBytes,0);
    assert.equal(reader.status().through,2);
  } finally {reopened.close();}
  const saved=readFileSync(file.database);
  for (const marker of ['private-source.jsonl','메모 내용',file.database]) assert.equal(saved.includes(marker),false);
});

test('file polls reject truncation, altered boundary and rotation until a fresh stream is selected',async t=>{
  const file=await fileFixture(t);
  const db=memory(t);
  const reader=collector({...input,db,policy:grant()});
  const line=JSON.stringify(event('record'))+'\n';
  await file.write(line);
  await reader.pollFile(file.open);
  await file.write('');
  await assert.rejects(reader.pollFile(file.open),/Source changed/);
  await file.write(line.replace('record','edited')+line);
  await assert.rejects(reader.pollFile(file.open),/Source changed/);
  await file.rotate();
  await file.write(line+line);
  await assert.rejects(reader.pollFile(file.open),/Source changed/);
  assert.equal(reader.status().through,1);
  assert.equal((await collector({...input,db,policy:grant(),stream:randomUUID()}).pollFile(file.open)).stored,2);
});

test('file watch checks policy before opening and releases the handle on denial or cancellation',async t=>{
  const db=memory(t);
  const file=await fileFixture(t);
  await file.write(JSON.stringify(event('fixture'))+'\n');
  let opens=0,handle;
  const open=async()=>{opens++;return handle=await file.open();};
  await assert.rejects(collector({...input,db}).pollFile(open),/Scoped/);
  await assert.rejects(collector({...input,db,policy:grant([])}).pollFile(open),/denied/);
  assert.equal(opens,0);
  const policy=grant();
  const reader=collector({...input,db,policy});
  await assert.rejects(reader.pollFile(async()=>{const fd=await open();policy.revoke();return fd;}),/denied/);
  assert.equal(handle.fd,-1);
  const stop=new AbortController();
  const watcher=collector({...input,db,policy:grant()}).watchFile(open,{signal:stop.signal});
  assert.equal((await watcher.next()).value.stored,1);
  assert.equal(handle.fd,-1);
  stop.abort();
  assert.equal((await watcher.next()).done,true);
  assert.equal(opens,2);
});

test('interrupted file approval replays only missing positions and stale polls cannot regress',async t=>{
  const db=memory(t);
  const file=await fileFixture(t);
  const line=JSON.stringify(event('fixture'))+'\n';
  await file.write(line.repeat(2));
  const reader=collector({...input,db,policy:grant()});
  const interrupted=collector({...input,db,policy:grant(),approve:({seq})=>{
    if (seq===2) throw new Error('interrupted');
    return true;
  }});
  await assert.rejects(interrupted.pollFile(file.open),/interrupted/);
  assert.equal(reader.status().through,1);
  const slow=collector({...input,db,policy:grant(),approve:async()=>{
    await file.append(line);
    const fast=await reader.pollFile(file.open);
    assert.equal(fast.duplicate,1);
    assert.equal(fast.stored,2);
    return true;
  }});
  await assert.rejects(slow.pollFile(file.open),/Concurrent/);
  assert.equal((await reader.pollFile(file.open)).consumedBytes,0);
  assert.equal(reader.status().through,3);
});

test('revocation wakes an idle file watcher before another open',{timeout:3000},async t=>{
  const file=await fileFixture(t);
  await file.write('');
  const policy=grant();
  const reader=collector({...input,db:memory(t),policy});
  let opens=0;
  const watcher=reader.watchFile(()=>{opens++;return file.open();},{intervalMs:60000});
  await watcher.next();
  const waiting=watcher.next();
  await new Promise(resolve=>setImmediate(resolve));
  policy.revoke();
  await assert.rejects(waiting,/denied/);
  assert.equal(opens,1);
});

async function desktopPicker(t,options={}) {
  const {EventEmitter}=await import('node:events');
  const {realpath,writeFile}=await import('node:fs/promises');
  const {watchSelectedTranscript}=await import('../apps/desktop/vault-source.cjs');
  const root=await realpath(mkdtempSync(join(tmpdir(),'desktop-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const target=join(root,'sensitive-name.jsonl');
  await writeFile(target,JSON.stringify(event('selected message'))+'\n');
  const db=memory(t);
  const window=new EventEmitter();
  window.isDestroyed=()=>false;
  const reader=collector({...input,db,policy:grant(),...options});
  let picks=0;
  const dialog={async showOpenDialog(parent,config){
    picks++;
    assert.equal(parent,window);
    assert.ok(config.properties.includes('openFile'));
    assert.ok(!config.properties.includes('multiSelections'));
    return {canceled:false,filePaths:[target]};
  }};
  const watch=(overrides={})=>watchSelectedTranscript({window,reader,dialog,intervalMs:100,...overrides});
  return {root,target,window,watch,reader,db,dialog,picks:()=>picks};
}

test('desktop watches only the explicit selection and refuses a replacement before approval',async t=>{
  const {rename,writeFile}=await import('node:fs/promises');
  let approvals=0;
  const f=await desktopPicker(t,{approve:()=>{approvals++;return true;}});
  const watcher=f.watch();
  const result=await watcher.next();
  assert.equal(result.value.stored,1);
  assert.doesNotMatch(JSON.stringify(result),/sensitive-name|selected message/);
  await rename(f.target,join(f.root,'previous'));
  await writeFile(f.target,JSON.stringify(event('replacement'))+'\n');
  await assert.rejects(watcher.next(),{message:'Session collection stopped. Check access and select the file again.'});
  assert.equal(approvals,1);
  assert.equal(f.picks(),1);
  assert.equal(f.window.listenerCount('closed'),0);
});

test('desktop picker refuses denied, revoked, canceled, multiple and linked selections',async t=>{
  const denied=await desktopPicker(t,{policy:grant([])});
  await assert.rejects(denied.watch().next(),/collection stopped/);
  assert.equal(denied.picks(),0);
  const policy=grant();
  const f=await desktopPicker(t,{policy});
  const select=(filePaths,canceled=false)=>f.watch({dialog:{showOpenDialog:()=>({filePaths,canceled})}}).next();
  assert.equal((await select([],true)).done,true);
  await assert.rejects(select([f.target,f.target]),/collection stopped/);
  const {link,symlink}=await import('node:fs/promises');
  if (process.platform!=='win32') {
    const alias=join(f.root,'alias.jsonl');
    await symlink(f.target,alias);
    await assert.rejects(select([alias]),/collection stopped/);
  }
  await link(f.target,join(f.root,'copy.jsonl'));
  await assert.rejects(select([f.target]),/collection stopped/);
  await assert.rejects(f.watch({dialog:{showOpenDialog:()=>{policy.revoke();return {filePaths:[f.target]};}}}).next(),/collection stopped/);
  assert.equal(f.window.listenerCount('closed'),0);
});

test('closing the desktop window during approval leaves the position retryable',async t=>{
  const f=await desktopPicker(t,{approve:()=>{f.window.emit('closed');return true;}});
  assert.equal((await f.watch().next()).done,true);
  assert.equal(f.reader.status().last,0);
  assert.equal(f.window.listenerCount('closed'),0);
});

async function approvalFixture(t,respond,policy=grant(['read'])) {
  const {EventEmitter}=await import('node:events');
  const {watchApprovedTranscript}=await import('../apps/desktop/vault-source.cjs');
  const f=await desktopPicker(t);
  const powerMonitor=new EventEmitter();
  const dialog={...f.dialog,showMessageBox(parent,request){
    assert.equal(parent,f.window);
    assert.equal(request.defaultId,0);
    assert.equal(request.cancelId,0);
    assert.ok(request.detail.includes(ids.logicalProjectId));
    assert.ok(request.detail.includes(input.stream));
    assert.ok(request.detail.includes(ids.syncSpace));
    assert.ok(request.detail.includes(ids.deviceId));
    assert.match(request.detail,/SHA-256: [a-f0-9]{64}$/);
    assert.doesNotMatch(request.detail,/sensitive-name|selected message/);
    return respond(request,powerMonitor);
  }};
  const watcher=watchApprovedTranscript({window:f.window,collector,options:{...input,db:f.db,policy},dialog,powerMonitor});
  return {...f,policy,powerMonitor,watcher};
}

test('desktop consent distinguishes stop, skip and queue and consumes only a dedicated policy',async t=>{
  for (const response of [0,1,2,undefined]) {
    const f=await approvalFixture(t,()=>({response}));
    const result=await f.watcher.next();
    assert.equal(result.done,![1,2].includes(response));
    assert.equal(f.reader.status().through,result.done?0:1);
    assert.equal(f.reader.pending().unsent,response===2?1:0);
    await f.watcher.return();
    assert.equal(f.policy.allows('record','read'),false);
    assert.deepEqual(f.powerMonitor.eventNames(),[]);
    assert.equal(f.window.listenerCount('closed'),0);
  }
  const shared=await approvalFixture(t,()=>({response:2}),grant());
  await assert.rejects(shared.watcher.next(),/Choose/);
  assert.equal(shared.picks(),0);
  assert.equal(shared.policy.allows('record','send'),true);
});

test('late native approvals after lock, suspend, account switch or revocation cannot write',async t=>{
  for (const event of ['lock-screen','suspend','user-did-resign-active','shutdown','revoke']) {
    const policy=grant(['read']);
    let aborted=false;
    const f=await approvalFixture(t,async(request,power)=>{
      if (event==='revoke') policy.revoke();
      else power.emit(event);
      aborted=request.signal.aborted;
      return {response:2};
    },policy);
    assert.equal((await f.watcher.next()).done,true);
    assert.equal(aborted,true);
    assert.equal(policy.allows('record','read'),false);
    assert.equal(f.reader.status().last,0);
    assert.deepEqual(f.powerMonitor.eventNames(),[]);
  }
});

test('desktop collection requires the bound non-exportable writer and grants only local record reads',async t=>{
  const {localCollection}=await import('../packages/vault/src/desktop-collection.mjs');
  const project={...ids,epoch:1,writer:writer.publicKey,devices:[device.publicKey],recovery:recovery.publicKey};
  const db=memory(t);
  const setup={db,project,provider:'codex',stream:randomUUID(),signingKey:writer.privateKey,deviceId:ids.deviceId};
  await assert.rejects(localCollection({...setup,project:{...project,syncSpace:undefined}}));
  const exported=await generateKeyPair('EdDSA',{extractable:true});
  await assert.rejects(localCollection({...setup,project:{...project,writer:exported.publicKey},
    signingKey:exported.privateKey}),/protected local signing key/);
  await assert.rejects(localCollection({...setup,signingKey:(await generateKeyPair('EdDSA')).privateKey}),/current writer/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM sqlite_master').get().n,0);
  const {options,collector:make}=await localCollection({...setup,grants:{record:['send','execute']}});
  for (const kind of ['record','attachment','tombstone']) {
    for (const action of ['read','send','execute']) {
      assert.equal(options.policy.allows(kind,action),kind==='record' && action==='read');
    }
  }
  const reader=make({...options,approve:()=>true});
  await reader.ingest(1,event('sample'));
  options.policy.revoke();
  await assert.rejects(reader.ingest(2,event('blocked')));
  assert.equal(db.prepare('SELECT count(*) AS n FROM vault_events WHERE envelope IS NOT NULL').get().n,1);
});

test('cancelled JSONL readers never open a source or accept a late end of stream',async t=>{
  const db=memory(t);
  const reader=collector({...input,db,policy:grant()});
  for (const method of ['ingestChunks','ingestLines']) {
    const stop=new AbortController();
    stop.abort();
    let opened=false;
    function* unopened(){ opened=true; }
    await assert.rejects(reader[method](unopened(),1,stop.signal),{name:'AbortError'});
    assert.equal(opened,false);
    for (const value of [undefined,'', '{']) {
      const pending=new AbortController();
      let closed=false;
      async function* source(){
        try {
          await Promise.resolve();
          pending.abort();
          if (value!==undefined) yield method==='ingestChunks'?Buffer.from(value):value;
        } finally { closed=true; }
      }
      await assert.rejects(reader[method](source(),1,pending.signal),{name:'AbortError'});
      assert.equal(closed,true);
    }
    assert.equal(reader.status().last,0);
  }
});

test('revocation during EOF or iterator cleanup cannot acknowledge a JSONL batch',async t=>{
  const db=memory(t);
  for (const method of ['ingestChunks','ingestLines']) {
    for (const malformed of [false,true]) {
      const policy=grant();
      const reader=collector({...input,db,policy});
      async function* source(){
        try {
          if (malformed) yield method==='ingestChunks'?Buffer.from('{\n'):'{';
        } finally { policy.revoke(); }
      }
      await assert.rejects(reader[method](source()),/policy denied/);
    }
  }
});

test('an abort at EOF preserves committed records for a deduplicated retry',async t=>{
  const db=memory(t),stop=new AbortController();
  const approvals=[];
  const reader=collector({...input,db,policy:grant(),approve:({seq})=>{approvals.push(seq);return true;}});
  const line=Buffer.from(JSON.stringify(event('accepted'))+'\n');
  async function* source(){
    yield line;
    stop.abort();
  }
  await assert.rejects(reader.ingestChunks(source(),1,stop.signal),{name:'AbortError'});
  assert.equal(reader.status().through,1);
  const replay=await reader.ingestChunks([line]);
  assert.equal(replay.duplicate,1);
  assert.equal(replay.consumedBytes,line.length);
  assert.deepEqual(approvals,[1]);
});
