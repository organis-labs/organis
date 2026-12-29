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
