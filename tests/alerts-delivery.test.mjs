import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {alertOutbox} from '../packages/runtime/src/alerts.mjs';

function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'alert-delivery-'));
  const scope={realmId:randomUUID(),logicalProjectId:randomUUID(),deviceId:randomUUID()};
  const ids={runId:randomUUID(),attemptId:randomUUID()};
  const control={time:1,denied:null};
  const connections=[];
  t.after(()=>{
    for(const db of connections) if (db.isOpen) db.close();
    rmSync(root,{recursive:true,force:true});
  });
  function connect(extra={}) {
    const db=new DatabaseSync(join(root,'synthetic.sqlite'));
    connections.push(db);
    const api=alertOutbox(db,{...scope,...extra,now:()=>control.time,
      authorize:(_,action)=>control.denied!==action});
    return {...api,close:()=>db.close(),
      expiryCount:()=>db.prepare('SELECT count(*) AS n FROM alert_expiry').get().n};
  }
  const api=connect();
  api.watch(ids,30);
  return {api,ids,connect,control};
}

test('in-app read receipts survive restart independently of OS delivery and retry',t=>{
  const {api,ids,connect}=fixture(t);
  const other=connect();
  api.ingest({...ids,sequence:1,state:'action_required'});
  const [item]=api.inbox();
  assert.deepEqual(item,{ticket:item.ticket,state:'action_required',unread:true});
  assert.deepEqual(other.inbox(),[item]);
  assert.equal(other.openInApp(item.ticket).runId,ids.runId);
  assert.deepEqual(api.inbox(),[{...item,unread:false}]);
  assert.deepEqual(api.pending(),[{ticket:item.ticket,title:'Organis',body:'Open Organis to view an update.'}]);
  api.close();
  other.close();
  const next=connect();
  assert.deepEqual(next.inbox(),[{...item,unread:false}]);
  next.ingest({...ids,sequence:2,state:'completed'});
  const [notice]=next.pending();
  assert.equal(next.acknowledge(notice.ticket),true);
  assert.equal(next.openInApp(item.ticket),null);
  assert.deepEqual(next.inbox(),[{ticket:notice.ticket,state:'completed',unread:true}]);
  assert.deepEqual(next.pending(),[]);
});

test('stale approvals and revoked readers cannot consume a new failure notice',t=>{
  const {api,ids,connect,control}=fixture(t);
  api.ingest({...ids,sequence:1,state:'awaiting_approval',expiresAt:10});
  const [approval]=api.inbox();
  control.time=10;
  assert.equal(api.openInApp(approval.ticket),null);
  const [expired]=api.inbox();
  assert.equal(expired.state,'approval_expired');
  assert.equal(expired.unread,true);
  const writer=connect();
  writer.ingest({...ids,sequence:2,state:'failed'});
  assert.equal(api.openInApp(expired.ticket),null);
  const [failure]=api.inbox();
  for (const denied of ['deliver','read']) {
    control.denied=denied;
    assert.throws(()=>api.inbox(),{code:'SCOPE_DENIED'});
    assert.throws(()=>api.openInApp(failure.ticket),{code:'SCOPE_DENIED'});
  }
  control.denied=null;
  const foreign=connect({deviceId:randomUUID()});
  assert.equal(foreign.openInApp(failure.ticket),null);
  assert.deepEqual(foreign.inbox(),[]);
  assert.deepEqual(api.inbox(),[{ticket:failure.ticket,state:'failed',unread:true}]);
  assert.deepEqual(api.openInApp(failure.ticket),{...ids,sequence:2,state:'failed'});
  assert.equal(api.inbox()[0].unread,false);
});

test('local terminal projection is idempotent and cannot enable OS delivery',t=>{
  const {api,control}=fixture(t);
  const row={runId:randomUUID(),attemptId:randomUUID(),state:'completed'};
  control.denied='local-terminal';
  assert.throws(()=>api.localTerminal([row]));
  control.denied=null;
  assert.throws(()=>api.localTerminal([row,{...row,state:'running'}]));
  assert.deepEqual(api.inbox(),[]);
  api.localTerminal([row,row]);
  const [notice]=api.inbox();
  assert.equal(notice.state,'completed');
  assert.deepEqual(api.pending(),[]);
  api.openInApp(notice.ticket);
  api.localTerminal([row]);
  assert.deepEqual(api.inbox(),[{...notice,unread:false}]);
  assert.deepEqual(api.pending(),[]);
});

