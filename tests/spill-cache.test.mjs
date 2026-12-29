import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeySync} from 'node:crypto';
import {spillCache} from '../packages/runtime/src/spill-cache.mjs';

const bytes=Buffer.from('example tool output');
const policy={idleMs:10,replicas:['a','b']};
function setup(timeoutMs=1000) {
  const control={time:10,allowed:()=>true};
  const blobs=new Map();
  const targets=['a','b'].map(id=>({
    id,tier:id==='a'?'remote-ram':'remote-ssd',
    put:async(ref,data)=>{
      assert.deepEqual(Object.keys(ref).sort(),['expires','signal','token']);
      assert.ok(!data.includes(bytes));
      blobs.set(id+ref.token,data);
      await control.afterPut?.(ref,id);
    },
    get:ref=>blobs.get(id+ref.token)
  }));
  const cache=spillCache({realm:'fixture',project:'test',key:generateKeySync('aes',{length:256}),
    authorize:scope=>control.allowed(scope),now:()=>control.time,targets,timeoutMs});
  const token=cache.local('tool',bytes,200);
  control.time=20;
  return {cache,control,blobs,token};
}

test('cold replicas survive corruption of one copy but never cross target or TTL',async()=>{
  const {cache,control,blobs,token}=setup();
  const hot=cache.local('index',bytes,200);
  assert.equal(await cache.spill(policy),token);
  assert.equal(await cache.spill(policy),null);
  assert.equal(blobs.size,2);
  const original=Buffer.from(blobs.get('a'+token));
  blobs.get('a'+token)[15]^=1;
  assert.deepEqual(await cache.read(token),bytes);
  blobs.set('b'+token,original);
  await assert.rejects(cache.read(token));
  assert.deepEqual(await cache.read(hot),bytes);
  control.time=200;
  await assert.rejects(cache.read(hot));
  await assert.rejects(cache.read(token));
});

test('denial, duplicate targets and failed replica verification retain local bytes',async()=>{
  const {cache,control,blobs,token}=setup();
  control.allowed=scope=>scope.target!=='b';
  await assert.rejects(cache.spill(policy));
  await assert.rejects(cache.spill({...policy,replicas:['a','a']}));
  assert.equal(blobs.size,0);
  control.allowed=()=>true;
  control.afterPut=(_,id)=>{ if(id==='b') blobs.get(id+token)[1]^=1; };
  await assert.rejects(cache.spill(policy));
  blobs.clear();
  assert.deepEqual(await cache.read(token),bytes);
});

test('timeout, cancellation and concurrent access preserve the only local copy',async()=>{
  for (const mode of ['timeout','abort','access','revoked']) {
    const {cache,control,blobs,token}=setup(mode==='timeout'?25:1000);
    const controller=new AbortController();
    const started=Promise.withResolvers(), wait=Promise.withResolvers();
    control.afterPut=ref=>{ started.resolve(ref); return wait.promise; };
    const pending=cache.spill({...policy,signal:controller.signal});
    const ref=await started.promise;
    if (mode==='abort') controller.abort();
    if (mode==='revoked') control.allowed=scope=>!scope.target;
    if (mode==='access') assert.deepEqual(await cache.read(token),bytes);
    if (mode==='access' || mode==='revoked') wait.resolve();
    if (mode==='access') assert.equal(await pending,null);
    else await assert.rejects(pending);
    if (mode==='timeout' || mode==='abort') assert.equal(ref.signal.aborted,true);
    wait.resolve();
    blobs.clear();
    assert.deepEqual(await cache.read(token),bytes);
  }
});
