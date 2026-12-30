import {createHash} from 'node:crypto';

const digest=body=>createHash('sha256').update(body).digest('hex');
const hex=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
function check(ok) {
  if (!ok) throw new Error('Checkpoint replica unavailable');
}

// One dedicated file per receiving authority. The grant comes from an
// independent live policy, never from the sender's data connection.
const hostTick=()=>Number(process.hrtime.bigint()/1000000n);
export function checkpointReplica(db,{target,maxBytes,grant,now=Date.now,elapsed=hostTick}) {
  check(typeof target==='string' && /^[a-zA-Z0-9._-]{1,128}$/.test(target) &&
    Number.isSafeInteger(maxBytes) && maxBytes>0 && typeof grant==='function');
  function durable() {
    check(db.location() && !db.isTransaction && db.prepare('PRAGMA main.synchronous').get().synchronous>=2 &&
      !['off','memory'].includes(db.prepare('PRAGMA main.journal_mode').get().journal_mode));
  }
  durable();
  db.exec(`CREATE TABLE IF NOT EXISTS main.replica_host(
      id INTEGER PRIMARY KEY CHECK(id=1), target TEXT NOT NULL, observed INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS main.replica_clock(
      id INTEGER PRIMARY KEY CHECK(id=1), tick INTEGER NOT NULL, effective INTEGER NOT NULL, hold_until INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS main.replica_body(
      ticket TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, expires INTEGER NOT NULL,
      digest TEXT NOT NULL, body BLOB NOT NULL CHECK(length(body) BETWEEN 28 AND 1048604)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS main.replica_expiry ON replica_body(expires);`);
  db.prepare('INSERT OR IGNORE INTO main.replica_host VALUES (1,?,0)').run(target);
  const host=db.prepare('SELECT target,observed FROM main.replica_host WHERE id=1');
  check(host.get().target===target);
  const lookup=db.prepare('SELECT * FROM main.replica_body WHERE ticket=?');
  function transaction(fn) {
    durable();
    db.exec('BEGIN IMMEDIATE');
    let latest,tick,effective,hold;
    function sample() {
      const at=now();
      check(Number.isSafeInteger(at) && at>=latest);
      const next=elapsed();
      check(Number.isSafeInteger(next) && next>=0);
      // A host restart may reset the monotonic clock. Do not rebase live
      // replicas on an unrelated tick until all old deadlines have passed.
      if (next<tick) {
        const last=db.prepare('SELECT max(expires) AS deadline FROM main.replica_body').get().deadline;
        hold=Math.max(hold,effective,last ?? 0);
      }
      check(at>=hold);
      const floor=tick===undefined || hold ? at : Math.max(at,effective+(next-tick));
      hold=0;
      check(Number.isSafeInteger(floor));
      latest=at;
      tick=next;
      effective=floor;
      return effective;
    }
    try {
      const prior=host.get();
      check(prior.target===target);
      latest=prior.observed;
      const clock=db.prepare('SELECT tick,effective,hold_until FROM main.replica_clock WHERE id=1').get();
      hold=clock?.hold_until ?? 0;
      tick=clock?.tick;
      effective=clock?.effective ?? latest;
      check(hold>=0 && effective>=latest && (!clock || tick>=0));
      db.exec('SAVEPOINT replica_change');
      let result,error;
      try {
        sample();
        db.prepare('DELETE FROM main.replica_body WHERE expires<=?').run(effective);
        result=fn(sample);
      } catch (cause) {
        db.exec('ROLLBACK TO replica_change');
        error=cause || new Error('Checkpoint replica unavailable');
      }
      // Persist witnessed expiration even when an operation was rejected.
      if (tick!==undefined) {
        db.prepare('INSERT OR REPLACE INTO main.replica_clock VALUES (1,?,?,?)').run(tick,effective,hold);
      }
      db.prepare('UPDATE main.replica_host SET observed=? WHERE id=1').run(latest);
      db.prepare('DELETE FROM main.replica_body WHERE expires<=?').run(effective);
      db.exec('COMMIT');
      if (error) throw error;
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  function access({ticket,fingerprint,action},body,signal) {
    check(signal instanceof AbortSignal && !signal.aborted && hex(fingerprint) &&
      typeof ticket==='string' && /^[a-f0-9-]{36}$/.test(ticket));
    const scope=Object.freeze({ticket,fingerprint,action,target});
    return transaction(sample=>{
      function policy() {
        const pin=grant(scope);
        check(pin?.ticket===ticket && pin.target===target && pin.fingerprint===fingerprint &&
          hex(pin.digest) && Number.isSafeInteger(pin.expires) && sample()<pin.expires && !signal.aborted);
        return {expires:pin.expires,hash:pin.digest};
      }
      const {expires,hash}=policy();
      if (action==='stage') {
        check(body instanceof Uint8Array && body.length>=28 && body.length<=1048604 && digest(body)===hash);
        if (!lookup.get(ticket)) {
          const {used}=db.prepare('SELECT coalesce(sum(length(body)),0) used FROM main.replica_body').get();
          check(body.length<=maxBytes-used);
          db.prepare('INSERT INTO main.replica_body VALUES (?,?,?,?,?)').run(ticket,fingerprint,expires,hash,body);
        }
      }
      const row=lookup.get(ticket);
      check(row && row.fingerprint===fingerprint && row.expires===expires &&
        row.digest===hash && digest(row.body)===hash);
      const final=policy();
      check(final.expires===expires && final.hash===hash);
      return row.body;
    });
  }
  return Object.freeze({
    stage(scope,body,signal) {
      check(scope.action==='stage');
      return access(scope,body,signal);
    },
    read(scope,signal) {
      check(scope.action==='read');
      return access(scope,null,signal);
    },
    sweep() {
      // Idle receivers with no replicas need no journal writes.
      if (db.prepare('SELECT 1 FROM main.replica_body LIMIT 1').get()) {
        transaction(()=>undefined);
      }
    }
  });
}
