import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {randomUUID,randomBytes,subtle} from 'node:crypto';
import {verifyCollectionConsent} from '../../packages/runtime/src/collection-grant.mjs';

const child=spawn(process.argv[2],[],{stdio:['pipe','pipe','inherit']});
const exit=once(child,'exit');
const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
const timer=setTimeout(()=>child.kill(),15000);
try {
  const pk=Buffer.from((await lines.next()).value,'base64');
  const key=await subtle.importKey('spki',pk,{name:'ECDSA',namedCurve:'P-256'},true,['verify']);
  const pair=await subtle.generateKey('Ed25519',false,['sign','verify']);
  const writer=Buffer.from(await subtle.exportKey('spki',pair.publicKey)).toString('base64');
  const base={realmId:randomUUID(),logicalProjectId:randomUUID(),hostId:randomUUID(),
    registrationId:randomUUID(),checkoutId:randomUUID(),deviceId:randomUUID(),generation:1,
    syncSpace:randomUUID(),epoch:1,stream:randomUUID(),recipients:randomBytes(32).toString('hex'),
    expiresAt:Date.now()+30000};
  async function review(scope,wire,mode='active') {
    child.stdin.write([JSON.stringify(scope),wire,mode,''].join('\n'));
    const line=await lines.next();
    assert.equal(line.done,false);
    return line.value;
  }
  let accepted=0,denied=0;
  for (const [operation,provider] of [['enroll-writer','codex'],['read-record','codex'],['read-record','claude']]) {
    const scope={...base,operation,provider,writer:operation==='read-record'?writer:null};
    await verifyCollectionConsent(scope,key,async c=>{
      const wire=JSON.stringify(c);
      const reject=async (expected,body,mode)=>{
        assert.equal(await review(expected,body,mode),'denied');
        denied++;
      };
      for (const field of ['realmId','logicalProjectId','hostId','registrationId','checkoutId','deviceId',
        'generation','operation','syncSpace','epoch','provider','stream','recipients','writer']) {
        const value=typeof c[field]==='number'?2:randomUUID();
        await reject(scope,JSON.stringify({...c,[field]:value}));
      }
      for (const change of [{domain:'other'},{nonce:'bad'},{expiresAt:Date.now()-1},
        {expiresAt:Date.now()+180000},{extra:'field'},{writer:null,operation:'read-record'},
        {provider:'unknown'},{deviceId:'invalid'},{recipients:'0'}]) {
        await reject({...scope,...change},JSON.stringify({...c,...change}));
      }
      await reject(scope,wire.replace('{','{"domain":"organis.collection.v1",'));
      await reject(scope,wire+' ');
      await reject({...scope,expiresAt:scope.expiresAt-1000},wire);
      await reject(scope,JSON.stringify({...c,expiresAt:scope.expiresAt+1000}));
      await reject(scope,wire,'shortened');
      await reject(scope,wire,'withdraw');
      await reject(scope,wire,'inactive');
      await reject(scope,wire,'unpaired');
      await reject(scope,wire,'replaced');
      const signature=Buffer.from(await review(scope,wire),'base64');
      assert.equal(signature.length,64);
      return signature;
    },new AbortController().signal);
    accepted++;
  }
  child.stdin.end();
  assert.deepEqual(await exit,[0,null]);
  console.log(JSON.stringify({accepted,denied}));
} finally {
  clearTimeout(timer);
  if (child.exitCode===null) child.kill();
}
