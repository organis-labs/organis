import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,rmSync} from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {spawnSync} from 'node:child_process';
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
  return {open,connections,access,scope,dir};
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

test('a new client discovers drafts after process exit without knowing IDs or sending anything',t=>{
  const {dir,scope,open,connections,access}=setup(t);
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import {DatabaseSync} from 'node:sqlite';
    import {randomUUID} from 'node:crypto';
    import {mobileOutbox} from './packages/runtime/src/mobile-outbox.mjs';
    import {generateKeyPair} from 'jose';
    import {createVault} from '@organis/vault';
    const scope=JSON.parse(process.argv[2]);
    const client=mobileOutbox(new DatabaseSync(process.argv[1]),scope,()=>true);
    const [writer,reader,recovery]=await Promise.all([
      generateKeyPair('EdDSA'),generateKeyPair('RSA-OAEP-256'),generateKeyPair('RSA-OAEP-256')]);
    const vault=await createVault({realmId:scope.realmId,logicalProjectId:scope.logicalProjectId,
      epoch:1,writer:writer.publicKey,devices:[reader.publicKey],recovery:recovery.publicKey});
    client.draft(randomUUID(),'PRIVATE_FIRST');
    const interrupted=randomUUID();
    client.draft(interrupted,'PRIVATE_SECOND');
    void client.attach(interrupted,vault,1,writer.privateKey,'image/png',Buffer.from('fixture'));
    process.exit(71);
  `,join(dir,'mobile.sqlite'),JSON.stringify(scope)],{encoding:'utf8',timeout:10000});
  assert.equal(child.status,71,child.stderr);
  access.online=false;
  const fresh=open();
  const {items,next}=fresh.drafts();
  assert.equal(next,null);
  assert.equal(items.length,2);
  assert.deepEqual(items.map(row=>row.attachment),[null,'preparing']);
  for (const item of items) assert.deepEqual(Object.keys(item).sort(),['attachment','commandId']);
  assert.equal(fresh.status(items[0].commandId).body,'PRIVATE_FIRST');
  assert.deepEqual(fresh.unresolved(),[]);
  access.online=true;
  assert.throws(()=>fresh.take(items[1].commandId));
  assert.deepEqual(fresh.drafts().items,items);
  const packet=fresh.take(items[0].commandId);
  assert.equal(packet.body,'PRIVATE_FIRST');
  assert.equal(open().take(items[0].commandId),null);
  assert.deepEqual(fresh.drafts().items,[items[1]]);
  assert.equal(fresh.cancel(items[1].commandId),null);
  assert.deepEqual(fresh.drafts(),{items:[],next:null});
  assert.deepEqual(fresh.unresolved(),[{commandId:packet.commandId,cancelPending:false}]);
  assert.equal(connections[0].isTransaction,false);
});

test('draft pages respect scope and current read grants even across a cancelled cursor',t=>{
  const {open,access,scope,connections}=setup(t);
  const first=open(),other=open({roomId:randomUUID()});
  const ids=Array.from({length:5},()=>randomUUID());
  const foreign=randomUUID();
  other.draft(foreign,'private');
  for (const id of ids) first.draft(id,'fixture');
  for (const key of Object.keys(scope)) assert.deepEqual(open({[key]:randomUUID()}).drafts().items,[]);
  const page=first.drafts({limit:2});
  assert.equal(page.next,ids[1]);
  assert.deepEqual(page.items.map(row=>row.commandId),ids.slice(0,2));
  first.cancel(page.next);
  const second=open().drafts({limit:2,after:page.next});
  assert.deepEqual(second.items.map(row=>row.commandId),ids.slice(2,4));
  assert.deepEqual(first.drafts({after:second.next}),{items:[{commandId:ids[4],attachment:null}],next:null});
  for (const after of [foreign,randomUUID(),'bad']) assert.throws(()=>first.drafts({after}));
  for (const limit of [0,101,1.5,'3']) assert.throws(()=>first.drafts({limit}));
  const denied=mobileOutbox(connections[0],scope,(_,action,id)=>action==='read' && id!==ids[2]);
  assert.throws(()=>denied.drafts({limit:1}),/access unavailable/);
  access.role='removed';
  assert.throws(()=>first.drafts({after:page.next}),/access unavailable/);
  access.role='writer';
  other.revoke();
  assert.throws(()=>first.drafts(),/access unavailable/);
});
