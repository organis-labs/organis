import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {existsSync} from 'node:fs';
import {RuntimeError,SCHEMA_VERSION} from './contracts.mjs';

const check=ok=>{if(!ok) throw new RuntimeError('INVALID_ARGUMENT','Invalid session directory or search request.');};
const field=value=>typeof value==='string' && value.trim() && value.isWellFormed() &&
  value.length<=256 && !/[\x00-\x1f\x7f]/.test(value);
const fold=value=>value.normalize('NFC').toLowerCase();
const scope=['realmId','logicalProjectId','hostId','checkoutId','registrationId'];

// The registry is private. A digest avoids copying the raw ID into this
// table but is not an anonymization or authentication mechanism.
function identityKey({realmId,logicalProjectId},provider,sessionId) {
  check([realmId,logicalProjectId,provider,sessionId].every(field));
  return createHash('sha256').update(JSON.stringify(
    ['session-withdrawal-v1',realmId,logicalProjectId,provider,sessionId])).digest('hex');
}

export function withdrawalFilter(registry,binding) {
  const lookup=registry.prepare('SELECT 1 FROM session_withdrawals WHERE digest=?');
  return (provider,sessionId)=>!!lookup.get(identityKey(binding,provider,sessionId));
}

// Caller authenticates the deletion source and holds the registry write lock.
// Never treat a missing search result or a disconnect as proof of deletion.
export function recordWithdrawals(registry,binding,rows) {
  check(registry.isTransaction && Array.isArray(rows) && rows.length>0 && rows.length<=1000);
  const keys=new Set();
  for (const row of rows) {
    check(row && row.deleted===true && scope.every(k=>field(binding[k]) && row[k]===binding[k]) &&
      Object.keys(row).length===scope.length+3);
    keys.add(identityKey(binding,row.provider,row.sessionId));
  }
  const insert=registry.prepare('INSERT INTO session_withdrawals(digest) VALUES(?) ON CONFLICT(digest) DO NOTHING');
  let applied=0;
  for(const key of keys) applied+=insert.run(key).changes;
  return {applied};
}

// One current record per session from a trusted, already authorized provider.
// Imported summaries may match, but never include them in the result.
export function searchSessions(binding,records,input) {
  check(scope.every(key=>field(binding?.[key])) && input && typeof input==='object' &&
    !Array.isArray(input) && Object.keys(input).every(k=>['query','limit','provider'].includes(k)));
  const {query,limit=100,provider}=input;
  check(typeof query==='string' && query.isWellFormed() && query.length<=256 &&
    Number.isSafeInteger(limit) && limit>=1 && limit<=200 &&
    (provider===undefined || field(provider)));
  const needle=fold(query.trim()), hits=[], seen=new Set();
  for (const record of records) {
    if (!scope.every(key=>binding[key]===record[key])) continue;
    const {provider:agent,sessionId,title,summary='',updatedAt,deleted}=record;
    check(field(agent) && field(sessionId) && typeof deleted==='boolean');
    const identity=JSON.stringify([agent,sessionId]);
    check(!seen.has(identity) && seen.size<10000);
    seen.add(identity);
    if (deleted || (provider!==undefined && provider!==agent)) continue;
    check(typeof title==='string' && title.isWellFormed() && title.length<=4096 &&
      typeof summary==='string' && summary.isWellFormed() && summary.length<=16384 &&
      Number.isSafeInteger(updatedAt) && updatedAt>=0);
    const id=fold(sessionId);
    const priority=id===needle?0:id.startsWith(needle)?1:2;
    if(priority===2 && ![id,fold(title),fold(summary)].some(x=>x.includes(needle))) continue;
    hits.push({priority,identity,result:{provider:agent,sessionId,title,updatedAt,resumable:false}});
  }
  hits.sort((a,b)=>a.priority-b.priority || b.result.updatedAt-a.result.updatedAt ||
    (a.identity<b.identity?-1:1));
  return hits.slice(0,limit).map(hit=>hit.result);
}

