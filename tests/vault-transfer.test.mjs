import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {decodeProtectedHeader,generateKeyPair} from 'jose';
import {createVault} from '../packages/vault/src/index.mjs';
import {collectionPolicy} from '../packages/vault/src/collection-policy.mjs';
import {collector} from '../packages/vault/src/collector.mjs';
import {syncStore,backupReader} from '../packages/vault/src/sync.mjs';

const digest = value=>createHash('sha256').update(value).digest('hex');

test('a lost receipt and a missing source device do not duplicate restored text or attachments',async t=>{
  const [source,target,recovery,writer]=await Promise.all(
    ['RSA-OAEP-256','RSA-OAEP-256','RSA-OAEP-256','EdDSA'].map(a=>generateKeyPair(a)));
  const space={realmId:'test',logicalProjectId:'fixture',syncSpace:randomUUID()};
  const trusted={...space,epoch:1,writer:writer.publicKey,recovery:recovery.publicKey,
    devices:[source.publicKey,target.publicKey]};
  const objects=new Map();
  const receipts=[];
  let index;
  let loseReceipt=true;
  async function request(path,body) {
    if (path==='append') {
      const id=digest(body);
      objects.set(id,body);
      const receipt={seq:receipts.length+1,digest:id};
      receipts.push(receipt);
      if (loseReceipt) {
        loseReceipt=false;
        throw new Error('lost receipt');
      }
      return Response.json(receipt);
    }
    if (path.startsWith('after/')) return Response.json(receipts.slice(Number(path.slice(6))));
    assert.ok(path.startsWith('object/'));
    return new Response(objects.get(path.slice(7)));
  }
  const attachment=Buffer.from('attachment fixture');
  const backup=new Map();
  {
    const db=new DatabaseSync(':memory:');
    try {
      const vault=await createVault(trusted);
      const policy=collectionPolicy({...space,deviceId:'source',
        grants:{record:['read','send'],attachment:['read','send']}});
      const reader=collector({db,vault,policy,epoch:1,stream:randomUUID(),provider:'codex',
        signingKey:writer.privateKey,approve:()=>true});
      assert.equal(await reader.ingest(1,{type:'event_msg',payload:{type:'user_message',message:'note fixture'}}),'stored');
      assert.equal(await reader.ingest(2,{type:'attachment',mime:'text/plain',bytes:attachment}),'stored');
      const sender=syncStore({db,vault,policy,privateKey:source.privateKey,request});
      const note=db.prepare("SELECT envelope FROM vault_events WHERE kind='record'").get();
      await assert.rejects(sender.upload(note.envelope),/lost receipt/);
      assert.equal(await sender.flush(),2);
      assert.equal(await sender.flush(),0);
      assert.equal(objects.size,2);
      await assert.rejects(sender.recoveryIndex());
      assert.equal(await sender.pullPage(),3);
      index=JSON.parse(JSON.stringify(await sender.recoveryIndex()));
      assert.deepEqual(index.digests,receipts.map(r=>r.digest));
      assert.ok(!JSON.stringify(index).includes('fixture'));
      for (const {envelope} of db.prepare('SELECT envelope FROM vault_inbox').iterate()) {
        backup.set(digest(envelope),envelope);
      }
    } finally { db.close(); }
  }

  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const vault=await createVault(trusted);
  const receive=grants=>syncStore({db,vault,request,privateKey:target.privateKey,
    policy:collectionPolicy({...space,deviceId:'target',grants})});
  const limited=receive({record:['read']});
  await assert.rejects(limited.restore(index),/policy denied/);
  assert.equal(limited.cursor(),2);
  const receiver=receive({record:['read'],attachment:['read']});
  const last=receipts.pop();
  await assert.rejects(receiver.restore(index),/sync rejected/);
  assert.equal(receiver.cursor(),2);
  receipts.push(last);
  assert.deepEqual(await receiver.restore(index),{positions:3,record:1,attachment:1});
  await assert.rejects(receiver.recoveryIndex(),/policy denied/);
  const first=receipts.shift();
  await assert.rejects(receiver.restore(index),/sync rejected/);
  assert.equal(receiver.cursor(),3);
  await assert.rejects(receiver.pullPage(),/recovery incomplete/);
  receipts.unshift(first);
  assert.deepEqual(await receiver.restore(index),{positions:3,record:1,attachment:1});
  assert.equal(await receiver.pullPage(),0);
  assert.equal(receiver.cursor(),3);
  const rows=db.prepare('SELECT envelope FROM vault_inbox ORDER BY seq').all();
  assert.equal(rows.length,2);
  const restored=[];
  for (const {envelope} of rows) {
    const header=decodeProtectedHeader(envelope);
    restored.push(await vault.readRecord(header,envelope,target.privateKey,'pull'));
  }
  assert.equal(JSON.parse(new TextDecoder().decode(restored[0])).text,'note fixture');
  assert.equal(digest(restored[1]),digest(attachment));

  // Simulate loss of the entire relay. This third DB sees only the backup
  // key, independently held index, public policy and ciphertext objects.
  objects.clear();
  receipts.length=0;
  const third=new DatabaseSync(':memory:');
  t.after(()=>third.close());
  const archive=backupReader(index,key=>backup.get(key));
  await assert.rejects(archive('append','data'));
  await assert.rejects(archive('object/'+'f'.repeat(64)));
  const offline=syncStore({db:third,vault:await createVault(trusted),request:archive,
    privateKey:recovery.privateKey,policy:collectionPolicy({...space,deviceId:'recovery',
      grants:{record:['read'],attachment:['read']}})});
  const removed=backup.get(index.digests[2]);
  backup.delete(index.digests[2]);
  await assert.rejects(offline.restore(index));
  assert.equal(offline.cursor(),2);
  backup.set(index.digests[2],removed);
  assert.deepEqual(await offline.restore(index),{positions:3,record:1,attachment:1});
  const recovered=third.prepare('SELECT envelope FROM vault_inbox ORDER BY seq').all();
  assert.deepEqual(recovered,rows);
});
