import test from 'node:test';
import assert from 'node:assert/strict';
import {recallPreview} from '../packages/runtime/src/recall.mjs';

const scope={realmId:'fixture',logicalProjectId:'sample'};
const row=(eventId,extras={})=>({...scope,eventId,taskId:eventId,text:'verify queue',...extras});
const search={query:'queue',budget:2048,automatic:true};
function fixture(readers,signal=new AbortController().signal){
  let view=[];
  const api=recallPreview({...scope,signal,readers,countTokens:Buffer.byteLength,render:items=>{view=items;}});
  return {api,view:()=>view};
}
test('recall is opt-in, ordered, scoped and traceable, never merging similar evidence',async()=>{
  const calls=[];
  const source=(name,items)=>()=>{calls.push(name); return items;};
  const {api,view}=fixture({
    conversation:source('conversation',[row('local')]),
    summary:source('summary',[row('a'),row('b',{verification:'pass'}),row('other',{realmId:'outside'}),
      row('private',{logicalProjectId:'other'}),row('c',{text:'related'}),row('noise',{text:'other'})]),
    vault:source('vault',[row('local'),row('archive')])
  });
  await api.search({...search,automatic:false});
  assert.deepEqual(calls,[]);
  await api.search({...search,relatedTasks:['c']});
  assert.deepEqual(calls,['conversation','summary','vault']);
  assert.deepEqual(view().map(x=>x.eventId),['local','c','b','a','archive']);
  assert.deepEqual(view()[2].reason,{matches:['queue'],linked:false,verified:true});
  const budget=Buffer.byteLength(JSON.stringify(view().slice(0,1)));
  calls.length=0;
  await api.search({...search,budget});
  assert.deepEqual(calls,['conversation']);
  assert.equal(view().length,1);
  api.dismiss('local');
  assert.deepEqual(view(),[]);
  await api.search({...search,automatic:false,selected:['local','a']});
  assert.deepEqual(view().map(x=>x.eventId),['a']);
  await api.search({...search,budget:1});
  assert.deepEqual(view(),[]);
});
test('lock clears the view and discards a delayed result without opening another source',async()=>{
  const deferred=Promise.withResolvers();
  const {api,view}=fixture({summary:()=>deferred.promise,vault:()=>assert.fail('locked')});
  const pending=api.search(search);
  api.lock();
  deferred.resolve([row('late')]);
  await pending;
  await api.search(search);
  assert.deepEqual(view(),[]);
});
test('a stale search cannot replace a newer answer and malformed opt-in stays off',async()=>{
  const stale=Promise.withResolvers();
  let calls=0;
  const {api,view}=fixture({summary:()=>++calls===1 ? stale.promise : [row('new')]});
  await api.search({...search,automatic:'false'});
  assert.equal(calls,0);
  const pending=api.search(search);
  await api.search(search);
  stale.resolve([row('old')]);
  await pending;
  assert.deepEqual(view().map(item=>item.eventId),['new']);
});
test('permission revocation wipes visible evidence and blocks new readers',async()=>{
  const permission=new AbortController();
  let calls=0;
  const readers={summary:()=>{calls++;return [row('visible')];}};
  const {api,view}=fixture(readers,permission.signal);
  await api.search(search);
  assert.equal(view().length,1);
  permission.abort();
  assert.deepEqual(view(),[]);
  await api.search(search);
  await fixture(readers,permission.signal).api.search(search);
  assert.equal(calls,1);
});

test('query expansion requires per-query consent, sends no evidence and retains keyword fallback',async()=>{
  let view=[], calls=0;
  const readers={vault:()=>[row('one',{text:'Printer queue'}),row('two',{text:'인쇄 기록'}),
    row('foreign',{text:'Printer queue',realmId:'other'})]};
  const query='인쇄 대기열';
  const options={...search,query,approvedLocalQuery:query};
  const api=recallPreview({...scope,signal:new AbortController().signal,readers,
    countTokens:Buffer.byteLength,render:items=>{view=items;},
    expandLocalQuery:async(...args)=>{
      assert.equal(args.length,2);
      assert.equal(args[0],query);
      assert.ok(args[1] instanceof AbortSignal);
      if (++calls>1) throw new Error('local model unavailable');
      return ['printer','queue'];
    }});
  await api.search({...options,approvedLocalQuery:'other'});
  assert.equal(calls,0);
  assert.deepEqual(view.map(x=>x.eventId),['two']);
  await api.search(options);
  assert.deepEqual(view.map(x=>x.eventId),['two','one']);
  assert.deepEqual(view[1].reason.expanded,['printer','queue']);
  await api.search(options);
  assert.deepEqual(view.map(x=>x.eventId),['two']);
  await api.search({...options,automatic:false,selected:['one']});
  assert.equal(calls,2);
  assert.deepEqual(view.map(x=>x.eventId),['one']);
});

test('locking cancels a pending model call, timeout falls back without waiting for late results',async()=>{
  const permission=new AbortController();
  let view=[],aborted=0,reads=0;
  const api=recallPreview({...scope,signal:permission.signal,readers:{summary:()=>{
    reads++;return [row('one')];
  }},countTokens:Buffer.byteLength,render:items=>{view=items;},
    expandLocalQuery:(_,signal)=>new Promise(()=>signal.addEventListener('abort',()=>aborted++))});
  const options={...search,approvedLocalQuery:search.query};
  await api.search(options);
  assert.equal(aborted,1);
  assert.equal(view[0].eventId,'one');
  const pending=api.search(options);
  permission.abort();
  await pending;
  assert.equal(aborted,2);
  assert.equal(reads,1);
  assert.deepEqual(view,[]);
});
