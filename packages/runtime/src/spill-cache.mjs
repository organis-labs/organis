import {createCipheriv,createDecipheriv,randomBytes,randomUUID} from 'node:crypto';

const kinds=new Set(['log','tool','index','embedding','cache']);
const remote=new Set(['remote-ram','remote-ssd']);
const valid=n=>Number.isSafeInteger(n) && n>=0;
const check=ok=>{if (!ok) throw new Error('Cache unavailable');};

// Inert, replaceable bytes only. Durable execution state belongs in checkpointStore.
// Each authenticated transport must enforce absolute expiry even if the client
// crashes between a write and its acknowledgement. Only opaque IDs cross the wire.
export function spillCache({realm,project,key,authorize,now=Date.now,elapsed=()=>performance.now(),targets,timeoutMs=2000}) {
  check([realm,project].every(v=>typeof v==='string' && v.length>0 && v.length<=128));
  check(key?.type==='secret' && key.symmetricKeySize===32 && typeof authorize==='function');
  check(valid(timeoutMs) && timeoutMs>0 && timeoutMs<=30000);
  const stores=new Map(), entries=new Map();
  for (const {id,tier,put,get} of targets) {
    check(typeof id==='string' && id.length>0 && !stores.has(id) && remote.has(tier));
    check(typeof put==='function' && typeof get==='function');
    stores.set(id,{id,tier,put,get});
  }
  let lastWall=0,lastTick=0;
  function clock() {
    const at=now(), tick=elapsed();
    check(valid(at) && at>=lastWall && Number.isFinite(tick) && tick>=lastTick);
    lastWall=at;
    lastTick=tick;
    return {at,tick};
  }
  function discard(entry) {
    entry.bytes?.fill(0);
    entries.delete(entry.token);
  }
  function remaining(entry,end) {
    const {at,tick}=clock();
    check(entries.get(entry.token)===entry);
    if (at>=entry.expires || tick>=entry.until) discard(entry);
    const left=Math.min(entry.expires-at,entry.until-tick,end-tick);
    check(left>0);
    return left;
  }
  function allowed(entry,action,target) {
    const {kind,expires,token}=entry;
    check(authorize(Object.freeze({realm,project,kind,expires,token,action,
      target:target?.id,tier:target?.tier ?? 'local-ram'}))===true);
    remaining(entry,Infinity);
    return lastWall;
  }
  function expire() {
    const {at,tick}=clock();
    for (const entry of entries.values()) if (entry.expires<=at || entry.until<=tick) discard(entry);
  }
  function local(kind,bytes,expires) {
    expire();
    check(kinds.has(kind) && valid(expires) && bytes instanceof Uint8Array && bytes.length<=1048576);
    const token=randomUUID();
    const {at,tick}=clock();
    const entry={kind,expires,until:tick+(expires-at),token,copies:[],size:bytes.length};
    entries.set(token,entry);
    try {
      entry.last=allowed(entry,'store');
      entry.bytes=Buffer.from(bytes);
      return token;
    } catch (error) { entries.delete(token); throw error; }
  }
  const aad=(entry,target)=>Buffer.from(JSON.stringify(['spill-v1',realm,project,
    entry.token,entry.kind,entry.expires,target.id,target.tier]));
  async function request(entry,target,action,signal,end,bytes) {
    signal?.throwIfAborted();
    remaining(entry,end);
    allowed(entry,action,target);
    const deadline=remaining(entry,end);
    const timer=new AbortController();
    const abort=timer.signal;
    const stop=signal ? AbortSignal.any([signal,abort]) : abort;
    const cancelled=Promise.withResolvers();
    const cancel=()=>cancelled.reject(new Error('Transfer stopped'));
    stop.throwIfAborted();
    const handle=setTimeout(()=>timer.abort(),Math.ceil(deadline));
    stop.addEventListener('abort',cancel,{once:true});
    try {
      const ref={token:entry.token,expires:entry.expires,signal:stop};
      const result=await Promise.race([cancelled.promise,Promise.resolve().then(()=>{
        stop.throwIfAborted();
        allowed(entry,action,target);
        remaining(entry,end);
        stop.throwIfAborted();
        return action==='put'?target.put(ref,bytes):target.get(ref);
      })]);
      stop.throwIfAborted();
      allowed(entry,action,target);
      remaining(entry,end);
      stop.throwIfAborted();
      return result;
    } finally { clearTimeout(handle); stop.removeEventListener('abort',cancel); }
  }
  async function recover(entry,target,signal,end) {
    const data=await request(entry,target,'get',signal,end);
    signal?.throwIfAborted();
    remaining(entry,end);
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
    signal?.throwIfAborted();
    const end=lastTick+timeoutMs;
    const destinations=replicas.map(id=>stores.get(id));
    const at=lastWall;
    const entry=[...entries.values()].filter(e=>e.bytes && !e.busy && at-e.last>=idleMs)
      .sort((a,b)=>a.last-b.last)[0];
    if (!entry) return null;
    const revision=entry.revision;
    entry.busy=true;
    try {
      for (const target of destinations) allowed(entry,'put',target);
      for (const target of destinations) {
        signal?.throwIfAborted();
        remaining(entry,end);
        const iv=randomBytes(12);
        const cipher=createCipheriv('aes-256-gcm',key,iv);
        cipher.setAAD(aad(entry,target));
        const body=Buffer.concat([iv,cipher.update(entry.bytes),cipher.final(),cipher.getAuthTag()]);
        await request(entry,target,'put',signal,end,body);
        const verified=await recover(entry,target,signal,end);
        try { check(verified.equals(entry.bytes)); } finally { verified.fill(0); }
      }
      for (const target of destinations) allowed(entry,'put',target);
      signal?.throwIfAborted();
      remaining(entry,end);
      if (revision!==entry.revision) return null;
      entry.copies=destinations;
      entry.bytes.fill(0);
      delete entry.bytes;
      return entry.token;
    } finally { entry.busy=false; }
  }
  async function read(token,signal) {
    expire();
    const end=lastTick+timeoutMs;
    const entry=entries.get(token);
    check(entry);
    signal?.throwIfAborted();
    const readAt=allowed(entry,'read');
    signal?.throwIfAborted();
    remaining(entry,end);
    entry.last=readAt;
    entry.revision=randomUUID();
    if (entry.bytes) return Buffer.from(entry.bytes);
    for (const [index,target] of entry.copies.entries()) {
      // Reserve time for other replicas. Fast failures leave their unused
      // share available to later attempts.
      const share=remaining(entry,end)/(entry.copies.length-index);
      const attemptEnd=Math.min(end,lastTick+share);
      let bytes;
      try {
        bytes=await recover(entry,target,signal,attemptEnd);
        allowed(entry,'read');
        signal?.throwIfAborted();
        remaining(entry,end);
        return bytes;
      } catch { bytes?.fill(0); signal?.throwIfAborted(); }
    }
    throw new Error('Cache unavailable');
  }
  return Object.freeze({local,spill,read,expire});
}
