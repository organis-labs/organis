import {createHash,randomUUID} from 'node:crypto';
import {planWork} from './work-plan.mjs';

const projected=key=>typeof key==='string' && /^gh-[a-f0-9]{64}$/.test(key);
const sources=new WeakMap();

// Only cache the worker projection. Local policy supplies instructions and tools.
const issueFields=new Set(['taskId','repository','number','state','stateReason',
  'blockedBy','hasExternalBlockers','parentTaskId','hasExternalParent']);
function plainList(value) {
  if (!Array.isArray(value)) return false;
  const keys=Object.keys(value);
  return keys.length===value.length && keys.every((key,index)=>key===String(index));
}

function validProjection(snapshot,projectId,allowed) {
  if (snapshot.projectId!==projectId || Object.keys(snapshot).length!==2 ||
      snapshot.tasks.length>100 || !plainList(snapshot.tasks)) return false;
  const locations=new Set();
  for (const row of snapshot.tasks) {
    if (!projected(row.taskId) || !Object.keys(row).every(key=>issueFields.has(key)) ||
        !plainList(row.blockedBy) || typeof row.repository!=='string' ||
        !Number.isSafeInteger(row.number) || row.number<1 ||
        !(row.stateReason===null || (typeof row.stateReason==='string' &&
          /^[A-Z][A-Z0-9_]{0,63}$/.test(row.stateReason)))) return false;
    const repository=row.repository.toLowerCase();
    const location=repository+'#'+row.number;
    if (!allowed.has(repository) || locations.has(location)) return false;
    locations.add(location);
  }
  return true;
}

// Bind the two upstream graphs independently. A parent may depend on
// its own child, so never traverse a combined dependency/hierarchy graph.
// Ignore issue text, provenance, duplicate edges and presentation order.
function planRelations(snapshot,issues) {
  const parents=new Map(),dependencies=new Map();
  function link(index,to,from) {
    if (!index.has(to)) index.set(to,new Set());
    index.get(to).add(from);
  }
  if (Object.hasOwn(snapshot,'projectId')) {
    for (const task of issues.values()) {
      if (task.parentTaskId!=null) link(parents,task.taskId,task.parentTaskId);
      for (const from of task.blockedBy) link(dependencies,task.taskId,from);
    }
  } else {
    for (const {kind,from,to} of snapshot.edges) {
      if (kind==='parent') link(parents,to,from);
      if (kind==='predecessor') link(dependencies,to,from);
    }
  }
  function upstream(index,key) {
    const seen=new Set([key]);
    for (const to of seen) for (const from of index.get(to) ?? []) seen.add(from);
    return [...seen].sort().map(to=>{
      const task=issues.get(to);
      const location=projected(to) ? [task?.repository?.toLowerCase(),task?.number] : null;
      return [to,[...(index.get(to) ?? [])].sort(),location,
        index===parents ? task?.hasExternalParent ?? null : task?.hasExternalBlockers ?? null];
    });
  }
  return key=>[upstream(parents,key),upstream(dependencies,key)];
}

