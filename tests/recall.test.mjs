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

test('revocation ends a stalled read at each tier and suppresses late errors',async()=>{
  const tiers=['conversation','summary','vault'];
  for (const tier of tiers) {
    const permission=new AbortController(), started=Promise.withResolvers(), delayed=Promise.withResolvers();
    const calls=[];
    const readers=Object.fromEntries(tiers.map(name=>[name,({signal})=>{
      calls.push(name);
      if (name!==tier) return [row(name)];
      started.resolve(signal);
      return delayed.promise;
    }]));
    const {api,view}=fixture(readers,permission.signal);
    const pending=api.search(search);
    const signal=await started.promise;
    permission.abort();
    const settled=await Promise.race([pending.then(()=>true),new Promise(resolve=>setImmediate(()=>resolve(false)))]);
    delayed.reject(Error('PRIVATE late failure'));
    await pending;
    assert.equal(settled,true);
    assert.equal(signal.aborted,true);
    assert.deepEqual(calls,tiers.slice(0,tiers.indexOf(tier)+1));
    assert.deepEqual(view(),[]);
  }
});

test('a late reader failure cannot replace or reject a newer preview',async()=>{
  let first;
  const delayed=Promise.withResolvers();
  const {api,view}=fixture({summary:({signal,query})=>{
    if (query==='first') { first=signal; return delayed.promise; }
    return [row('current')];
  }});
  const old=api.search({...search,query:'first'});
  await api.search(search);
  delayed.reject(Error('PRIVATE obsolete history'));
  await old;
  assert.ok(first.aborted);
  assert.deepEqual(view().map(x=>x.eventId),['current']);
  const active=fixture({conversation:async()=>{throw Error('still current');}});
  await assert.rejects(active.api.search(search),/still current/);
});

test('manual recall does not query deeper sources once every visible selection is found',async()=>{
  const {api,view}=fixture({conversation:()=>[row('selected')],summary:()=>assert.fail('unnecessary read')});
  api.dismiss('dismissed');
  await api.search({...search,automatic:false,selected:['selected','dismissed']});
  assert.deepEqual(view().map(x=>x.eventId),['selected']);
});

test('a replacement launched by an abort handler keeps its own cancellation signal',async()=>{
  const calls=[];
  let replacement, latest;
  const {api,view}=fixture({summary:({query,signal})=>{
    calls.push(query);
    if (query==='first') signal.addEventListener('abort',()=>{
      replacement=api.search({...search,query:'newest'});
    });
    else latest=signal;
    return new Promise(()=>{});
  }});
  const first=api.search({...search,query:'first'});
  const superseded=api.search({...search,query:'second'});
  assert.deepEqual(calls,['first','newest']);
  api.dismiss('old');
  assert.ok(latest.aborted);
  await Promise.all([first,superseded,replacement]);
  assert.deepEqual(view(),[]);
});

test('only complete local alternative groups match and strict search keeps explicit task links',async()=>{
  const inputs=[];
  let view;
  const api=recallPreview({...scope,signal:new AbortController().signal,
    readers:{summary:request=>{
      inputs.push(request);
      return [row('partial',{text:'queue'}),row('translation',{text:'열 상태 대기'}),
        row('linked',{text:'retry'}),row('direct',{text:'worker queue'}),
        row('foreign',{text:'대기 열',realmId:'other'})];
    }},countTokens:Buffer.byteLength,render:items=>{view=items;},
    expandLocalQuery:()=>assert.fail('strict search cannot expand')});
  const options={...search,query:'worker queue',approvedLocalQuery:'worker queue',
    relatedTasks:['linked'],matchAll:true,alternatives:['대기 열']};
  await api.search(options);
  assert.deepEqual(view.map(item=>item.eventId),['linked','direct','translation']);
  assert.deepEqual(view[2].reason.alternative,['대기','열']);
  assert.equal(JSON.stringify(inputs).includes('대기'),false);
  api.dismiss('translation');
  await api.search(options);
  assert.deepEqual(view.map(item=>item.eventId),['linked','direct']);
  for (const bad of [{matchAll:'false'},{alternatives:['!!!']},{alternatives:['a'.repeat(129)]},
    {alternatives:Array(5).fill('word')},{automatic:false,selected:['direct']}]) {
    await api.search({...options,...bad});
    assert.deepEqual(view,[]);
  }
  assert.equal(inputs.length,2);
});

test('task context follows only visible complete matches across tiers, never a chain',async()=>{
  const options={...search,query:'queue stall',matchAll:true,followTask:true};
  const note=(id,text,extras={})=>row(id,{taskId:'build',text,...extras});
  const {api,view}=fixture({
    conversation:()=>[note('a','queue stall timeout')],
    summary:()=>[note('b','queue timeout restart'),note('unrelated','queue notice'),
      note('foreign','queue timeout',{realmId:'elsewhere'}),
      note('other','queue timeout',{taskId:'different'})],
    vault:()=>[note('chain','queue restart'),note('missing','timeout only')]
  });
  await api.search({...options,followTask:false});
  assert.deepEqual(view().map(r=>r.eventId),['a']);
  await api.search(options);
  assert.deepEqual(view().map(r=>r.eventId),['a','b']);
  assert.equal(view()[1].reason.contextEvent,'a');
  assert.deepEqual(view()[1].reason.matches,['queue']);
  const budget=Buffer.byteLength(JSON.stringify(view()));
  await api.search({...options,budget:budget-1});
  assert.deepEqual(view().map(r=>r.eventId),['a']);
  api.dismiss('a');
  await api.search(options);
  assert.deepEqual(view(),[]);
});

test('implicit, stale, graph-only and over-budget matches cannot expand task context',async()=>{
  const anchor=row('a',{taskId:'task',text:'build blocked quota '+'x'.repeat(1024)});
  const options={...search,query:'build blocked',matchAll:true,followTask:true};
  const {api,view}=fixture({summary:()=>[anchor],vault:()=>[row('b',{taskId:'task',text:'build quota'})]});
  await api.search({...options,budget:512});
  assert.deepEqual(view(),[]);
  await api.search({...options,followTask:'yes'});
  assert.deepEqual(view(),[]);
  anchor.superseded=true;
  await api.search({...options,budget:4096});
  assert.deepEqual(view().map(r=>r.eventId),['a']);
  anchor.text='build unrelated';
  await api.search({...options,budget:4096});
  assert.deepEqual(view(),[]);
});