test('sibling checkouts and new registrations cannot open a local inbox ticket',t=>{
  const {connect,ids}=fixture(t);
  const scope={registrationId:randomUUID(),checkoutId:randomUUID()};
  const source=connect(scope);
  source.localTerminal([{...ids,state:'completed'}]);
  const [notice]=source.inbox();
  for (const other of [connect(), connect({...scope,registrationId:randomUUID()}),
    connect({...scope,checkoutId:randomUUID()})]) {
    assert.deepEqual(other.inbox(),[]);
    assert.equal(other.openInApp(notice.ticket),null);
  }
  assert.equal(connect(scope).inbox()[0].unread,true);
  assert.throws(()=>connect({registrationId:randomUUID()}));
});

test('observed expiry cannot resurrect an approval after clock rollback or restart',t=>{
  const {api,ids,connect,control}=fixture(t);
  const event={...ids,sequence:1,state:'awaiting_approval',expiresAt:10};
  api.ingest(event);
  const [approval]=api.inbox();
  const concurrent=connect();
  control.time=10;
  assert.equal(concurrent.status(ids).state,'approval_expired');
  control.time=2;
  assert.equal(api.open(approval.ticket),null);
  assert.equal(api.openInApp(approval.ticket),null);
  const [expired]=api.inbox();
  assert.equal(expired.state,'approval_expired');
  assert.equal(expired.unread,true);
  assert.equal(api.pending()[0].ticket,expired.ticket);
  assert.equal(api.acknowledge(expired.ticket),true);
  api.close();
  concurrent.close();
  const reopened=connect();
  assert.equal(reopened.ingest(event),false);
  assert.deepEqual(reopened.inbox(),[expired]);
  assert.deepEqual(reopened.pending(),[]);
  assert.equal(reopened.open(approval.ticket),null);
  reopened.ingest({...event,sequence:2,expiresAt:50});
  const [replacement]=reopened.inbox();
  assert.equal(replacement.state,'awaiting_approval');
  assert.notEqual(replacement.ticket,approval.ticket);
  assert.equal(reopened.openInApp(expired.ticket),null);
  assert.equal(reopened.inbox()[0].unread,true);
});

test('expired arrival and stale clicks retain expiry independently for each attempt and owner',t=>{
  const {api,ids,connect,control}=fixture(t);
  const event={...ids,sequence:1,state:'awaiting_approval',expiresAt:10};
  const other=connect({deviceId:randomUUID()});
  other.watch(ids,30);
  other.ingest(event);
  const second={...ids,attemptId:randomUUID()};
  api.watch(second,30);
  api.ingest({...event,...second});
  const [ticket]=api.inbox();
  control.time=12;
  api.ingest(event);
  assert.equal(api.open(ticket.ticket),null);
  control.time=1;
  assert.equal(api.status(ids).state,'approval_expired');
  assert.equal(api.status(second).state,'approval_expired');
  assert.equal(other.status(ids).state,'awaiting_approval');
  assert.equal(other.openInApp(ticket.ticket),null);
});

test('a pre-upgrade expiry delivery survives a backwards clock without a second receipt',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let time=1;
  const scope={realmId:randomUUID(),logicalProjectId:randomUUID(),deviceId:randomUUID(),
    authorize:()=>true,now:()=>time};
  const ids={runId:randomUUID(),attemptId:randomUUID()};
  const before=alertOutbox(db,scope);
  before.watch(ids,30);
  before.ingest({...ids,sequence:1,state:'awaiting_approval',expiresAt:10});
  const [active]=before.inbox();
  time=11;
  const [expired]=before.inbox();
  assert.equal(before.openInApp(expired.ticket).state,'approval_expired');
  assert.equal(before.acknowledge(expired.ticket),true);
  // Simulate a database created before there was a separate expiry table.
  db.exec('DROP TABLE alert_expiry');
  time=2;
  const upgraded=alertOutbox(db,scope);
  assert.equal(upgraded.open(active.ticket),null);
  assert.deepEqual(upgraded.inbox(),[{...expired,unread:false}]);
  assert.deepEqual(upgraded.pending(),[]);
});

test('failed offline repair rolls back expiry with its event and preserves a later valid request',async t=>{
  const {api,ids,control}=fixture(t);
  control.time=15;
  const first={...ids,state:'running',sequence:1};
  const approval={...ids,state:'awaiting_approval',sequence:2,expiresAt:10};
  await assert.rejects(api.repair(ids,3,async()=>[first,approval,{...ids,state:'invalid',sequence:3}]));
  assert.equal(api.status(ids).sequence,0);
  assert.equal(api.expiryCount(),0);
  control.time=1;
  assert.equal(await api.repair(ids,3,async()=>[first,approval,{...approval,sequence:3}]),3);
  assert.equal(api.status(ids).state,'awaiting_approval');
});
