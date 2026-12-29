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
  const phone=connect();
  phone.draft(command,'synthetic text');
  const packet=phone.take(command);
  const request={command,writer:'legacy',epoch:1,inputDigest:packet.digest,decision:'approved'};
  const {dispatch,attempt}=gate.begin(request);
  assert.equal(dispatch,true);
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
  reopened.reconcile({...packet,state:'acknowledged',sequence:1,createdAt:new Date(0).toISOString()});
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
