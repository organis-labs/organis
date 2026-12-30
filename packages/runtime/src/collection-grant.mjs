// Main process only. Mint after independent user authorization. The grant
// never crosses IPC and cannot be restored from a transcript or queue.
import {createHash,randomBytes,subtle} from 'node:crypto';
function requireGrant(ok) {
  if (!ok) throw new Error('Desktop collection grant denied');
}
const id=value=>typeof value==='string' && value.length>0 && value.length<=256 &&
  value.trim()===value && value.isWellFormed() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
async function publicId(key,algorithm) {
  requireGrant(key?.type==='public' && key.algorithm.name===algorithm);
  return Buffer.from(await subtle.exportKey('spki',key)).toString('base64');
}

// Pair only against independently authenticated device and recovery fingerprints.
// Never derive the trusted list from an incoming collection request.
export async function recipientFingerprint(key) {
  const spki=await publicId(key,'RSA-OAEP');
  requireGrant(key.algorithm.hash.name==='SHA-256' && key.usages.includes('encrypt'));
  return createHash('sha256').update(Buffer.from(spki,'base64')).digest('hex');
}

export function pinRecipients(db,binding,{syncSpace,epoch,recipients,recoveryFingerprint}) {
  const valid=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
  requireGrant(db.isTransaction && id(syncSpace) && Number.isSafeInteger(epoch) && epoch>0 &&
    valid(recoveryFingerprint) && Array.isArray(recipients) && recipients.length>0 && recipients.length<=32);
  const {realmId,hostId,checkoutId,logicalProjectId}=binding;
  const scope=[realmId,hostId,logicalProjectId,checkoutId,syncSpace];
  const seen=new Set([recoveryFingerprint]), devices=new Set();
  const agent=db.prepare(`SELECT 1 FROM fleet_devices WHERE realm=? AND controller=? AND deviceId=?
    AND generation=? AND role='agent' AND state='paired'`);
  const rows=Array.from(recipients,({deviceId,generation,fingerprint})=>{
    requireGrant(id(deviceId) && Number.isSafeInteger(generation) && generation>0 &&
      valid(fingerprint) && !seen.has(fingerprint) && !devices.has(deviceId) &&
      agent.get(realmId,hostId,deviceId,generation));
    seen.add(fingerprint);
    devices.add(deviceId);
    return {deviceId,generation,fingerprint};
  }).sort((a,b)=>a.fingerprint<b.fingerprint?-1:1);
  // Check across all local checkouts, including detached ones. Removing a
  // checkout must not restore a retired key set or lower the epoch floor.
  const history=db.prepare(`SELECT epoch,recovery,members FROM collection_recipients
    WHERE realm=? AND host=? AND project=? AND space=? AND epoch>=?`);
  for (const prior of history.iterate(realmId,hostId,logicalProjectId,syncSpace,epoch)) {
    requireGrant(epoch===prior.epoch);
    const previous=JSON.parse(prior.members);
    requireGrant(prior.recovery===recoveryFingerprint && previous.length===rows.length &&
      rows.every((row,i)=>row.deviceId===previous[i].deviceId && row.fingerprint===previous[i].fingerprint));
  }
  db.prepare(`INSERT INTO collection_recipients VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(realm,host,project,checkout,space) DO UPDATE SET
      epoch=excluded.epoch,recovery=excluded.recovery,members=excluded.members`)
    .run(...scope,epoch,recoveryFingerprint,JSON.stringify(rows));
}

