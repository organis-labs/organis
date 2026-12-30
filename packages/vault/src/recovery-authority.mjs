// Independent of the archive and its transport. No listener or default URL.
import {createHash,randomUUID,webcrypto} from 'node:crypto';

const {subtle}=webcrypto;
const check=ok=>{if (!ok) throw Error('Recovery authority unavailable or inconsistent');};
const hex=value=>typeof value==='string' && /^[0-9a-f]{64}$/.test(value);
const uuid=value=>typeof value==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const digest=rows=>sha(JSON.stringify(rows));
const challenge=(space,nonce,signature)=>Buffer.from(JSON.stringify(['organis-head-v1',space,nonce,signature]));

function decode(value) {
  check(typeof value==='string' && /^[A-Za-z0-9_-]{86}$/.test(value));
  const bytes=Buffer.from(value,'base64url');
  check(bytes.toString('base64url')===value);
  return bytes;
}

export function recoveryCommitment(space,digests) {
  return Buffer.from(JSON.stringify(['organis-recovery-v1',space,digests.length,digest(digests)]));
}

export async function verifyRecoveryIndex(key,space,digests,signature) {
  check(await subtle.verify('Ed25519',key,decode(signature),recoveryCommitment(space,digests)));
  return sha(Buffer.from(await subtle.exportKey('spki',key)));
}

// Expose only respond to an independently authenticated reader. Publication
// is local to the trusted backup coordinator after verifying durable storage.
export function recoveryAuthority({db,space,publicKey,signingKey,allow}) {
  check(uuid(space) && typeof allow==='function');
  db.exec(`CREATE TABLE IF NOT EXISTS recovery_publications(
    space TEXT PRIMARY KEY, signer TEXT NOT NULL, positions INTEGER NOT NULL,
    prefix TEXT NOT NULL, signature TEXT NOT NULL) STRICT`);
  const load=db.prepare('SELECT * FROM recovery_publications WHERE space=?');
  function allowed(action,signature) {
    check(allow(Object.freeze({space,action,signature}))===true);
  }
  return Object.freeze({
    async publish(index) {
      check(index?.version===1 && index.space===space && Array.isArray(index.digests));
      const {signature}=index;
      const rows=Array.from(index.digests);
      check(rows.length>0 && rows.every(hex));
      const signer=await verifyRecoveryIndex(publicKey,space,rows,signature);
      const prefix=digest(rows);
      allowed('publish',signature);
      db.exec('BEGIN IMMEDIATE');
      try {
        const old=load.get(space);
        if (old) check(old.signer===signer && old.positions>0 && old.positions<=rows.length &&
          digest(rows.slice(0,old.positions))===old.prefix);
        db.prepare(`INSERT INTO recovery_publications VALUES (?,?,?,?,?)
          ON CONFLICT(space) DO UPDATE SET positions=excluded.positions,
          prefix=excluded.prefix,signature=excluded.signature`).run(space,signer,rows.length,prefix,signature);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      return rows.length;
    },
    async respond(request) {
      const nonce=request?.nonce;
      check(request?.space===space && uuid(nonce));
      const signature=load.get(space)?.signature;
      decode(signature);
      allowed('confirm',signature);
      const proof=await subtle.sign('Ed25519',signingKey,challenge(space,nonce,signature));
      allowed('confirm',signature);
      check(load.get(space)?.signature===signature);
      return Object.freeze({signature,proof:Buffer.from(proof).toString('base64url')});
    }
  });
}

// Each confirmation returns its own short-lived synchronous predicate. A
// concurrent restore cannot replace or extend another operation's evidence.
export function recoveryClient({space,publicKey,authorityKey,exchange,signal,timeoutMs=10000}) {
  check(uuid(space) && signal instanceof AbortSignal && typeof exchange==='function' &&
    Number.isSafeInteger(timeoutMs) && timeoutMs>0 && timeoutMs<=30000);
  let keysChecked=false;
  return Object.freeze({publicKey,async confirm(target) {
    if (!keysChecked) {
      const fingerprints=await Promise.all([publicKey,authorityKey].map(async key=>
        sha(Buffer.from(await subtle.exportKey('spki',key)))));
      check(fingerprints[0]!==fingerprints[1]);
      keysChecked=true;
    }
    check(target===space);
    if (signal.aborted) throw Error('Recovery confirmation cancelled');
    const nonce=randomUUID();
    const deadline=performance.now()+timeoutMs;
    const timeout=new AbortController();
    const timer=setTimeout(()=>timeout.abort(),timeoutMs);
    const stop=AbortSignal.any([signal,timeout.signal]);
    const active=()=>!stop.aborted && performance.now()<deadline;
    const {promise,reject}=Promise.withResolvers();
    const cancel=()=>reject(Error('Recovery confirmation cancelled'));
    stop.addEventListener('abort',cancel,{once:true});
    try {
      const response=await Promise.race([exchange(Object.freeze({space,nonce}),stop),promise]);
      const {signature,proof}=response;
      decode(signature);
      check(active() && await subtle.verify('Ed25519',authorityKey,decode(proof),challenge(space,nonce,signature)));
      check(active());
      return id=>active() && id===space ? signature : null;
    } finally {
      clearTimeout(timer);
      stop.removeEventListener('abort',cancel);
    }
  }});
}

// Never infer two independent confirmations from the same key or from a
// caller-provided flag. The receiver pins this pair on its first restore.
const witnessPins=new WeakMap();
export function witnessPin(client,space) {
  const entry=witnessPins.get(client);
  if (!entry) return null;
  check(entry.space===space);
  return entry.pin;
}

export async function witnessedRecoveryClient({space,publicKey,primary,witness,signal,timeoutMs}) {
  const endpoints=[primary,witness].map(({authorityKey,exchange})=>({authorityKey,exchange}));
  const keys=[publicKey,...endpoints.map(row=>row.authorityKey)];
  const prints=await Promise.all(keys.map(async key=>{
    check(key.type==='public' && key.algorithm.name==='Ed25519');
    return sha(Buffer.from(await subtle.exportKey('spki',key)));
  }));
  check(new Set(prints).size===3);
  check(uuid(space) && signal instanceof AbortSignal && endpoints.every(row=>typeof row.exchange==='function'));
  const client=Object.freeze({publicKey,async confirm(target) {
    check(target===space && !signal.aborted);
    const cancel=new AbortController();
    const active=AbortSignal.any([signal,cancel.signal]);
    try {
      const checks=await Promise.all(endpoints.map(endpoint=>recoveryClient({
        space,publicKey,...endpoint,signal:active,timeoutMs
      }).confirm(space)));
      const current=id=>{
        if(id!==space || signal.aborted) return null;
        const left=checks[0](space);
        return left && left===checks[1](space) ? left : null;
      };
      check(current(space)!==null);
      return current;
    } catch(error) {
      cancel.abort();
      throw error;
    }
  }});
  witnessPins.set(client,{space,pin:digest([prints[0],...prints.slice(1).sort()])});
  return client;
}
