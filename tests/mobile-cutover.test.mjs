import {mobileRoom} from '../packages/runtime/src/mobile-room.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {mobileOutbox} from '../packages/runtime/src/mobile-outbox.mjs';
import {alertOutbox} from '../packages/runtime/src/alerts.mjs';
import {cutover} from '../packages/runtime/src/cutover.mjs';

test('lost mobile acknowledgement blocks a writer change until the attempt is reconciled',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const scope={realmId:randomUUID(),logicalProjectId:randomUUID(),deviceId:randomUUID(),
    pairingId:randomUUID(),ownerHostId:randomUUID(),roomId:randomUUID(),participantId:randomUUID()};
  const feature={realmId:scope.realmId,logicalProjectId:scope.logicalProjectId,feature:'control'};
  const command=randomUUID();
  let paired=true;
  const connect=()=>mobileOutbox(db,scope,()=>paired);
  const alerts=alertOutbox(db,{...scope,authorize:()=>paired,now:()=>10});
  const gate=cutover(db,feature);
  const room=mobileRoom(db,scope,()=>paired?'owner':null);
  room.create();
  const phone=connect();
  phone.draft(command,'synthetic text');
  const packet=phone.take(command);
  const request={command,writer:'legacy',epoch:1,inputDigest:packet.digest,decision:'approved'};
  const {dispatch,attempt}=gate.begin(request);
  assert.equal(dispatch,true);
  room.accept(packet); // transport drops the initial receipt
  const ids={runId:randomUUID(),attemptId:attempt};
  alerts.watch(ids,50);
  alerts.ingest({...ids,sequence:1,state:'running'});
  const snapshots=()=>{
    const {epoch,revision}=gate.status();
    const snapshot=(source,state)=>({...feature,epoch,revision,source,complete:true,count:1,
      digest:createHash('sha256').update(JSON.stringify([command,state])).digest('hex')});
    return {legacy:snapshot('legacy','applied'),organis:snapshot('organis',
      connect().status(command).state==='acknowledged'?'applied':'unknown')};
  };
  const reopened=connect();
  assert.equal(reopened.take(command),null);
  assert.equal(gate.begin(request).dispatch,false);
  assert.throws(()=>gate.change('organis',snapshots()));
  gate.reconcile({...request,attempt,outcome:'applied'});
  assert.throws(()=>gate.change('organis',snapshots()));
  reopened.reconcile(room.lookup(command));
  assert.equal(room.history().length,1);
  alerts.ingest({...ids,sequence:2,state:'completed'});
  const [notice]=alerts.pending();
  assert.ok(!JSON.stringify(notice).includes(packet.body));
  assert.equal(alerts.open(notice.ticket).state,'completed');
  gate.change('organis',snapshots());
  assert.equal(gate.begin({...request,writer:'organis',epoch:2}).dispatch,false);
  gate.change('legacy',snapshots());
  assert.equal(gate.begin({...request,epoch:3}).dispatch,false);
  reopened.revoke();
  paired=false;
  assert.throws(()=>alerts.open(notice.ticket));
  assert.throws(()=>phone.status(command));
});

import {mobileDelivery} from '../packages/runtime/src/mobile-cutover.mjs';

for (const accepted of [true,false]) test('lost cancellation response, delivery first: '+accepted,t=>{
  const stores=Array.from({length:4},()=>new DatabaseSync(':memory:'));
  t.after(()=>stores.forEach(db=>db.close()));
  const [authority,phone,host,witness]=stores;
  const scope={realmId:randomUUID(),logicalProjectId:randomUUID(),deviceId:randomUUID(),
    pairingId:randomUUID(),ownerHostId:randomUUID(),roomId:randomUUID(),participantId:randomUUID()};
  const feature={realmId:scope.realmId,logicalProjectId:scope.logicalProjectId,feature:'control'};
  const gate=cutover(authority,feature,witness);
  const client=mobileOutbox(phone,scope,()=>true);
  const room=mobileRoom(host,scope,()=>'owner');
  room.create();
  const connect=()=>mobileDelivery(authority,scope,client,room,witness);
  const command=randomUUID();
  client.draft(command,'fixture');
  const packet=client.take(command);
  const approval={writer:'legacy',epoch:1,decision:'approved'};
  assert.throws(()=>connect().begin({...packet,roomId:randomUUID()},approval));
  assert.throws(()=>connect().begin({...packet,digest:'0'.repeat(64)},approval));
  assert.throws(()=>connect().begin({...packet,body:'different'},approval));
  assert.throws(()=>connect().begin(packet,{...approval,decision:'expired'}));
  assert.equal(gate.status().revision,0);
  assert.equal(connect().begin(packet,approval).dispatch,true);
  assert.equal(connect().begin(packet,approval).dispatch,false);
  const cancel=client.cancel(command);
  assert.throws(()=>connect().begin(packet,approval));
  assert.equal(connect().recover(command).state,'uncertain');
  if (accepted) room.accept(packet);
  room.cancel(cancel);
  const snapshots=()=>{
    const {revision,epoch}=gate.status();
    const snapshot=(source,state)=>({...feature,source,epoch,revision,complete:true,count:1,
      digest:createHash('sha256').update(JSON.stringify([command,state])).digest('hex')});
    return {legacy:snapshot('legacy',room.lookup(command).state),
      organis:snapshot('organis',client.status(command).state)};
  };
  // Simulate a stop after the phone commit and before updating the authority.
  client.reconcile(room.lookup(command));
  assert.equal(gate.compare(snapshots()).equal,true);
  assert.throws(()=>gate.change('organis',snapshots()));
  const other=mobileDelivery(authority,{...scope,roomId:randomUUID()},client,room,witness);
  assert.throws(()=>other.recover(command));
  assert.equal(gate.status().uncertain,1);
  assert.equal(connect().recover(command).outcome,accepted?'applied':'not-applied');
  assert.deepEqual(connect().recover(command),{state:'no-pending-attempt'});
  assert.equal(gate.change('organis',snapshots()).epoch,2);
  assert.equal(gate.begin({...approval,writer:'organis',epoch:2,command,inputDigest:packet.digest}).dispatch,false);
  assert.equal(gate.change('legacy',snapshots()).epoch,3);
  assert.equal(room.history().length,accepted?1:0);
});

test('mobile recovery refuses an empty or unrelated authority without initializing it',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const scope={realmId:randomUUID(),logicalProjectId:randomUUID(),deviceId:randomUUID(),
    pairingId:randomUUID(),ownerHostId:randomUUID(),roomId:randomUUID(),participantId:randomUUID()};
  const witness=new DatabaseSync(':memory:');
  t.after(()=>witness.close());
  const connect=()=>mobileDelivery(db,scope,{},{},witness);
  assert.throws(connect,/cutover/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM sqlite_master').get().n,0);
  cutover(db,{...scope,feature:'search'});
  assert.throws(connect,/cutover/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM cutover_owner').get().n,1);
  cutover(db,{...scope,feature:'control'},witness);
  assert.doesNotThrow(connect);
});
