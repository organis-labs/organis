import {withdrawn} from './visibility.mjs';
import {collectionAccess} from './collection-policy.mjs';
import {decodeProtectedHeader} from 'jose';
import {createHash, randomUUID} from 'node:crypto';

const sensitive = /(?:password|passphrase|secret|credential|authorization|api[-_ ]?key|token|bearer|private key|cookie|sk-|gh[pousr]_|github_pat_|AKIA|https?:\/\/[^/\s]+@|[a-z0-9+/_-]{32,})/i;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const limit = 8 * 1024 * 1024;
function extract(provider, event) {
  if (event?.type === 'attachment') {
    if (event.mime !== 'text/plain' || !(event.bytes instanceof Uint8Array)
        || event.bytes.length > limit) return;
    try {
      const text = new TextDecoder('utf-8', {fatal:true}).decode(event.bytes);
      if (!text || text.includes('\0') || sensitive.test(text)) return;
      return {kind:'attachment', bytes:Uint8Array.from(event.bytes)};
    } catch { return; }
  }
  let role, text;
  if (provider === 'codex' && event?.type === 'event_msg') {
    role = event.payload?.type === 'agent_message' ? 'assistant'
      : event.payload?.type === 'user_message' ? 'user' : null;
    text = event.payload?.message;
  } else if (provider === 'claude' && ['user','assistant'].includes(event?.type)) {
    role = event.type;
    const value = event.message?.content;
    if (typeof value === 'string') text = value;
    else if (Array.isArray(value) && value.length && value.every(x =>
      x?.type === 'text' && typeof x.text === 'string')) text = value.map(x => x.text).join('');
  }
  if (!role || typeof text !== 'string' || !text.trim() || text.length > limit || sensitive.test(text)) return;
  const bytes = new TextEncoder().encode(JSON.stringify({role,text}));
  if (bytes.length <= limit) return {kind:'record',bytes};
}

// Old queues used a stream digest without syncSpace. Retain their position only
// for a matching space. Header metadata selects a cursor, never authorizes data.
// Do not guess ownership of mixed queues or reassign their excluded positions.
function streamSource(db,parts,space) {
  const scoped = digest(JSON.stringify([...parts,space ?? null]));
  const legacy = digest(JSON.stringify(parts));
  const rows = db.prepare('SELECT envelope FROM vault_events WHERE source=? AND envelope IS NOT NULL');
  let found = false, prior;
  for (const {envelope} of rows.iterate(legacy)) {
    const header = decodeProtectedHeader(envelope);
    if (found && prior !== header.space) throw new Error('Mixed legacy stream requires migration');
    found = true;
    prior = header.space;
  }
  if (found) return prior === space ? legacy : scoped;
  // No recorded space exists for an exclusions-only legacy queue. Preserve
  // its original local cursor, never expose it through a synced handle.
  if (space === undefined && db.prepare('SELECT 1 FROM vault_events WHERE source=?').get(legacy)) return legacy;
  return scoped;
}

// One trusted, externally allocated stream UUID per project/provider/session.
// Caller supplies a local SQLite database and the expected contiguous line numbers.
// Neither the event nor a remote response can approve its own content.
export function collector({db, vault, signingKey, epoch, provider, stream, approve, policy}) {
  if (!['claude','codex'].includes(provider) || typeof stream !== 'string'
    || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(stream)
    || !Number.isSafeInteger(epoch) || epoch < 1) throw new Error('Invalid stream');
  const {realmId, logicalProjectId} = vault;
  const access = collectionAccess(db,vault,policy);
  db.exec(`CREATE TABLE IF NOT EXISTS vault_events (
    source TEXT NOT NULL, seq INTEGER NOT NULL, recordId TEXT UNIQUE,
    kind TEXT, epoch INTEGER, envelope TEXT, PRIMARY KEY(source,seq)) STRICT`);
  const source = streamSource(db,[realmId,logicalProjectId,stream,provider],vault.syncSpace);
  const seen = db.prepare('SELECT 1 FROM vault_events WHERE source=? AND seq=?');
  const insert = db.prepare(`INSERT INTO vault_events VALUES (?,?,?,?,?,?)
    ON CONFLICT(source,seq) DO NOTHING`);
  const reader = {
    async ingest(seq, event) {
      if (!Number.isSafeInteger(seq) || seq < 1) throw new Error('Invalid position');
      access.requireCurrent();
      if (seen.get(source, seq)) return 'duplicate';
      const kind = event?.type === 'attachment' ? 'attachment' : 'record';
      const item = access.allows(kind,'read') ? extract(provider, event) : undefined;
      let row = [null,null,null,null];
      if (item) {
        try {
          if (access.allows(item.kind,'read') && typeof approve === 'function' &&
              await approve(Object.freeze({realmId,logicalProjectId,epoch,stream,provider,seq,kind:item.kind,sha256:digest(item.bytes)})) === true) {
            access.require(item.kind,'read');
            const ref = {recordId:randomUUID(), kind:item.kind, epoch};
            const envelope = await vault.seal(ref, item.bytes, signingKey);
            access.require(item.kind,'read');
            row = [ref.recordId,ref.kind,epoch,envelope];
          }
        } finally { item.bytes.fill(0); }
      }
      // A denial or exclusion after revocation must leave the position retryable.
      access.requireCurrent();
      if (!insert.run(source,seq,...row).changes) return 'duplicate';
      return row[0] ? 'stored' : 'excluded';
    },
    async ingestLines(lines, first = 1) {
      access.requireCurrent();
      if (!Number.isSafeInteger(first) || first < 1 || typeof lines === 'string') throw new Error('Invalid source');
      const counts = {stored:0, excluded:0, duplicate:0, malformed:0};
      let seq = first;
      for await (const line of lines) {
        access.requireCurrent();
        if (typeof line !== 'string' || line.length > 2 * limit) throw new Error('Invalid line');
        let event;
        try { event = JSON.parse(line); }
        catch { counts.malformed++; break; }
        counts[await reader.ingest(seq++,event)]++;
      }
      return {...counts, resumeAt:seq};
    },
    pending() {
      access.requireBound();
      const sent = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vault_sent'").get() &&
        db.prepare('SELECT 1 FROM vault_sent WHERE space=? AND digest=?');
      let unsent = 0, blocked = 0;
      for (const {envelope,kind} of db.prepare('SELECT envelope,kind FROM vault_events WHERE source=? AND envelope IS NOT NULL').iterate(source)) {
        if (vault.syncSpace && withdrawn(db,vault.syncSpace,digest(envelope))) continue;
        if (vault.syncSpace && sent?.get(vault.syncSpace,digest(envelope))) continue;
        unsent++;
        if (!vault.syncSpace || !access.allows(kind,'read') || !access.allows(kind,'send')) blocked++;
      }
      return {unsent,blocked};
    },
    status() {
      access.requireCurrent();
      const gaps = [];
      let last = 0;
      for (const {seq} of db.prepare('SELECT seq FROM vault_events WHERE source=? ORDER BY seq').iterate(source)) {
        if (seq > last + 1) gaps.push([last + 1,seq - 1]);
        last = seq;
      }
      return {through:gaps.length ? gaps[0][0] - 1 : last, last, gaps};
    },
  };
  return Object.freeze(reader);
}
