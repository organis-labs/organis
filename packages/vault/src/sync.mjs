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
export function syncStore({db, vault, privateKey, request, policy}) {
  const space = vault.syncSpace;
  requireValid(typeof space === 'string');
  const access = collectionAccess(db,vault,policy);
  db.exec(`CREATE TABLE IF NOT EXISTS vault_inbox (
     space TEXT NOT NULL, seq INTEGER NOT NULL, digest TEXT NOT NULL,
     envelope TEXT NOT NULL, PRIMARY KEY(space,seq), UNIQUE(space,digest)) STRICT;
     CREATE TABLE IF NOT EXISTS vault_duplicates (
     space TEXT NOT NULL, seq INTEGER NOT NULL, digest TEXT NOT NULL,
     PRIMARY KEY(space,seq), FOREIGN KEY(space,digest) REFERENCES vault_inbox(space,digest)) STRICT;
     CREATE TABLE IF NOT EXISTS vault_sent (
     space TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(space,digest)) STRICT`);
  const position = db.prepare(`SELECT max(
    coalesce((SELECT max(seq) FROM vault_inbox WHERE space=?),0),
    coalesce((SELECT max(seq) FROM vault_duplicates WHERE space=?),0)) AS n`);
  const cursor = () => {
    access.requireBound();
    return position.get(space,space).n;
  };
  function commit(seq,digest,envelope) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const prior = db.prepare(`SELECT digest FROM vault_inbox WHERE space=? AND seq=?
        UNION ALL SELECT digest FROM vault_duplicates WHERE space=? AND seq=?`).get(space,seq,space,seq);
      if (prior) requireValid(prior.digest === digest);
      else {
        requireValid(seq > cursor());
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
  }
  async function upload(envelope) {
    requireValid(typeof envelope === 'string' && envelope.length <= maxEnvelope);
    const header = decodeProtectedHeader(envelope);
    requireValid(header.space === space);
    access.require(header.kind,'read');
    access.require(header.kind,'send');
    (await vault.readRecord(header,envelope,privateKey,'upload')).fill(0);
    access.require(header.kind,'send');
    const digest = hash(envelope);
    const res = await request('append',envelope);
    requireValid([200,201].includes(res.status));
    const receipt = await readBody(res,4096,true);
    requireValid(receipt.digest === digest && Number.isSafeInteger(receipt.seq) && receipt.seq > 0);
    db.prepare('INSERT OR IGNORE INTO vault_sent VALUES (?,?)').run(space,digest);
    return receipt;
  }
  async function flush() {
    access.requireRead();
    // Never send a legacy envelope or an envelope intended for a different project.
    let count = 0;
    const seen = db.prepare('SELECT 1 FROM vault_sent WHERE space=? AND digest=?');
    for (const {envelope} of db.prepare('SELECT envelope FROM vault_events WHERE envelope IS NOT NULL').iterate()) {
      requireValid(envelope.length <= maxEnvelope);
      const header = decodeProtectedHeader(envelope);
      if (header.space === undefined) throw new Error('Legacy record has no space; migrate separately before sync');
      if (header.space !== space || seen.get(space,hash(envelope))) continue;
      await upload(envelope);
      count++;
    }
    return count;
  }
  async function pullPage() {
    access.requireRead();
    let last = cursor();
    const response = await request('after/'+last);
    requireValid(response.status === 200);
    const page = await readBody(response,32768,true);
    requireValid(Array.isArray(page) && page.length <= 100);
    for (const {digest,seq} of page) {
      requireValid(valid(digest) && Number.isSafeInteger(seq) && seq > last);
      access.requireRead();
      const res = await request('object/'+digest);
      requireValid(res.status === 200);
      const envelope = await readBody(res,maxEnvelope);
      requireValid(hash(envelope) === digest);
      const header = decodeProtectedHeader(envelope);
      requireValid(header.space === space);
      access.require(header.kind,'read');
      (await vault.readRecord(header,envelope,privateKey,'pull')).fill(0);
      access.require(header.kind,'read');
      commit(seq,digest,envelope);
      last = seq;
    }
    return page.length;
  }
  return Object.freeze({flush,upload,pullPage,cursor});
}
