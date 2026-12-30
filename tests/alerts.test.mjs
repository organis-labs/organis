import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {alertOutbox} from '../packages/runtime/src/alerts.mjs';

const ids={runId:randomUUID(),attemptId:randomUUID()};
const event=(sequence,state,extra={})=>({...ids,sequence,state,...extra});
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'alerts-'));
  const file=join(dir,'events.sqlite');
  const scope={realmId:randomUUID(),logicalProjectId:randomUUID(),deviceId:randomUUID()};
  const control={time:10,allow:true};
  let db;
  t.after(()=>{if(db?.isOpen) db.close();rmSync(dir,{recursive:true,force:true});});
  function connect(extra={}) {
    if (db?.isOpen) db.close();
    db=new DatabaseSync(file);
    return alertOutbox(db,{...scope,...extra,now:()=>control.time,authorize:()=>control.allow});
  }
  const api=connect();
  api.watch(ids,30);
  return {api,control,connect};
}

test('only an opaque ticket and generic lock screen text survive offline retries',t=>{
  const {api,connect,control}=fixture(t);
  const approval=event(1,'awaiting_approval',{expiresAt:20});
  assert.throws(()=>api.ingest({...approval,prompt:'private'}));
  assert.throws(()=>api.ingest({...approval,attemptId:randomUUID()}));
  assert.equal(api.ingest(approval),true);
  assert.equal(api.ingest(approval),false);
  assert.throws(()=>api.ingest(event(1,'completed')));
  const [notice]=api.pending();
  assert.deepEqual(notice,{ticket:notice.ticket,title:'Organis',body:'Open Organis to view an update.'});
  const next=connect();
  assert.deepEqual(next.pending(),[notice]);
  assert.equal(next.acknowledge(notice.ticket),true);
  assert.equal(next.acknowledge(notice.ticket),false);
  assert.deepEqual(next.pending(),[]);
  assert.equal(next.open(notice.ticket).state,'awaiting_approval');
  control.allow=false;
  assert.throws(()=>next.open(notice.ticket),{code:'SCOPE_DENIED'});
  assert.throws(()=>next.pending(),{code:'SCOPE_DENIED'});
  control.allow=true;
  control.time=20;
  assert.equal(next.open(notice.ticket),null);
  const [expired]=next.pending();
  assert.equal(next.open(expired.ticket).state,'approval_expired');
  for(const field of ['realmId','logicalProjectId','deviceId']) {
    const other=connect({[field]:randomUUID()});
    assert.deepEqual(other.pending(),[]);
    assert.equal(other.open(expired.ticket),null);
    assert.equal(other.acknowledge(expired.ticket),false);
  }
});

test('unconfirmed, delayed, cancelled and late terminal results remain distinct',t=>{
  const {api,control,connect}=fixture(t);
  assert.deepEqual(api.pending(),[]);
  control.time=30;
  const [missing]=api.pending();
  assert.equal(api.open(missing.ticket).state,'unconfirmed');
  api.ingest(event(1,'running'));
  const [delayed]=api.pending();
  assert.equal(api.open(delayed.ticket).state,'delayed');
  assert.equal(api.open(missing.ticket),null);
  api.ingest(event(2,'cancelled'));
  assert.equal(api.ingest(event(3,'completed')),false);
  const restarted=connect();
  assert.equal(restarted.open(delayed.ticket),null);
  const [notice]=restarted.pending();
  assert.equal(restarted.open(notice.ticket).state,'cancelled');
});

test('repair validates scoped contiguous ranges atomically and suppresses stale notices',async t=>{
  const {api}=fixture(t);
  api.ingest(event(3,'completed'));
  const notice=api.pending();
  await assert.rejects(api.repair(ids,3,async()=>[event(1,'running'),event(2,'failed')]));
  await assert.rejects(api.repair(ids,3,async()=>[event(1,'running')]));
  await assert.rejects(api.repair(ids,3,async()=>[event(1,'running'),event(2,'action_required',{runId:randomUUID()})]));
  assert.equal(await api.repair(ids,3,async({from,to})=>{
    assert.equal(from,1);
    assert.equal(to,2);
    return [event(1,'running'),event(2,'action_required')];
  }),2);
  assert.deepEqual(api.pending(),notice);
  assert.equal(api.open(notice[0].ticket).state,'completed');
  assert.equal(await api.repair(ids,3,()=>assert.fail('already complete')),0);
});