// Never infer a link from a path. No command, prompt or transcript payload
// is returned. Keep only the newest occurrence of a reused session ID.
export function localSessions(file,registry,binding,input) {
  if (!existsSync(file)) return searchSessions(binding,[],input);
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN');
    return sessionSnapshot(db,registry,binding,input);
  } finally {db.close();}
}

// Use ledger insertion order for both display and execution. Wall clocks
// can move backwards. An incomplete newer attempt still supersedes a saved run.
export function savedRunLookup(db, forExecution=false) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='codex_local_session'").get()) return null;
  const columns=forExecution ? `s.accountCheck, json_extract(e.data,'$.binding') AS binding,
      json_extract(t.data,'$.threadId') AS threadId,json_extract(t.data,'$.turnId') AS turnId` : '1 AS available';
  return db.prepare(`SELECT ${columns}
    FROM runs r JOIN codex_local_session s ON s.run=r.id
    JOIN events e ON e.run_id=r.id AND e.type='run_created'
    JOIN events t ON t.run_id=r.id AND t.type='codex_turn_started' AND t.sequence>e.sequence
    WHERE r.id=? AND r.task_id=? AND r.mode='codex-read-only'
      AND r.state='completed' AND r.ownership_retained=0 AND length(trim(s.accountCheck))>0
      AND json_type(t.data,'$.savedLocally')='true'
      AND json_type(t.data,'$.threadId')='text' AND length(trim(json_extract(t.data,'$.threadId')))>0
      AND json_type(t.data,'$.turnId')='text' AND length(trim(json_extract(t.data,'$.turnId')))>0
      AND (SELECT count(*) FROM events c WHERE c.run_id=r.id
           AND c.type IN ('run_created','codex_turn_started'))=2
      AND NOT EXISTS(SELECT 1 FROM runs later WHERE later.task_id=r.task_id AND later.rowid>r.rowid)`);
}

// Caller holds both snapshots through the entire lookup.
export function sessionSnapshot(db,registry,binding,input) {
  // Only attach run selectors from the local ledger. Imported search records
  // cannot assert that a thread is durable or belongs to this checkout.
  const selectors=new Map();
  const saved=savedRunLookup(db);
  function* current() {
    check(db.prepare('PRAGMA user_version').get().user_version===SCHEMA_VERSION);
    const withdrawn=withdrawalFilter(registry,binding);
    const title=registry.prepare('SELECT title FROM graph_tasks WHERE realm=? AND project=? AND id=?');
    const runs=db.prepare(`SELECT r.id AS run,r.task_id AS task,r.updated_at AS stamp,
      json_extract(t.data,'$.threadId') AS sessionId
      FROM runs r JOIN events e ON e.run_id=r.id AND e.type='run_created'
      JOIN events t ON t.run_id=r.id AND t.type='codex_turn_started' AND t.sequence>e.sequence
      WHERE r.mode='codex-read-only' AND json_extract(e.data,'$.binding.taskId')=r.task_id
      AND json_extract(e.data,'$.binding.realmId')=? AND json_extract(e.data,'$.binding.logicalProjectId')=?
      AND json_extract(e.data,'$.binding.hostId')=? AND json_extract(e.data,'$.binding.checkoutId')=?
      AND json_extract(e.data,'$.binding.registrationId')=?
      AND (SELECT count(*) FROM events c WHERE c.run_id=r.id AND c.type='run_created')=1
      ORDER BY r.rowid DESC,t.sequence DESC`);
    const seen=new Set();
    for(const row of runs.iterate(...scope.map(key=>binding[key]))) {
      if (seen.has(row.sessionId)) continue;
      seen.add(row.sessionId);
      check(seen.size<=10000);
      if (withdrawn('codex',row.sessionId)) continue;
      const task=title.get(binding.realmId,binding.logicalProjectId,row.task);
      if (task && saved?.get(row.run,row.task)) selectors.set(row.sessionId,{runId:row.run,taskId:row.task,resumable:true});
      if (task) yield {...binding,provider:'codex',sessionId:row.sessionId,
        title:task.title,updatedAt:Date.parse(row.stamp),deleted:false};
    }
  }
  return searchSessions(binding,current(),input).map(row=>({...row,...selectors.get(row.sessionId)}));
}
