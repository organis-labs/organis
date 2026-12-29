import {refreshVisibility,revision,withdrawn} from './visibility.mjs';
import {randomUUID} from 'node:crypto';
import {collectionAccess} from './collection-policy.mjs';
import {createHash} from 'node:crypto';
import {decodeProtectedHeader} from 'jose';

const hash = value => createHash('sha256').update(value).digest('hex');
const valid = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const requireValid = ok => { if (!ok) throw new Error('Vault sync rejected'); };

const maxEnvelope = 24 * 1024 * 1024;

// Bound the decoded stream even when Content-Length is absent or incorrect.
async function readBody(response, limit, json = false) {
  const reader = response.body?.getReader();
  if (!reader) {
    // In-memory transports have already materialized the response.
    const value = json ? await response.json() : await response.text();
    requireValid(Buffer.byteLength(json ? JSON.stringify(value) : value) <= limit);
    return value;
  }
  const decoder = new TextDecoder('utf-8', {fatal:true});
  let remaining = limit;
  let text = '';
  try {
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      remaining -= value.byteLength;
      requireValid(remaining >= 0);
      text += decoder.decode(value,{stream:true});
    }
    text += decoder.decode();
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
  return json ? JSON.parse(text) : text;
}

// Transport is injected, never auto-configured. A committed cursor means all
// preceding ciphertext was authenticated, opened and durably inserted.
export function syncStore({db, vault, privateKey, request, policy, authorizeDeletion}) {
  const space = vault.syncSpace;
  requireValid(typeof space === 'string');
  const access = collectionAccess(db,vault,policy);
  db.exec(`CREATE TABLE IF NOT EXISTS vault_visibility (
     space TEXT PRIMARY KEY, version INTEGER NOT NULL, restoring TEXT) STRICT;
     CREATE TABLE IF NOT EXISTS vault_withdrawals (
     space TEXT NOT NULL, target TEXT NOT NULL, marker TEXT NOT NULL, envelope TEXT,
     PRIMARY KEY(space,target)) STRICT;
     CREATE TABLE IF NOT EXISTS vault_inbox (
     space TEXT NOT NULL, seq INTEGER NOT NULL, digest TEXT NOT NULL,
     envelope TEXT NOT NULL, PRIMARY KEY(space,seq), UNIQUE(space,digest)) STRICT;
     CREATE TABLE IF NOT EXISTS vault_duplicates (
     space TEXT NOT NULL, seq INTEGER NOT NULL, digest TEXT NOT NULL,
     PRIMARY KEY(space,seq), FOREIGN KEY(space,digest) REFERENCES vault_inbox(space,digest)) STRICT;
     CREATE TABLE IF NOT EXISTS vault_receipts (
     space TEXT NOT NULL, seq INTEGER NOT NULL, digest TEXT NOT NULL,
     PRIMARY KEY(space,seq)) STRICT;
     CREATE TABLE IF NOT EXISTS vault_sent (
     space TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(space,digest)) STRICT`);
  const position = db.prepare(`SELECT max(
    coalesce((SELECT max(seq) FROM vault_inbox WHERE space=?),0),
    coalesce((SELECT max(seq) FROM vault_duplicates WHERE space=?),0)) AS n`);
  const cursor = () => {
    access.requireBound();
    return position.get(space,space).n;
  };
  function consistent(seq,digest) {
    const receipt=db.prepare('SELECT digest FROM vault_receipts WHERE space=? AND seq=?').get(space,seq);
    requireValid(!receipt || receipt.digest===digest);
  }
  const bump=()=>db.prepare(`INSERT INTO vault_visibility VALUES (?,1,NULL)
    ON CONFLICT(space) DO UPDATE SET version=version+1`).run(space);
  function mark(target,marker,envelope=null) {
    const added=db.prepare('INSERT OR IGNORE INTO vault_withdrawals VALUES (?,?,?,?)')
      .run(space,target,marker,envelope).changes;
    if (added) bump();
    return added;
  }
  function authorize(target,epoch,action) {
    requireValid(valid(target) && policy && authorizeDeletion?.(Object.freeze({space,target,epoch,action}))===true);
    access.require('tombstone','read');
    if (action==='create' || action==='upload') access.require('tombstone','send');
  }
  async function withdraw(target,{epoch,signingKey}) {
    revision(db,space);
    authorize(target,epoch,'create');
    const source=stored.get(space,target)?.envelope;
    requireValid(source && hash(source)===target);
    const header=decodeProtectedHeader(source);
    requireValid(header.space===space && ['record','attachment'].includes(header.kind));
    access.require(header.kind,'read');
    const ref={epoch,kind:'tombstone',recordId:randomUUID()};
    const envelope=await vault.seal(ref,Buffer.from(target,'ascii'),signingKey);
    authorize(target,epoch,'create');
    access.require(header.kind,'read');
    revision(db,space);
    db.exec('BEGIN IMMEDIATE');
    let added;
    try {
      added=mark(target,hash(envelope),envelope);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    if (added) refreshVisibility(db,space);
    return {withdrawn:true,duplicate:!added};
  }
  async function inspect(header,envelope,purpose) {
    const bytes=await vault.readRecord(header,envelope,privateKey,purpose);
    try {
      if (header.kind!=='tombstone') return null;
      const target=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
      authorize(target,header.epoch,purpose);
      return target;
    } finally { bytes.fill(0); }
  }
  function commit(seq,digest,envelope,target,pin) {
    let added;
    db.exec('BEGIN IMMEDIATE');
    try {
      const active=db.prepare('SELECT restoring FROM vault_visibility WHERE space=?').get(space);
      requireValid((active?.restoring ?? null)===pin);
      if (target) added=mark(target,digest);
      consistent(seq,digest);
      const prior = db.prepare(`SELECT digest FROM vault_inbox WHERE space=? AND seq=?
        UNION ALL SELECT digest FROM vault_duplicates WHERE space=? AND seq=?`).get(space,seq,space,seq);
      if (prior) requireValid(prior.digest === digest);
      else {
        requireValid(seq === cursor()+1);
        const original = db.prepare('SELECT envelope FROM vault_inbox WHERE space=? AND digest=?').get(space,digest);
        if (original) {
          requireValid(original.envelope === envelope);
          db.prepare('INSERT INTO vault_duplicates VALUES (?,?,?)').run(space,seq,digest);
        } else db.prepare('INSERT INTO vault_inbox VALUES (?,?,?,?)').run(space,seq,digest,envelope);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    if (added) refreshVisibility(db,space);
  }
  async function upload(envelope) {
    revision(db,space);
    requireValid(typeof envelope === 'string' && envelope.length <= maxEnvelope);
    const header = decodeProtectedHeader(envelope);
    requireValid(header.space === space);
    access.require(header.kind,'read');
    access.require(header.kind,'send');
    await inspect(header,envelope,'upload');
    access.require(header.kind,'send');
    const digest = hash(envelope);
    revision(db,space);
    requireValid(!withdrawn(db,space,digest));
    const res = await request('append',envelope);
    requireValid([200,201].includes(res.status));
    const receipt = await readBody(res,4096,true);
    requireValid(receipt.digest === digest && Number.isSafeInteger(receipt.seq) && receipt.seq > 0);
    // Preserve any previously witnessed position, even when the upload
    // acknowledgement arrives after another connection has pulled the page.
    db.exec('BEGIN IMMEDIATE');
    try {
      consistent(receipt.seq,digest);
      const conflict=db.prepare(`SELECT 1 FROM vault_inbox WHERE space=? AND seq=? AND digest<>?
        UNION ALL SELECT 1 FROM vault_duplicates WHERE space=? AND seq=? AND digest<>?`)
        .get(space,receipt.seq,digest,space,receipt.seq,digest);
      requireValid(!conflict);
      db.prepare('INSERT OR IGNORE INTO vault_receipts VALUES (?,?,?)').run(space,receipt.seq,digest);
      db.prepare('INSERT OR IGNORE INTO vault_sent VALUES (?,?)').run(space,digest);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return receipt;
  }
  async function flush() {
    access.requireRead();
    // Never send a legacy envelope or an envelope intended for a different project.
    let count = 0;
    revision(db,space);
    const seen = db.prepare('SELECT 1 FROM vault_sent WHERE space=? AND digest=?');
    for (const {marker,envelope} of db.prepare('SELECT marker,envelope FROM vault_withdrawals WHERE space=? AND envelope IS NOT NULL').all(space)) {
      if (!seen.get(space,marker)) { await upload(envelope); count++; }
    }
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vault_events'").get()) return count;
    // Do not hold a read snapshot across network calls or key operations.
    const high=db.prepare('SELECT max(rowid) AS last FROM vault_events').get().last;
    const next=db.prepare('SELECT rowid,envelope FROM vault_events WHERE rowid>? AND rowid<=? AND envelope IS NOT NULL ORDER BY rowid LIMIT 1');
    let after=0;
    for (;;) {
      const row=next.get(after,high);
      if (!row) break;
      after=row.rowid;
      const {envelope}=row;
      requireValid(envelope.length <= maxEnvelope);
      const header = decodeProtectedHeader(envelope);
      if (header.space === undefined) throw new Error('Legacy record has no space; migrate separately before sync');
      if (header.space !== space || withdrawn(db,space,hash(envelope)) || seen.get(space,hash(envelope))) continue;
      await upload(envelope);
      count++;
    }
    return count;
  }
  async function pageAfter(last) {
    access.requireRead();
    const response = await request('after/'+last);
    requireValid(response.status === 200);
    const page = await readBody(response,32768,true);
    requireValid(Array.isArray(page) && page.length <= 100);
    access.requireRead();
    // Receipts from uploads may skip positions. The per-space feed cannot.
    return page.map(({digest,seq},i)=>{
      requireValid(valid(digest) && Number.isSafeInteger(seq) && seq===last+i+1);
      consistent(seq,digest);
      return {digest,seq};
    });
  }
  async function ingest(page,pin=null) {
    for (const {digest,seq} of page) {
      access.requireRead();
      const res = await request('object/'+digest);
      requireValid(res.status === 200);
      const envelope = await readBody(res,maxEnvelope);
      requireValid(hash(envelope) === digest);
      const header = decodeProtectedHeader(envelope);
      requireValid(header.space === space);
      access.require(header.kind,'read');
      const target=await inspect(header,envelope,'pull');
      access.require(header.kind,'read');
      commit(seq,digest,envelope,target,pin);
    }
    return page.length;
  }
  let checkedPrefix=false;
  async function pullPage() {
    access.requireRead();
    revision(db,space);
    if (!checkedPrefix) {
      localIndex();
      checkedPrefix=true;
    }
    const last=cursor();
    const page=await pageAfter(last);
    if (page.length===0) {
      requireValid(!db.prepare('SELECT 1 FROM vault_receipts WHERE space=? AND seq>?').get(space,last));
    }
    return ingest(page);
  }

  // A backup index must be stored independently of the relay. It covers
  // committed ciphertext in this space, including duplicate receipt positions.
  const positions=db.prepare(`SELECT seq,digest FROM vault_inbox WHERE space=?
    UNION ALL SELECT seq,digest FROM vault_duplicates WHERE space=? ORDER BY seq`);
  const stored=db.prepare('SELECT envelope FROM vault_inbox WHERE space=? AND digest=?');
  function localIndex() {
    const digests=[];
    for (const {seq,digest} of positions.iterate(space,space)) {
      requireValid(seq===digests.length+1 && valid(digest));
      digests.push(digest);
    }
    return digests;
  }
  async function verify(digests,purpose) {
    const counts={record:0,attachment:0};
    for (const digest of new Set(digests)) {
      access.requireRead();
      const envelope=stored.get(space,digest)?.envelope;
      requireValid(typeof envelope==='string' && hash(envelope)===digest);
      const header=decodeProtectedHeader(envelope);
      requireValid(header.space===space && (Object.hasOwn(counts,header.kind) || header.kind==='tombstone'));
      const permitted=()=>{
        access.require(header.kind,'read');
        if (purpose==='export') access.require(header.kind,'send');
      };
      permitted();
      const target=await inspect(header,envelope,purpose);
      if (target) requireValid(withdrawn(db,space,target));
      permitted();
      if (target) counts.tombstone=(counts.tombstone ?? 0)+1;
      else if (!withdrawn(db,space,digest)) counts[header.kind]++;
    }
    return counts;
  }
  async function recoveryIndex() {
    access.requireRead();
    const version=revision(db,space);
    const digests=localIndex();
    requireValid(digests.length>0);
    await verify(digests,'export');
    access.requireRead();
    for (const {seq,digest} of db.prepare('SELECT seq,digest FROM vault_receipts WHERE space=?').iterate(space)) {
      requireValid(digests[seq-1]===digest);
    }
    const included=new Set(digests);
    for (const {marker} of db.prepare('SELECT marker FROM vault_withdrawals WHERE space=?').iterate(space)) {
      requireValid(included.has(marker));
    }
    for (const {digest} of db.prepare('SELECT digest FROM vault_sent WHERE space=?').iterate(space)) {
      requireValid(included.has(digest));
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vault_events'").get()) {
      for (const {envelope} of db.prepare('SELECT envelope FROM vault_events WHERE envelope IS NOT NULL').iterate()) {
        const header=decodeProtectedHeader(envelope);
        if (header.space===space) requireValid(included.has(hash(envelope)));
      }
    }
    requireValid(revision(db,space)===version && cursor()===digests.length);
    return Object.freeze({version:1,space,digests:Object.freeze(digests)});
  }
  // Verify the relay prefix from zero even on a resumed restore. A short
  // page may be legitimate. An empty page before the pinned end is not.
  async function restore(index) {
    access.requireRead();
    requireValid(index?.version===1 && index.space===space && Array.isArray(index.digests));
    const digests=Array.from(index.digests);
    requireValid(digests.length>0 && digests.every(valid));
    const matches=()=>{
      const local=localIndex();
      requireValid(local.every((digest,i)=>digest===digests[i]));
      return local.length;
    };
    const pin=hash(JSON.stringify(digests));
    let existing;
    db.exec('BEGIN IMMEDIATE');
    try {
      existing=matches();
      requireValid(db.prepare(`INSERT INTO vault_visibility VALUES (?,1,?)
        ON CONFLICT(space) DO UPDATE SET version=version+1,restoring=excluded.restoring
        WHERE restoring IS NULL OR restoring=excluded.restoring`).run(space,pin).changes===1);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    refreshVisibility(db,space);
    let offset=0;
    while (offset<digests.length) {
      const page=(await pageAfter(offset)).slice(0,digests.length-offset);
      requireValid(page.length>0 && page.every(({digest,seq})=>digest===digests[seq-1]));
      await ingest(page.filter(({seq})=>seq>existing),pin);
      offset+=page.length;
    }
    const counts=await verify(digests,'pull');
    access.requireRead();
    db.exec('BEGIN IMMEDIATE');
    try {
      requireValid(matches()===digests.length);
      requireValid(db.prepare('UPDATE vault_visibility SET restoring=NULL,version=version+1 WHERE space=? AND restoring=?')
        .run(space,pin).changes===1);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    return Object.freeze({positions:digests.length,...counts});
  }
  return Object.freeze({flush,upload,pullPage,cursor,recoveryIndex,restore,withdraw});
}

// Read-only adapter for an independent backup. The caller authenticates the
// index separately and supplies a ciphertext-only object reader. No network,
// key resolution, filesystem paths or fallback to the original device here.
export function backupReader(index,readCiphertext) {
  requireValid(index?.version===1 && typeof index.space==='string' &&
    typeof readCiphertext==='function' && Array.isArray(index.digests));
  const digests=Array.from(index.digests);
  requireValid(digests.length>0 && digests.every(valid));
  const allowed=new Set(digests);
  return async function request(path,body) {
    requireValid(typeof path==='string' && body===undefined);
    if (/^after\/(0|[1-9][0-9]*)$/.test(path)) {
      const offset=Number(path.slice(6));
      requireValid(Number.isSafeInteger(offset) && offset<=digests.length);
      return Response.json(digests.slice(offset,offset+100).map((digest,i)=>({seq:offset+i+1,digest})));
    }
    const digest=path.slice(7);
    requireValid(path.startsWith('object/') && allowed.has(digest));
    const envelope=await readCiphertext(digest);
    requireValid(typeof envelope==='string' && envelope.length<=maxEnvelope && hash(envelope)===digest);
    return new Response(envelope);
  };
}