function setupRefresh(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS worker_project_refresh(
    id INTEGER PRIMARY KEY CHECK(id=1), project TEXT NOT NULL, revision TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS worker_project_selection(
    id INTEGER PRIMARY KEY CHECK(id=1), digest TEXT NOT NULL
  ) STRICT;`);
}

// The database coordinates invalidation, not storage of issue data. Each
// process must complete its own explicit read before it may plan anything.
export function githubPlanSource(db,{projectId,repositories,readLocal,now=Date.now,
  elapsed=()=>performance.now(),maxAgeMs=30000}) {
  if (typeof projectId!=='string' || !projectId.trim() || typeof readLocal!=='function' ||
      !Number.isSafeInteger(maxAgeMs) || maxAgeMs<=0 || maxAgeMs>30000 || db.isTransaction)
    throw new Error('Invalid project refresh configuration.');
  if (!Array.isArray(repositories) || !repositories.length ||
      !Array.from(repositories).every(name=>typeof name==='string' &&
        /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(name)))
    throw new Error('Invalid project selection.');
  const allowed=new Set(repositories.map(name=>name.toLowerCase()));
  const digest=createHash('sha256').update(JSON.stringify([...allowed].sort())).digest('hex');
  setupRefresh(db);
  db.prepare("INSERT OR IGNORE INTO worker_project_refresh VALUES(1,?,?)").run(projectId,randomUUID());
  const read=db.prepare('SELECT project,revision FROM worker_project_refresh WHERE id=1');
  if (read.get()?.project!==projectId) throw new Error('Different project authority.');
  db.prepare('INSERT OR IGNORE INTO worker_project_selection VALUES(1,?)').run(digest);
  if (db.prepare('SELECT digest FROM worker_project_selection WHERE id=1').get()?.digest!==digest)
    throw new Error('Different repository selection.');
  const replace=db.prepare('UPDATE worker_project_refresh SET revision=? WHERE id=1 AND project=?');
  let cache;
  function invalidate() {
    cache=undefined;
    const revision=randomUUID();
    if (db.isTransaction || replace.run(revision,projectId).changes!==1)
      throw new Error('Project invalidation unavailable.');
    return revision;
  }
  function valid(entry) {
    if (!entry || read.get()?.revision!==entry.revision) return false;
    const wall=now(), tick=elapsed();
    if (!Number.isSafeInteger(wall) || !Number.isFinite(tick) ||
        wall<entry.wall || tick<entry.tick || wall>=entry.expires || tick>=entry.deadline) {
      if (cache===entry) cache=undefined;
      return false;
    }
    entry.wall=wall;
    entry.tick=tick;
    return true;
  }
  async function refresh(load) {
    const revision=invalidate();
    const wall=now(), tick=elapsed();
    const entry={revision,wall,tick,expires:wall+maxAgeMs,deadline:tick+maxAgeMs};
    if (!Number.isSafeInteger(wall) || wall<0 || !Number.isSafeInteger(entry.expires) ||
        !Number.isFinite(tick) || tick<0 || !Number.isFinite(entry.deadline)) return false;
    try {
      const snapshot=structuredClone(await load(()=>valid(entry)));
      if (!validProjection(snapshot,projectId,allowed)) return false;
      planWork(snapshot,new Map());
      if (!valid(entry)) return false;
      cache={...entry,snapshot};
      return true;
    } catch { return false; }
  }
  function readPlan() {
    const entry=cache;
    if (!valid(entry)) return {current:false};
    const {specs,options}=readLocal();
    if (!valid(entry)) return {current:false};
    return {current:true,snapshot:structuredClone(entry.snapshot),specs,options,
      revision:entry.revision,expires:entry.expires};
  }
  sources.set(readPlan,{db,valid:revision=>cache?.revision===revision && valid(cache)});
  return Object.freeze({refresh,readPlan,invalidate:()=>{invalidate();}});
}

// One complete, trusted plan per authority. Re-read it synchronously under
// the reservation lock. Issue text never supplies tool permissions or paths.
export function workerPlan(db,readPlan) {
  db.exec(`CREATE TABLE IF NOT EXISTS worker_plan_scope(
    lease TEXT PRIMARY KEY REFERENCES worker_assignment(lease), digest TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS worker_plan_attempt(
    lease TEXT PRIMARY KEY REFERENCES worker_plan_scope(lease), attempts INTEGER NOT NULL CHECK(attempts>=0)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS worker_plan_required(id INTEGER PRIMARY KEY CHECK(id=1)) STRICT;`);
  if (readPlan!==undefined) {
    if (typeof readPlan!=='function') throw new Error('Missing work plan reader');
    db.exec('INSERT OR IGNORE INTO worker_plan_required VALUES(1)');
  }
  setupRefresh(db);
  const refresh=db.prepare('SELECT revision FROM worker_project_refresh WHERE id=1');
  const required=()=>Boolean(refresh.get() || db.prepare('SELECT 1 FROM worker_plan_required').get());
  const scope=db.prepare('SELECT digest FROM worker_plan_scope WHERE lease=?');
  const active=db.prepare(`SELECT task,digest,attempts FROM worker_reservation
    LEFT JOIN worker_plan_scope USING(lease)
    LEFT JOIN worker_plan_attempt USING(lease)
    WHERE lease<>? AND state IN ('held','active','orphan')`);
  const pin=db.prepare('INSERT INTO worker_plan_scope VALUES(?,?)');
  const pinAttempt=db.prepare('INSERT INTO worker_plan_attempt VALUES(?,?)');
  const pinned=db.prepare('SELECT attempts FROM worker_plan_attempt WHERE lease=?');
  // Activation commits before the launch callback. Even a lost launch response
  // consumes the attempt once exit is confirmed and the lease settles.
  const settled=db.prepare(`SELECT task,max(attempts) AS last,count(*)-count(attempts) AS unknown
    FROM worker_reservation JOIN worker_plan_scope USING(lease)
    LEFT JOIN worker_plan_attempt USING(lease) WHERE state='settled' GROUP BY task`);
  function inspect(task,account,model,lease='') {
    if (!required()) return projected(task) ? {blocked:'plan-unavailable'} : {};
    if (!readPlan) return {blocked:'plan-unavailable'};
    const plan=structuredClone(readPlan());
    if (plan?.current!==true || !(plan.specs instanceof Map)) return {blocked:'plan-unavailable'};
    const {snapshot,specs,options}=plan;
    const source=sources.get(readPlan);
    const fence=refresh.get();
    if ((fence || projected(task)) && (!fence || source?.db!==db ||
        fence.revision!==plan.revision || !source.valid(plan.revision))) return {blocked:'plan-unavailable'};
    const issues=new Map(snapshot.tasks.map(row=>[row.taskId,row]));
    const relations=planRelations(snapshot,issues);
    const grantFor=(key,attempts=specs.get(key)?.attempts)=>{
      const spec=specs.get(key);
      if (!spec || !['codex','claude','local-ai'].includes(spec.tool) ||
          ![spec.account,spec.model,spec.artifact].every(s=>typeof s==='string' && /^[a-zA-Z0-9._-]{1,128}$/.test(s)) ||
          !Array.isArray(spec.reads) || !Array.isArray(spec.writes)) return null;
      const {stage,tool,artifact,account,model}=spec;
      const reads=Object.freeze([...spec.reads]),writes=Object.freeze([...spec.writes]);
      // A transfer can retain the GitHub issue node ID. The new repository
      // and number still require separate review before a worker can run.
      const location=[];
      if (snapshot.projectId && projected(key)) {
        const issue=issues.get(key);
        if (typeof issue?.repository!=='string' || !/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(issue.repository) ||
            !Number.isSafeInteger(issue.number) || issue.number<1) return null;
        location.push(issue.repository.toLowerCase(),issue.number);
      }
      const digest=createHash('sha256').update(JSON.stringify([
        snapshot.projectId ?? null,key,stage,tool,artifact,account,model,reads,writes,attempts,...location,relations(key)
      ])).digest('hex');
      return Object.freeze({stage,tool,artifact,reads,writes,digest,attempts,
        ...(fence ? {planExpires:plan.expires,planRevision:plan.revision} : {})});
    };
    // An old plan cannot erase a live writer or silently change its scope.
    for (const row of active.iterate(lease)) {
      if (row.task===task) return {blocked:'busy'};
      if (!row.digest || grantFor(row.task,row.attempts)?.digest!==row.digest) return {blocked:'plan-unreconciled'};
      specs.get(row.task).state='running';
    }
    const consumed=new Set();
    for (const row of settled.iterate()) {
      const spec=specs.get(row.task);
      if (spec && (row.unknown || spec.attempts<=row.last)) consumed.add(row.task);
    }
    const result=planWork(snapshot,specs,options,consumed);
    const item=result.tasks.find(row=>row.taskId===task);
    if (item?.state!=='ready') return {blocked:'plan-'+(item?.state ?? 'unknown')};
    const grant=grantFor(task);
    if (!grant || specs.get(task).account!==account || specs.get(task).model!==model ||
        (grant.tool==='local-ai' && (grant.writes.length || grant.stage==='execute')) ||
        (lease && (scope.get(lease)?.digest!==grant.digest || pinned.get(lease)?.attempts!==grant.attempts))) return {blocked:'plan-scope'};
    return {grant};
  }
  function valid(grant) {
    if (!grant?.planRevision) return !refresh.get();
    return sources.get(readPlan)?.valid(grant.planRevision)===true;
  }
  return {required,inspect,valid,bind(lease,grant) {
    pin.run(lease,grant.digest);
    pinAttempt.run(lease,grant.attempts);
  }};
}
