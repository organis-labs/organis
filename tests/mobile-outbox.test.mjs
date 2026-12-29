import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,rmSync} from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {mobileOutbox} from '../packages/runtime/src/mobile-outbox.mjs';

function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'mobile-outbox-'));
  const scope={realmId:randomUUID(),logicalProjectId:randomUUID(),deviceId:randomUUID(),
    pairingId:randomUUID(),ownerHostId:randomUUID(),roomId:randomUUID(),participantId:randomUUID()};
  const access={role:'writer',online:true};
  const connections=[];
  t.after(()=>{
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(dir,{recursive:true,force:true});
  });
  function open(change={}) {
    const db=new DatabaseSync(join(dir,'mobile.sqlite'));
    connections.push(db);
    return mobileOutbox(db,{...scope,...change},(_scope,action)=>
      access.role!=='removed' && (action==='read' || action==='receipt' ||
        (access.role==='writer' && (action==='draft' || access.online))));
  }
  return {open,connections,access};
}
const ack=packet=>({...packet,state:'acknowledged',sequence:23,createdAt:'2026-01-01T00:00:00.000Z'});

test('offline draft never sends on reconnect and uncertain work survives reboot and double taps',t=>{
  const {open,connections,access}=setup(t);
  const a=open(),b=open(),id=randomUUID();
  access.online=false;
  const draft=a.draft(id,'fixture');
  assert.deepEqual(b.draft(id,'fixture'),draft);
  assert.throws(()=>b.draft(id,'changed'));
  assert.throws(()=>a.take(id));
  access.online=true;
  assert.equal(b.status(id).state,'unsent');
  const packet=a.take(id);
  assert.equal(b.take(id),null);
  connections.forEach(db=>db.close());
  const fresh=open();
  assert.equal(fresh.status(id).state,'uncertain');
  assert.equal(fresh.take(id),null);
  for (const bad of [{digest:'other'},{roomId:randomUUID()},{ownerHostId:randomUUID()},
    {state:'missing'},{sequence:0},{messageId:randomUUID()}]) {
    assert.throws(()=>fresh.reconcile({...ack(packet),...bad}));
  }
  assert.equal(fresh.status(id).state,'uncertain');
  const delivered=fresh.reconcile(ack(packet));
  assert.equal(delivered.sequence,23);
  assert.deepEqual(fresh.reconcile(ack(packet)),delivered);
  assert.throws(()=>fresh.reconcile({...ack(packet),sequence:24}));
  assert.equal(fresh.take(id),null);
});

test('room role, device scope and pairing revocation apply to stale views across rooms',t=>{
  const {open,access,connections}=setup(t);
  const a=open(),id=randomUUID();
  a.draft(id,'private fixture');
  const b=open({roomId:randomUUID()}),other=randomUUID();
  b.draft(other,'other fixture');
  for (const field of ['roomId','realmId','ownerHostId','logicalProjectId','deviceId','participantId','pairingId']) {
    assert.throws(()=>open({[field]:randomUUID()}).status(id),{code:'SCOPE_DENIED'});
  }
  access.role='viewer';
  assert.throws(()=>a.take(id));
  assert.equal(a.status(id).state,'unsent');
  access.role='removed';
  assert.throws(()=>a.status(id));
  a.revoke();
  access.role='writer';
  assert.throws(()=>b.status(other));
  assert.throws(()=>open().take(id));
  assert.throws(()=>open().draft(randomUUID(),'new'));
  assert.equal(connections[0].prepare('SELECT count(body) n FROM mobile_messages').get().n,0);
  assert.equal(open({pairingId:randomUUID()}).draft(randomUUID(),'fresh').state,'unsent');
});

test('terminal rejection cannot become an acknowledgement or silently resubmit',t=>{
  const {open}=setup(t);
  const a=open(),id=randomUUID();
  a.draft(id,'synthetic');
  const packet=a.take(id);
  const denial={...packet,state:'rejected',sequence:null,createdAt:null};
  assert.equal(a.reconcile(denial).state,'rejected');
  assert.throws(()=>a.reconcile(ack(packet)));
  assert.equal(open().take(id),null);
});