// Check all siblings and the live local generation in one snapshot. A
// re-pair refreshes only this checkout. Other controllers have their own
// generation counters, but must agree on stable recipient IDs and keys.
const currentRecipients=`NOT EXISTS (SELECT 1 FROM collection_recipients AS peer
      WHERE peer.realm=r.realm AND peer.host=r.host AND peer.project=r.project AND peer.space=r.space
        AND (peer.epoch>r.epoch OR (peer.epoch=r.epoch AND peer.recovery<>r.recovery)
          OR (peer.epoch=r.epoch AND peer.members<>r.members AND (
          json_array_length(peer.members)<>json_array_length(r.members)
          OR EXISTS (SELECT 1 FROM json_each(peer.members) AS p JOIN json_each(r.members) AS x ON x.key=p.key
            WHERE json_extract(p.value,'$.deviceId') IS NOT json_extract(x.value,'$.deviceId')
               OR json_extract(p.value,'$.fingerprint') IS NOT json_extract(x.value,'$.fingerprint'))))))
    AND NOT EXISTS (SELECT 1 FROM json_each(r.members) AS m
      WHERE NOT EXISTS (SELECT 1 FROM fleet_devices AS d
        WHERE d.realm=r.realm AND d.controller=r.host AND d.role='agent' AND d.state='paired'
          AND d.deviceId=json_extract(m.value,'$.deviceId')
          AND d.generation=json_extract(m.value,'$.generation')))`;

function recipientChallenge(nonce,project,space,epoch,recovery,members) {
  const keys=JSON.parse(members).map(({deviceId,fingerprint})=>[deviceId,fingerprint]);
  return createHash('sha256').update(JSON.stringify(
    ['organis.collection.recipients.v1',nonce,project,space,epoch,recovery,keys])).digest('hex');
}

export function recognizesRecipients(db,realmId,approver,nonce,challenge) {
  const eligible=db.prepare(`SELECT r.project,r.space,r.epoch,r.recovery,r.members
    FROM collection_recipients AS r
    JOIN checkout_links AS c ON c.checkout=r.checkout AND c.realm=r.realm AND c.logical=r.project
    JOIN collection_approvers AS a ON a.realm=r.realm AND a.host=r.host AND a.checkout=r.checkout
    JOIN fleet_devices AS writer ON writer.realm=a.realm AND writer.controller=a.host
      AND writer.deviceId=a.device AND writer.generation=a.generation
    WHERE r.realm=? AND a.fingerprint=? AND writer.role='agent' AND writer.state='paired'
      AND ${currentRecipients}`);
  for (const row of eligible.iterate(realmId,approver)) {
    if (recipientChallenge(nonce,row.project,row.space,row.epoch,row.recovery,row.members)===challenge)
      return true;
  }
  return false;
}

export async function recipientGuard(db,binding,project) {
  const {realmId,hostId,checkoutId,logicalProjectId}=binding;
  const {devices,recovery,syncSpace,epoch}=project;
  requireGrant(devices.length>0 && devices.length<=32 && id(syncSpace) && Number.isSafeInteger(epoch));
  const keys=(await Promise.all(devices.map(recipientFingerprint))).sort();
  const backup=await recipientFingerprint(recovery);
  const lookup=db.prepare(`SELECT members FROM collection_recipients AS r
    WHERE realm=? AND host=? AND project=? AND checkout=? AND space=? AND epoch=? AND recovery=?
    AND ${currentRecipients}`);
  const read=()=>lookup.get(realmId,hostId,logicalProjectId,checkoutId,syncSpace,epoch,backup)?.members;
  const pinned=read();
  requireGrant(pinned && JSON.stringify(JSON.parse(pinned).map(row=>row.fingerprint))===JSON.stringify(keys));
  const current=()=>!db.isTransaction && read()===pinned;
  current.challenge=nonce=>recipientChallenge(nonce,logicalProjectId,syncSpace,epoch,backup,pinned);
  return current;
}

export async function approverFingerprint(key) {
  requireGrant(key?.type==='public' && key.algorithm.name==='ECDSA' &&
    key.algorithm.namedCurve==='P-256' && key.usages.includes('verify'));
  const spki=await subtle.exportKey('spki',key);
  return createHash('sha256').update(Buffer.from(spki)).digest('hex');
}

