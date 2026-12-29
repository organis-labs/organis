import {createCipheriv,createDecipheriv,randomBytes,randomUUID} from 'node:crypto';

function check(ok) {
  if (!ok) throw new Error('Checkpoint unavailable');
}
const amount=n=>Number.isSafeInteger(n) && n>=0;
const id=s=>typeof s==='string' && /^[a-zA-Z0-9._-]{1,128}$/.test(s);

// Inputs come from the trusted observer. No OS settings or process signals.
export function pressureGate(sample,{now,maxAgeMs,minDiskMiB,maxSwapMiBPerMinute}) {
  check([now,maxAgeMs,minDiskMiB,maxSwapMiBPerMinute].every(amount));
  const fresh=sample && [sample.at,sample.freeDiskMiB,sample.swapMiBPerMinute,
    sample.treeMiB].every(amount) && sample.at<=now && now-sample.at<=maxAgeMs;
  const levels=['normal','warning','critical','emergency'];
  let level=fresh && levels.includes(sample.level) ? sample.level : 'unknown';
  if (level==='normal' && (sample.swapMiBPerMinute>=maxSwapMiBPerMinute ||
      sample.freeDiskMiB<minDiskMiB)) level='warning';
  return {level,paused:level!=='normal',checkpoint:level==='critical'||level==='emergency',
    localDisk:level!=='unknown' && sample.freeDiskMiB>=minDiskMiB};
}

const fields=['plan','conversation','gitPatch','completedTools'];
function encode(state) {
  check(state && Object.keys(state).length===fields.length);
  const values=fields.map(k=>state[k]);
  check(values.every(v=>typeof v==='string' && v.length<=262144 && v.isWellFormed()));
  const bytes=Buffer.from(JSON.stringify(values));
  check(bytes.length<=1048576);
  return bytes;
}

async function bounded(load,timeoutMs,signal) {
  check(Number.isInteger(timeoutMs) && timeoutMs>0 && timeoutMs<=30000);
  const deadline=performance.now()+timeoutMs;
  const controller=new AbortController();
  const stop=()=>controller.abort();
  const timer=setTimeout(stop,timeoutMs);
  signal?.addEventListener('abort',stop,{once:true});
  try {
    signal?.throwIfAborted();
    const cancelled=new Promise((_,reject)=>controller.signal.addEventListener('abort',
      ()=>reject(new Error('Checkpoint transfer cancelled')),{once:true}));
    const bytes=await Promise.race([cancelled,load(controller.signal)]);
    check(!controller.signal.aborted && performance.now()<deadline);
    return bytes;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort',stop);
  }
}

// One trusted SQLite authority. The host supplies the secret key, authorization
// and verified process-tree exit evidence. Claims remain external. Restored
// data is inert and never gives the consumer permission to run a command.
export function checkpointStore(db,{realm,project,key,authorize,stopped,now=Date.now}) {
  check(id(realm) && id(project) && key?.type==='secret' && key.symmetricKeySize===32);
  db.exec(`CREATE TABLE IF NOT EXISTS local_checkpoint(
    realm TEXT,project TEXT,task TEXT,attempt TEXT,source TEXT,target TEXT,
    ticket TEXT PRIMARY KEY,expires INTEGER NOT NULL,state TEXT NOT NULL,body BLOB NOT NULL,
    UNIQUE(realm,project,task,attempt)) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS local_checkpoint_pending
    ON local_checkpoint(realm,project,task) WHERE state='saved'`);
  const metadata=row=>Buffer.from(JSON.stringify(['checkpoint-v1',realm,project,
    row.task,row.attempt,row.source,row.target,row.ticket,row.expires]));
  function permitted(row,action) {
    const {task,attempt,source,target,ticket,expires}=row;
    check(authorize(Object.freeze({realm,project,task,attempt,source,target,ticket,expires,action}))===true);
    const time=now();
    check(amount(time) && time<expires);
    return time;
  }
  function save({task,attempt,source,target,expires},state) {
    check([task,attempt,source,target].every(id) && amount(expires));
    const ticket=randomUUID();
    const row={task,attempt,source,target,ticket,expires};
    permitted(row,'save');
    const iv=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',key,iv);
    cipher.setAAD(metadata(row));
    const plain=encode(state);
    try {
      const body=Buffer.concat([iv,cipher.update(plain),cipher.final(),cipher.getAuthTag()]);
      db.exec('BEGIN IMMEDIATE');
      try {
        const at=permitted(row,'save');
        // A replacement requires a new, authorized attempt. Keep all original
        // bytes and roll back the status change if the replacement fails.
        db.prepare(`UPDATE local_checkpoint SET state='expired'
          WHERE realm=? AND project=? AND task=? AND state='saved' AND expires<=?`)
          .run(realm,project,task,at);
        db.prepare("INSERT INTO local_checkpoint VALUES (?,?,?,?,?,?,?,?,'saved',?)")
          .run(realm,project,task,attempt,source,target,ticket,expires,body);
        db.exec('COMMIT');
        return ticket;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } finally {plain.fill(0);}
  }
  async function restore(ticket,target,{transfer=bytes=>bytes,timeoutMs=5000,signal}={}) {
    check(id(ticket) && id(target));
    const row=db.prepare("SELECT * FROM local_checkpoint WHERE realm=? AND project=? AND ticket=? AND target=? AND state='saved'")
      .get(realm,project,ticket,target);
    check(row);
    permitted(row,row.source===target?'read':'transfer');
    const bytes=await bounded(abort=>transfer(row.body,abort),timeoutMs,signal);
    check(bytes instanceof Uint8Array && bytes.length>=28 && bytes.length<=1048604);
    const sealed=Buffer.from(bytes);
    const decipher=createDecipheriv('aes-256-gcm',key,sealed.subarray(0,12));
    decipher.setAAD(metadata(row));
    decipher.setAuthTag(sealed.subarray(-16));
    const plain=decipher.update(sealed.subarray(12,-16));
    try {
      decipher.final();
      const values=JSON.parse(plain.toString('utf8'));
      const state=Object.fromEntries(fields.map((k,i)=>[k,values[i]]));
      check(stopped({realm,project,task:row.task,attempt:row.attempt,source:row.source})===true);
      db.exec('BEGIN IMMEDIATE');
      try {
        permitted(row,'restore');
        signal?.throwIfAborted();
        // A delayed reply or a second controller cannot consume the same ticket.
        check(db.prepare("UPDATE local_checkpoint SET state='restored' WHERE ticket=? AND state='saved'")
          .run(ticket).changes===1);
        db.exec('COMMIT');
        return state;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } finally {plain.fill(0);}
  }
  return Object.freeze({save,restore});
}

// The controller owns both destinations. Never wait for a cache transfer
// before making a critical checkpoint durable. No process control here.
export function handlePressure(sample,limits,{cache,spill,store,task,capture,signal}) {
  const gate=pressureGate(sample,limits);
  signal?.throwIfAborted();
  if (!gate.paused || gate.level==='unknown') return {gate};
  if (gate.checkpoint) {
    if (!gate.localDisk) return {gate,blocked:'insufficient-disk'};
    const state=capture();
    signal?.throwIfAborted();
    return {gate,ticket:store.save(task,state)};
  }
  // Only attempt eviction when the controller has supplied a placement policy.
  if (!spill) return {gate};
  return {gate,transfer:cache.spill({...spill,signal})};
}