test('repair rechecks authorization after reading a missing tail and keeps attempts separate',async t=>{
  const {api,control}=fixture(t);
  const other={...ids,attemptId:randomUUID()};
  api.watch(other,20);
  api.ingest({...other,sequence:1,state:'action_required'});
  await assert.rejects(api.repair(ids,1,async()=>{
    control.allow=false;
    return [event(1,'failed')];
  }),{code:'SCOPE_DENIED'});
  control.allow=true;
  assert.equal(api.status(ids).sequence,0);
  assert.equal(await api.repair(ids,1,async()=>[event(1,'failed')]),1);
  assert.equal(api.status(other).state,'action_required');
  assert.deepEqual(api.pending().map(({ticket})=>api.open(ticket).state).sort(),['action_required','failed']);
});

test('advertised tail survives offline restart and invalidates a stale approval before fetching',async t=>{
  const {api,connect,control}=fixture(t);
  api.ingest(event(1,'awaiting_approval',{expiresAt:90}));
  const [notice]=api.pending();
  await assert.rejects(api.repair(ids,103,async()=>{
    assert.equal(api.openInApp(notice.ticket),null);
    throw new Error('offline');
  }),/offline/);
  const restarted=connect();
  assert.equal(restarted.status(ids).state,'unconfirmed');
  assert.deepEqual(restarted.pending(),[]);
  control.time=31;
  const [unknown]=restarted.inbox();
  assert.equal(unknown.state,'unconfirmed');
  assert.throws(()=>restarted.ingest(event(2,'completed')));
  const pages=[];
  const read=async({runId,attemptId,from,to})=>{
    assert.deepEqual({runId,attemptId},ids);
    pages.push([from,to]);
    return Array.from({length:to-from+1},(_,i)=>event(from+i,from+i===103?'failed':'running'));
  };
  assert.equal(await restarted.repair(ids,2,read),100);
  assert.deepEqual(restarted.inbox(),[unknown]);
  assert.equal(restarted.open(unknown.ticket).sequence,101);
  assert.equal(restarted.status(ids).sequence,101);
  const next=connect();
  assert.equal(await next.resumeRepairs(read),2);
  assert.deepEqual(pages,[[2,101],[102,103]]);
  assert.equal(next.open(unknown.ticket),null);
  assert.equal(next.inbox()[0].state,'failed');
  await assert.rejects(next.repair(ids,104,read));
  assert.equal(await next.resumeRepairs(read),0);
  assert.equal(next.inbox()[0].state,'failed');
});

test('recovery fills sparse history and never reads another device or a local-only journal',async t=>{
  const {api,connect}=fixture(t);
  api.ingest(event(4,'completed'));
  api.ingest(event(2,'running'));
  const [complete]=api.pending();
  const foreign=connect({deviceId:randomUUID()});
  assert.equal(await foreign.resumeRepairs(()=>assert.fail()),0);
  const next=connect();
  const local={runId:randomUUID(),attemptId:randomUUID(),state:'failed'};
  next.localTerminal([local]);
  await assert.rejects(next.repair(local,2,()=>assert.fail()));
  for (const expected of [1,3]) {
    assert.equal(await next.resumeRepairs(async({from,to})=>{
      assert.equal(from,expected);
      assert.equal(to,expected);
      return [event(from,'running')];
    }),1);
  }
  assert.deepEqual(next.pending(),[complete]);
  assert.equal(await next.resumeRepairs(()=>assert.fail()),0);
});

test('an offline producer cannot starve another attempt or leak a transport error',async t=>{
  const {api,connect,control}=fixture(t);
  const other={...ids,attemptId:randomUUID()};
  api.watch(other,30);
  for (const ref of [ids,other]) {
    await assert.rejects(api.repair(ref,1,async()=>{throw new Error('offline');}));
  }
  const restarted=connect();
  await assert.rejects(restarted.resumeRepairs(async ref=>{
    if (ref.attemptId===ids.attemptId) throw new Error('private endpoint');
    return [{...other,sequence:1,state:'completed'}];
  }),error=>/Retry pending/.test(error.message) && !error.message.includes('private'));
  assert.equal(restarted.status(other).state,'completed');
  await assert.rejects(restarted.resumeRepairs(async()=>{
    control.allow=false;
    return [event(1,'failed')];
  }),{code:'SCOPE_DENIED'});
  control.allow=true;
  assert.equal(restarted.status(ids).state,'unconfirmed');
  assert.equal(await restarted.resumeRepairs(async()=>[event(1,'failed')]),1);
});