export async function collectionGrant({fleetDb,controllerId,generation,project,deviceId,
  action,provider,stream,signal}) {
  const {realmId,logicalProjectId,syncSpace,epoch,devices,recovery,writer}=project;
  requireGrant([controllerId,realmId,logicalProjectId,syncSpace,deviceId].every(id) &&
    Number.isSafeInteger(generation) && generation>0 && Number.isSafeInteger(epoch) && epoch>0 &&
    Array.isArray(devices) && devices.length>0 && devices.length<=32 &&
    signal instanceof AbortSignal && !signal.aborted);
  requireGrant(action==='enroll' ? writer===undefined :
    action==='open' && ['codex','claude'].includes(provider) && id(stream));
  const paired=fleetDb.prepare(`SELECT 1 FROM main.fleet_devices
    WHERE realm=? AND controller=? AND deviceId=? AND generation=?
    AND state='paired' AND role='agent'`);
  function eligible() {
    return !signal.aborted && !fleetDb.isTransaction &&
      !!paired.get(realmId,controllerId,deviceId,generation);
  }
  requireGrant(eligible());
  const keys=await Promise.all(devices.map(key=>publicId(key,'RSA-OAEP')));
  const recoveryKey=await publicId(recovery,'RSA-OAEP');
  requireGrant(!keys.includes(recoveryKey) && new Set(keys).size===keys.length);
  const recipients=createHash('sha256').update(JSON.stringify([recoveryKey,keys.sort()])).digest('hex');
  const expected=action==='open' ? await publicId(writer,'Ed25519') : null;
  requireGrant(eligible());
  let active=true;
  const current=request=>{
    try {
      active=active && eligible() && request.realmId===realmId &&
        request.logicalProjectId===logicalProjectId && request.syncSpace===syncSpace &&
        request.deviceId===deviceId && request.epoch===epoch && request.action===action &&
        request.writer===expected && request.recipients===recipients &&
        (action==='enroll' || (request.provider===provider && request.stream===stream));
    } catch {active=false;}
    return active;
  };
  const request=Object.freeze({realmId,logicalProjectId,syncSpace,epoch,deviceId,
    action,provider,stream,recipients,writer:expected});
  return Object.freeze(Object.defineProperties(current,{signal:{value:signal},request:{value:request}}));
}

// The approver key comes from the authenticated pairing, never the reply.
// Keep the challenge local. Only accept a signature in the response.
export async function verifyCollectionConsent(scope,key,ask,signal) {
  requireGrant(key?.type==='public' && key.algorithm.name==='ECDSA' &&
    key.algorithm.namedCurve==='P-256' && key.usages.includes('verify') &&
    typeof ask==='function' && !signal.aborted);
  const challenge=Object.freeze({domain:'organis.collection.v1',nonce:randomBytes(32).toString('base64url'),
    realmId:scope.realmId,logicalProjectId:scope.logicalProjectId,hostId:scope.hostId,
    registrationId:scope.registrationId,checkoutId:scope.checkoutId,deviceId:scope.deviceId,
    generation:scope.generation,operation:scope.operation,syncSpace:scope.syncSpace,
    epoch:scope.epoch,provider:scope.provider??null,stream:scope.stream??null,
    recipients:scope.recipients,writer:scope.writer,expiresAt:scope.expiresAt});
  const bytes=Buffer.from(JSON.stringify(challenge));
  const cancelled=Promise.withResolvers();
  const abort=()=>cancelled.resolve(null);
  signal.addEventListener('abort',abort,{once:true});
  try {
    const signature=await Promise.race([cancelled.promise,ask(challenge,signal)]);
    requireGrant(!signal.aborted && signature instanceof Uint8Array && signature.byteLength===64);
    requireGrant(await subtle.verify({name:'ECDSA',hash:'SHA-256'},key,signature,bytes));
    requireGrant(!signal.aborted && Date.now()<scope.expiresAt);
  } finally {signal.removeEventListener('abort',abort);}
}
