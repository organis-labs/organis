// Monotonic deny-only notices. A relay cannot enroll a key or undo a loss.
import {recognizesRecipients} from './collection-grant.mjs';
import {createHash,randomBytes,subtle} from 'node:crypto';

function requireValid(ok) {
  if (!ok) throw new Error('Collection revocation unavailable.');
}
const validRealm=value=>typeof value==='string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const digest=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const domain='organis.collection.revoke.v1';
function payload(realmId,fingerprint) {
  requireValid(validRealm(realmId) && digest(fingerprint));
  return Buffer.from(JSON.stringify([domain,realmId,fingerprint]));
}

export async function pinRevoker(db,realmId,publicKey,expectedFingerprint) {
  requireValid(validRealm(realmId) && publicKey?.type==='public' &&
    publicKey.algorithm.name==='Ed25519' && publicKey.usages.includes('verify'));
  const spki=Buffer.from(await subtle.exportKey('spki',publicKey));
  requireValid(!db.isTransaction && createHash('sha256').update(spki).digest('hex')===expectedFingerprint);
  const result=db.prepare('INSERT OR IGNORE INTO collection_revokers VALUES(?,?)').run(realmId,spki);
  requireValid(result.changes===1);
}

async function verify(db,realmId,fingerprint,signature,bytes=payload(realmId,fingerprint)) {
  const read=db.prepare('SELECT spki FROM collection_revokers WHERE realm=?');
  const saved=read.get(realmId);
  requireValid(saved && !db.isTransaction);
  const key=await subtle.importKey('spki',saved.spki,'Ed25519',false,['verify']);
  requireValid(await subtle.verify('Ed25519',key,signature,bytes));
  requireValid(!db.isTransaction && Buffer.from(saved.spki).equals(read.get(realmId)?.spki));
}

export async function exportLoss(db,realmId,fingerprint,key) {
  const bytes=payload(realmId,fingerprint);
  requireValid(key?.type==='private' && !key.extractable && key.algorithm.name==='Ed25519' &&
    !db.isTransaction && db.prepare('SELECT 1 FROM collection_revocations WHERE realm=? AND fingerprint=?')
      .get(realmId,fingerprint));
  const sig=Buffer.from(await subtle.sign('Ed25519',key,bytes));
  await verify(db,realmId,fingerprint,sig);
  return JSON.stringify([domain,realmId,fingerprint,sig.toString('base64url')]);
}

export async function importLoss(db,realmId,notice) {
  requireValid(typeof notice==='string' && notice.length<=512);
  const parsed=JSON.parse(notice);
  requireValid(Array.isArray(parsed) && parsed.length===4 && parsed[0]===domain &&
    parsed[1]===realmId && JSON.stringify(parsed)===notice);
  const [, ,fingerprint,encoded]=parsed;
  requireValid(typeof encoded==='string' && encoded.length===86);
  const sig=Buffer.from(encoded,'base64url');
  requireValid(sig.length===64 && sig.toString('base64url')===encoded);
  await verify(db,realmId,fingerprint,sig);
  requireValid(!db.isTransaction);
  const result=db.prepare('INSERT OR IGNORE INTO collection_revocations VALUES(?,?)').run(realmId,fingerprint);
  return {fingerprint,changed:result.changes===1};
}

// A positive answer is bound to a single unpredictable query. Only negative
// evidence is persisted. Authenticate the requester before calling answerStatus.
const statusDomain='organis.collection.status.v2';
export function statusFields(realmId,query) {
  requireValid(validRealm(realmId) && typeof query==='string' && query.length<=384);
  const fields=JSON.parse(query);
  requireValid(Array.isArray(fields) && fields.length===5 && digest(fields[4]) && fields[0]===statusDomain &&
    fields[1]===realmId && digest(fields[2]) && typeof fields[3]==='string' &&
    /^[A-Za-z0-9_-]{43}$/.test(fields[3]) && JSON.stringify(fields)===query);
  return fields;
}

export async function answerStatus(db,realmId,query,key) {
  requireValid(key?.type==='private' && !key.extractable && key.algorithm.name==='Ed25519');
  const fields=statusFields(realmId,query);
  const fingerprint=fields[2];
  const lost=db.prepare('SELECT 1 FROM collection_revocations WHERE realm=? AND fingerprint=?');
  const check=()=>{
    requireValid(!db.isTransaction);
    if (lost.get(realmId,fingerprint)) return false;
    requireValid(recognizesRecipients(db,realmId,fingerprint,fields[3],fields[4]));
    return true;
  };
  if (!check()) return exportLoss(db,realmId,fingerprint,key);
  const bytes=Buffer.from(query);
  const sig=Buffer.from(await subtle.sign('Ed25519',key,bytes));
  await verify(db,realmId,fingerprint,sig,bytes);
  if (!check()) return exportLoss(db,realmId,fingerprint,key);
  return sig.toString('base64url');
}

export async function refreshStatus(db,realmId,fingerprint,request,signal,challenge) {
  requireValid(typeof request==='function' && !signal.aborted && digest(fingerprint) && validRealm(realmId));
  const nonce=randomBytes(32).toString('base64url');
  const query=JSON.stringify([statusDomain,realmId,fingerprint,nonce,challenge(nonce)]);
  const waiting=Promise.withResolvers();
  const stop=()=>waiting.resolve(null);
  const lifetime=AbortSignal.any([signal,AbortSignal.timeout(10000)]);
  lifetime.addEventListener('abort',stop,{once:true});
  try {
    const result=await Promise.race([waiting.promise,request(query,lifetime)]);
    requireValid(!lifetime.aborted && typeof result==='string' && result.length<=512);
    if (result.startsWith('[')) {
      const fields=JSON.parse(result);
      requireValid(Array.isArray(fields) && fields[2]===fingerprint);
      return await importLoss(db,realmId,result);
    }
    const sig=Buffer.from(result,'base64url');
    requireValid(sig.length===64 && sig.toString('base64url')===result);
    await verify(db,realmId,fingerprint,sig,Buffer.from(query));
    requireValid(!lifetime.aborted);
    return null;
  } finally {lifetime.removeEventListener('abort',stop);}
}