test('a hidden unconfirmed notice cannot be read before its deadline after restart',async t=>{
  const {api,control,connect}=fixture(t);
  const other={...ids,attemptId:randomUUID()};
  api.watch(other,30);
  await assert.rejects(api.repair(ids,3,async()=>{throw new Error('offline');}));
  control.time=30;
  const notices=api.inbox();
  assert.equal(notices.length,2);
  control.time=29;
  const next=connect();
  assert.deepEqual(next.inbox(),[]);
  for (const {ticket} of notices) {
    assert.equal(next.open(ticket),null);
    assert.equal(next.openInApp(ticket),null);
  }
  control.time=30;
  assert.deepEqual(next.inbox(),notices);
  assert.equal(next.openInApp(notices[0].ticket).state,'unconfirmed');
  assert.deepEqual(next.inbox().map(n=>n.unread),[false,true]);
});

test('repair permission failures stop the pass without forwarding transport details',async t=>{
  const {api,connect}=fixture(t);
  const other={...ids,attemptId:randomUUID()};
  api.watch(other,30);
  for (const ref of [ids,other]) {
    await assert.rejects(api.repair(ref,1,async()=>{throw new Error('offline');}));
  }
  const next=connect();
  const calls=[];
  const denial=Object.assign(new Error('private endpoint'),{code:'SCOPE_DENIED',url:'private'});
  await assert.rejects(next.resumeRepairs(async ref=>{
    calls.push(ref.attemptId);
    throw denial;
  }),error=>error!==denial && error.code==='SCOPE_DENIED' && error.message==='Alerts unavailable.' &&
    !('url' in error) && !('cause' in error));
  assert.deepEqual(calls,[ids.attemptId]);
  assert.equal(await next.resumeRepairs(async({attemptId})=>[event(1,'completed',{attemptId})]),2);
});

test('a stalled page cannot block another attempt or reinsert an old approval after retry',async t=>{
  const {api,connect}=fixture(t);
  const other={...ids,attemptId:randomUUID()};
  api.watch(other,30);
  for (const ref of [ids,other]) {
    await assert.rejects(api.repair(ref,1,async()=>{throw new Error('offline');}));
  }
  const next=connect({repairTimeoutMs:40});
  const late=Promise.withResolvers();
  const signals=[];
  await assert.rejects(next.resumeRepairs((ref,{signal})=>{
    signals.push(signal);
    if (ref.attemptId===ids.attemptId) return late.promise;
    assert.equal(signals[0].aborted,true);
    return [{...other,sequence:1,state:'completed'}];
  }),/Retry pending/);
  assert.deepEqual(signals.map(s=>s.aborted),[true,false]);
  assert.equal(next.status(other).state,'completed');
  assert.equal(next.status(ids).state,'unconfirmed');
  assert.equal(await next.resumeRepairs(async()=>[event(1,'failed')]),1);
  late.resolve([event(1,'awaiting_approval',{expiresAt:20})]);
  await new Promise(resolve=>setImmediate(resolve));
  const reopened=connect();
  assert.equal(reopened.status(ids).state,'failed');
  assert.equal(await reopened.resumeRepairs(()=>assert.fail()),0);
  assert.deepEqual(reopened.pending().map(n=>reopened.open(n.ticket).state).sort(),['completed','failed']);
});

test('a repair timeout keeps a known newer tail durable and never reopens an old ticket',async t=>{
  const {connect}=fixture(t);
  for (const repairTimeoutMs of [0,-1,1.1,Infinity,2147483648]) {
    assert.throws(()=>connect({repairTimeoutMs}),{code:'INVALID_ARGUMENT'});
  }
  const api=connect({repairTimeoutMs:30});
  api.ingest(event(1,'awaiting_approval',{expiresAt:20}));
  const [{ticket}]=api.pending();
  await assert.rejects(api.repair(ids,2,(_,{signal})=>new Promise((_,reject)=>{
    signal.addEventListener('abort',()=>reject(new Error('private transport details')),{once:true});
  })),{code:'WAIT_TIMEOUT',retryable:true,message:'Alert page timed out.'});
  const restarted=connect();
  assert.equal(restarted.open(ticket),null);
  assert.equal(restarted.status(ids).state,'unconfirmed');
  assert.equal(await restarted.resumeRepairs(async()=>[event(2,'cancelled')]),1);
  assert.equal(restarted.status(ids).state,'cancelled');
});
