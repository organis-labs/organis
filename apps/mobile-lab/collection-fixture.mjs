// Disposable simulator only. No live room credentials or signing keys.
import {randomBytes,randomUUID,subtle} from 'node:crypto';
import {readFile,writeFile,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {verifyCollectionConsent} from '../../packages/runtime/src/collection-grant.mjs';

const root=process.argv[2];
if (!root || !(await stat(join(root,'lab.json'))).isFile()) throw Error('Missing simulator fixture');
const key=await subtle.importKey('spki',await readFile(join(root,'collection-public.der')),
  {name:'ECDSA',namedCurve:'P-256'},true,['verify']);
const writer=await subtle.generateKey('Ed25519',false,['sign','verify']);
const scope={realmId:randomUUID(),logicalProjectId:randomUUID(),hostId:randomUUID(),
  registrationId:randomUUID(),checkoutId:randomUUID(),deviceId:randomUUID(),generation:1,
  operation:'read-record',syncSpace:randomUUID(),epoch:1,provider:'codex',stream:randomUUID(),
  recipients:randomBytes(32).toString('hex'),
  writer:Buffer.from(await subtle.exportKey('spki',writer.publicKey)).toString('base64'),
  expiresAt:Date.now()+55000};
const signal=AbortSignal.timeout(55000);
await verifyCollectionConsent(scope,key,async challenge=>{
  const options={flag:'wx',mode:0o600};
  await writeFile(join(root,'collection-scope.json'),JSON.stringify(scope),options);
  await writeFile(join(root,'collection-request.json'),JSON.stringify(challenge),options);
  console.log('Synthetic review ready');
  while (!signal.aborted) {
    try {
      const signature=await readFile(join(root,'collection-response.bin'));
      if (signature.length===64) return signature;
    } catch (error) {if (error.code!=='ENOENT') throw error;}
    await delay(150);
  }
  throw Error('No response');
},signal);
console.log('Synthetic signature verified');
