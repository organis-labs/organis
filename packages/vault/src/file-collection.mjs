import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const windowSize = 4096;
const batchSize = 16 * 1024 * 1024 + 1;

function unchanged(ok) {
  if (!ok) throw new Error('Source changed or unavailable. Check the stream before retrying');
}

// The trusted caller supplies a fresh read-only handle for the selected file.
// No provider-controlled path or file name ever reaches the collector.
export function fileCollection(db, source, access, ingest) {
  function check(signal) {
    signal?.throwIfAborted();
    access.require('record','read');
    if (!access.deviceId) throw new Error('Scoped collection policy required');
  }

  async function pollFile(openSelected, {signal} = {}) {
    check(signal);
    let handle;
    try { handle = await openSelected(); } catch { unchanged(false); }
    unchanged(handle);
    let bytes;
    try {
      check(signal);
      const stat = await handle.stat({bigint:true});
      check(signal);
      unchanged(stat.isFile() && stat.ino > 0n && stat.size <= BigInt(Number.MAX_SAFE_INTEGER));
      const identity = hash([stat.dev,stat.ino,stat.birthtimeNs].join('/'));
      db.exec(`CREATE TABLE IF NOT EXISTS vault_file_positions (
        source TEXT PRIMARY KEY, identity TEXT NOT NULL, consumed INTEGER NOT NULL,
        next INTEGER NOT NULL, anchor TEXT NOT NULL) STRICT`);
      db.prepare('INSERT OR IGNORE INTO vault_file_positions VALUES (?,?,0,1,?)')
        .run(source,identity,hash(''));
      const prior = db.prepare('SELECT * FROM vault_file_positions WHERE source=?').get(source);
      const start = prior.consumed;
      const end = Math.min(Number(stat.size),start + batchSize);
      unchanged(prior.identity === identity && start <= end);
      const base = Math.max(0,start-windowSize);
      bytes = Buffer.alloc(end-base);
      for (let offset=0; offset<bytes.length;) {
        check(signal);
        const {bytesRead} = await handle.read(bytes,offset,bytes.length-offset,base+offset);
        unchanged(bytesRead > 0);
        offset += bytesRead;
      }
      check(signal);
      unchanged(hash(bytes.subarray(0,start-base)) === prior.anchor);
      const result = await ingest([bytes.subarray(start-base)],prior.next,signal);
      check(signal);
      const consumed = start + result.consumedBytes;
      const anchor = hash(bytes.subarray(Math.max(0,consumed-base-windowSize),consumed-base));
      // A crash before this compare-and-swap replays immutable positions.
      // A slower concurrent poll must never move the cursor backwards.
      const saved = db.prepare(`UPDATE vault_file_positions SET consumed=?, next=?, anchor=?
        WHERE source=? AND identity=? AND consumed=? AND next=? AND anchor=?`)
        .run(consumed,result.resumeAt,anchor,source,identity,start,prior.next,prior.anchor);
      if (!saved.changes) throw new Error('Concurrent file collection. Retry from saved position');
      return {...result,offset:consumed,more:end < Number(stat.size)};
    } finally {
      bytes?.fill(0);
      await handle.close();
    }
  }

  async function* watchFile(openSelected,{signal,intervalMs=1000}={}) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 100 || intervalMs > 2147483647)
      throw new Error('Invalid collection interval');
    while (!signal?.aborted) {
      const result = await pollFile(openSelected,{signal});
      yield result;
      if (result.malformed || signal?.aborted) return;
      check(signal);
      if (!result.more) {
        const revoked = new AbortController();
        const unsubscribe = access.subscribe(()=>revoked.abort());
        try {
          const wake = signal ? AbortSignal.any([signal,revoked.signal]) : revoked.signal;
          await delay(intervalMs,undefined,{signal:wake});
        } catch (error) {
          if (signal?.aborted) return;
          check(signal);
          throw error;
        } finally { unsubscribe(); }
      }
    }
  }
  function onFileAccessRevoked(listener) {
    check();
    return access.subscribe(listener);
  }
  return {pollFile,watchFile,requireFileAccess:check,onFileAccessRevoked};
}
