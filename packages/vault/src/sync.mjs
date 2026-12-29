import {createHash} from 'node:crypto';
import {decodeProtectedHeader} from 'jose';

const hash = value => createHash('sha256').update(value).digest('hex');
const valid = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const requireValid = ok => { if (!ok) throw new Error('Vault sync rejected'); };

// Transport is injected, never auto-configured. A committed cursor means all
// preceding ciphertext was authenticated, opened and durably inserted.
export function syncStore({db, vault, privateKey, request}) {
  const space = vault.syncSpace;
  requireValid(typeof space === 'string');
  db.exec(`CREATE TABLE IF NOT EXISTS vault_inbox (
     space TEXT NOT NULL, seq INTEGER NOT NULL, digest TEXT NOT NULL,
     envelope TEXT NOT NULL, PRIMARY KEY(space,seq), UNIQUE(space,digest)) STRICT;
     CREATE TABLE IF NOT EXISTS vault_sent (
     space TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(space,digest)) STRICT`);
  const cursor = () => db.prepare('SELECT coalesce(max(seq),0) AS n FROM vault_inbox WHERE space=?').get(space).n;
  async function upload(envelope) {
    const header = decodeProtectedHeader(envelope);
    requireValid(header.space === space);
    await vault.open(header,envelope,privateKey);
    const digest = hash(envelope);
    const res = await request('append',envelope);
    requireValid([200,201].includes(res.status));
    const receipt = await res.json();
    requireValid(receipt.digest === digest && Number.isSafeInteger(receipt.seq) && receipt.seq > 0);
    db.prepare('INSERT OR IGNORE INTO vault_sent VALUES (?,?)').run(space,digest);
    return receipt;
  }
  async function flush() {
    // Never send a legacy envelope or an envelope intended for a different project.
    let count = 0;
    const seen = db.prepare('SELECT 1 FROM vault_sent WHERE space=? AND digest=?');
    for (const {envelope} of db.prepare('SELECT envelope FROM vault_events WHERE envelope IS NOT NULL').iterate()) {
      if (decodeProtectedHeader(envelope).space !== space || seen.get(space,hash(envelope))) continue;
      await upload(envelope);
      count++;
    }
    return count;
  }
  async function pullPage() {
    let last = cursor();
    const response = await request('after/'+last);
    requireValid(response.status === 200);
    const page = await response.json();
    requireValid(Array.isArray(page) && page.length <= 100);
    for (const {digest,seq} of page) {
      requireValid(valid(digest) && Number.isSafeInteger(seq) && seq > last);
      const res = await request('object/'+digest);
      requireValid(res.status === 200);
      const envelope = await res.text();
      requireValid(hash(envelope) === digest);
      const header = decodeProtectedHeader(envelope);
      requireValid(header.space === space);
      await vault.open(header,envelope,privateKey);
      db.prepare('INSERT INTO vault_inbox VALUES (?,?,?,?) ON CONFLICT(space,seq) DO NOTHING')
        .run(space,seq,digest,envelope);
      requireValid(db.prepare('SELECT digest FROM vault_inbox WHERE space=? AND seq=?').get(space,seq)?.digest === digest);
      last = seq;
    }
    return page.length;
  }
  return Object.freeze({flush,upload,pullPage,cursor});
}
