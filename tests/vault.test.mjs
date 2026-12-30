import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPair} from 'jose';
import {createVault, open} from '@organis/vault';

const [a,b,recovery,other] = await Promise.all(Array.from({length:4}, () => generateKeyPair('RSA-OAEP-256')));
const writer = await generateKeyPair('EdDSA');
const ref = {recordId:'test-record-01', kind:'record', epoch:1};
const first = {realmId:'personal', logicalProjectId:'demo', epoch:1, writer:writer.publicKey,
  devices:[a.publicKey,b.publicKey], recovery:recovery.publicKey};
const data = new TextEncoder().encode('synthetic note');
const saved = await seal(first, ref, data, writer.privateKey);

test('offline recovery works across rotation, removal only affects future data', async () => {
  const next = {...first, devices:[b.publicKey], epoch:2};
  const newer = {...ref, epoch:2};
  const current = await seal(next, newer, data, writer.privateKey);
  for (const key of [a,b,recovery]) assert.deepEqual(await open(first, ref, saved, key.privateKey), data);
  for (const key of [b,recovery]) assert.deepEqual(await open(next, newer, current, key.privateKey), data);
  await assert.rejects(open(next, newer, current, a.privateKey));
  await assert.rejects(open(first, ref, saved, other.privateKey));
  await assert.rejects(seal(first, newer, data, writer.privateKey));
  await assert.rejects(open(next, newer, saved, b.privateKey));
});
test('binary attachments and context cannot be substituted', async () => {
  const bytes = crypto.getRandomValues(new Uint8Array(4096));
  const file = {...ref, kind:'attachment'};
  const encrypted = await seal(first, file, bytes, writer.privateKey);
  assert.deepEqual(await open(first, file, encrypted, recovery.privateKey), bytes);
  await assert.rejects(open(first, ref, encrypted, a.privateKey));
  await assert.rejects(open(first, {...file,recordId:'other'}, encrypted, a.privateKey));
  for (const change of [{realmId:'work'}, {logicalProjectId:'other'}, {recovery:other.publicKey},
    {devices:[a.publicKey,other.publicKey]}]) {
    await assert.rejects(open({...first,...change}, file, encrypted, a.privateKey));
  }
});
test('invalid writers, duplicate recipients and malformed input are rejected', async () => {
  const untrusted = await generateKeyPair('EdDSA');
  await assert.rejects(seal(first, ref, data, untrusted.privateKey));
  await assert.rejects(open({...first,writer:untrusted.publicKey}, ref, saved, a.privateKey));
  for (const devices of [[],[recovery.publicKey],[a.publicKey,a.publicKey],[a.privateKey]]) {
    await assert.rejects(seal({...first,devices}, ref, data, writer.privateKey));
  }
  await assert.rejects(open(first, ref, saved.slice(0,-8), a.privateKey));

});

async function seal(policy, ref, bytes, signingKey) {
  return (await createVault(policy)).seal(ref, bytes, signingKey);
}

test('live policy rotation rejects rollback, project changes and concurrent stale writes', async () => {
  const policy = {...first,devices:[...first.devices]};
  const vault = await createVault(policy);
  policy.devices.length = 0;
  const next = {...first, devices:[b.publicKey], epoch:2};
  await assert.rejects(vault.rotate({...next,logicalProjectId:'other'}));
  await assert.rejects(vault.rotate({...next,epoch:3}));
  const valid = await vault.seal(ref, data, writer.privateKey);
  assert.deepEqual(await vault.open(ref, valid, a.privateKey), data);
  const stale = assert.rejects(vault.seal(ref, data, writer.privateKey), /Invalid vault/);
  const rotation = vault.rotate(next);
  const duplicate = assert.rejects(vault.rotate(next), /Invalid vault/);
  const write = assert.rejects(vault.seal(ref, data, writer.privateKey));
  await Promise.all([rotation,write,stale,duplicate]);
  await assert.rejects(vault.rotate(first));
  await assert.rejects(vault.seal(ref, data, writer.privateKey));
  await assert.rejects(vault.open(ref, saved, a.privateKey));
  const newer = {...ref,epoch:2};
  const fresh = await vault.seal(newer, data, writer.privateKey);
  assert.deepEqual(await vault.open(newer, fresh, b.privateKey), data);
  await assert.rejects(vault.open(newer, fresh, a.privateKey));
});

test('writer and backup key changes preserve historical recovery only with its original policy', async () => {
  const vault = await createVault(first);
  const signer = await generateKeyPair('EdDSA');
  const latest = {...first,epoch:2,writer:signer.publicKey,recovery:other.publicKey};
  const key = {...ref,epoch:2};
  await vault.rotate(latest);
  await assert.rejects(vault.seal(key, data, writer.privateKey));
  const message = await vault.seal(key, data, signer.privateKey);
  await assert.rejects(vault.open(key, message, recovery.privateKey));
  assert.deepEqual(await vault.open(key, message, other.privateKey), data);
  await assert.rejects(open(first, ref, saved, other.privateKey));
  assert.deepEqual(await open(first, ref, saved, recovery.privateKey), data);
});

test('epoch alone is bound, device ordering is immaterial', async () => {
  assert.deepEqual(await open({...first, devices:[b.publicKey,a.publicKey]}, ref, saved, b.privateKey), data);
  await assert.rejects(open({...first, epoch:2}, {...ref,epoch:2}, saved, b.privateKey), /Invalid vault/);
});

test('input limits and policy validation', async () => {
  const vault = await createVault(first);
  for (const epoch of [0,1.5,'1',Number.MAX_SAFE_INTEGER+1]) {
    await assert.rejects(createVault({...first,epoch}), /Invalid vault/);
  }
  for (const change of [{recovery:undefined},{writer:writer.privateKey},{writer:a.publicKey},
    {devices:Array(33).fill(a.publicKey)}]) {
    await assert.rejects(createVault({...first,...change}), /Invalid vault/);
  }
  for (const recordId of ['', ' bad', 'bad ', 'a'.repeat(257)]) {
    await assert.rejects(vault.seal({...ref,recordId}, data, writer.privateKey), /Invalid vault/);
  }
  await assert.rejects(vault.seal({...ref,kind:'invalid'}, data, writer.privateKey), /Invalid vault/);
  const limit = 8 * 1024 * 1024;
  await assert.rejects(vault.seal(ref, 'text', writer.privateKey), /Invalid vault/);
  await assert.rejects(vault.seal(ref, new Uint8Array(limit+1), writer.privateKey), /Invalid vault/);
  await assert.rejects(vault.open(ref, 'a'.repeat(3*limit+1), a.privateKey), /Invalid vault/);
  const max = {...ref, recordId:'a'.repeat(256)};
  const bytes = new Uint8Array(limit);
  const archive = await vault.seal(max, bytes, writer.privateKey);
  assert.deepEqual(await vault.open(max, archive, a.privateKey), bytes);
});

test('live reads stop at rotation start even when the replacement policy fails validation',async ()=>{
  const vault=await createVault(first);
  const pending=vault.open(ref,saved,a.privateKey);
  const invalid=assert.rejects(vault.rotate({...first,epoch:3}));
  const during=vault.open(ref,saved,a.privateKey);
  await Promise.all([invalid,assert.rejects(pending),assert.rejects(during)]);
  assert.deepEqual(await vault.open(ref,saved,a.privateKey),data);
});
