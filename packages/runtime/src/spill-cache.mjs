import {createCipheriv,createDecipheriv,randomBytes,randomUUID} from 'node:crypto';

const kinds=new Set(['log','tool','index','embedding','cache']);
const remote=new Set(['remote-ram','remote-ssd']);
const valid=n=>Number.isSafeInteger(n) && n>=0;
const check=ok=>{if (!ok) throw new Error('Cache unavailable');};

// Inert, replaceable bytes only. Durable execution state belongs in checkpointStore.
// Each authenticated transport must enforce absolute expiry even if the client
// crashes between a write and its acknowledgement. Only opaque IDs cross the wire.
export function spillCache({realm,project,key,authorize,now=Date.now,targets,timeoutMs=2000}) {
  check([realm,project].every(v=>typeof v==='string' && v.length>0 && v.length<=128));
  check(key?.type==='secret' && key.symmetricKeySize===32 && typeof authorize==='function');
  check(valid(timeoutMs) && timeoutMs>0 && timeoutMs<=30000);
  const stores=new Map(), entries=new Map();
  for (const {id,tier,put,get} of targets) {
    check(typeof id==='string' && id.length>0 && !stores.has(id) && remote.has(tier));
    check(typeof put==='function' && typeof get==='function');
    stores.set(id,{id,tier,put,get});
  }
  function allowed(entry,action,target) {
    const {kind,expires,token}=entry;
    check(authorize(Object.freeze({realm,project,kind,expires,token,action,
      target:target?.id,tier:target?.tier ?? 'local-ram'}))===true);
    const at=now();
    check(valid(at) && at<expires && entries.get(token)===entry);
    return at;
  }
  function expire() {
    const at=now();
    check(valid(at));
    for (const [token,entry] of entries) if (entry.expires<=at) {
      entry.bytes?.fill(0);
      entries.delete(token);
    }
  }
  function local(kind,bytes,expires) {
    expire();
    check(kinds.has(kind) && valid(expires) && bytes instanceof Uint8Array && bytes.length<=1048576);
    const token=randomUUID();
    const entry={kind,expires,token,copies:[],size:bytes.length};
    entries.set(token,entry);
    try {
      entry.last=allowed(entry,'store');
      entry.bytes=Buffer.from(bytes);
      return token;
    } catch (error) { entries.delete(token); throw error; }
  }
  const aad=(entry,target)=>Buffer.from(JSON.stringify(['spill-v1',realm,project,
    entry.token,entry.kind,entry.expires,target.id,target.tier]));
  async function request(entry,target,action,signal,bytes) {
    signal?.throwIfAborted();
    const at=allowed(entry,action,target);
    const deadline=Math.min(timeoutMs,entry.expires-at);
    const timer=new AbortController();
    const abort=timer.signal;
    const stop=signal ? AbortSignal.any([signal,abort]) : abort;
    const end=performance.now()+deadline;
    const cancelled=Promise.withResolvers();
    const cancel=()=>cancelled.reject(new Error('Transfer stopped'));
    stop.throwIfAborted();
    const handle=setTimeout(()=>timer.abort(),deadline);
    stop.addEventListener('abort',cancel,{once:true});
    try {
      const ref={token:entry.token,expires:entry.expires,signal:stop};
      const result=await Promise.race([cancelled.promise,Promise.resolve().then(()=>{
        stop.throwIfAborted();
        allowed(entry,action,target);
        return action==='put'?target.put(ref,bytes):target.get(ref);
      })]);
      stop.throwIfAborted();
      check(performance.now()<end);
      allowed(entry,action,target);
      return result;
    } finally { clearTimeout(handle); stop.removeEventListener('abort',cancel); }
  }
  async function recover(entry,target,signal) {
    const data=await request(entry,target,'get',signal);
    check(data instanceof Uint8Array && data.length===entry.size+28);
    const body=Buffer.from(data);
    const decipher=createDecipheriv('aes-256-gcm',key,body.subarray(0,12));
    decipher.setAAD(aad(entry,target));
    decipher.setAuthTag(body.subarray(-16));
    const plain=decipher.update(body.subarray(12,-16));
    try { decipher.final(); return plain; }
    catch (error) { plain.fill(0); throw error; }
  }
  async function spill({idleMs,replicas,signal}) {
    expire();
    check(valid(idleMs) && Array.isArray(replicas) && replicas.length>0 &&
      new Set(replicas).size===replicas.length && replicas.every(id=>stores.has(id)));
    const destinations=replicas.map(id=>stores.get(id));
    const at=now();
    const entry=[...entries.values()].filter(e=>e.bytes && !e.busy && at-e.last>=idleMs)
      .sort((a,b)=>a.last-b.last)[0];
    if (!entry) return null;
    const revision=entry.revision;
    entry.busy=true;
    try {
      for (const target of destinations) allowed(entry,'put',target);
      for (const target of destinations) {
        const iv=randomBytes(12);
        const cipher=createCipheriv('aes-256-gcm',key,iv);
        cipher.setAAD(aad(entry,target));
        const body=Buffer.concat([iv,cipher.update(entry.bytes),cipher.final(),cipher.getAuthTag()]);
        await request(entry,target,'put',signal,body);
        const verified=await recover(entry,target,signal);
        try { check(verified.equals(entry.bytes)); } finally { verified.fill(0); }
      }
      for (const target of destinations) allowed(entry,'put',target);
      signal?.throwIfAborted();
      if (revision!==entry.revision) return null;
      entry.copies=destinations;
      entry.bytes.fill(0);
      delete entry.bytes;
      return entry.token;
    } finally { entry.busy=false; }
  }
  async function read(token,signal) {
    expire();
    const entry=entries.get(token);
    check(entry);
    signal?.throwIfAborted();
    entry.last=allowed(entry,'read');
    entry.revision=randomUUID();
    if (entry.bytes) return Buffer.from(entry.bytes);
    for (const target of entry.copies) {
      let bytes;
      try {
        bytes=await recover(entry,target,signal);
        allowed(entry,'read');
        signal?.throwIfAborted();
        return bytes;
      } catch { bytes?.fill(0); signal?.throwIfAborted(); }
    }
    throw new Error('Cache unavailable');
  }
  return Object.freeze({local,spill,read,expire});
}
