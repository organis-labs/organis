import {recallTerms,validRecallPage} from './recall.mjs';
import {createHash} from 'node:crypto';
import { RuntimeError } from './contracts.mjs';
import { runMemory } from './run-memory.mjs';
import { taskGraph } from './task-graph.mjs';

const invalid = message => new RuntimeError('INVALID_ARGUMENT', message);
const uuid = value => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const commitId = value => typeof value === 'string' && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(value);
const changeId = value => typeof value === 'string' && /^(clean|sha256:[a-f0-9]{64})$/.test(value);
const text = value => typeof value === 'string' && value.length <= 4096 && value.trim() &&
  value.isWellFormed() && !/[\x00-\x08\x0b-\x1f\x7f]/.test(value);
const file = value => text(value) && !/[:\\\n]/.test(value) &&
  value.split('/').every(part => part && part !== '.' && part !== '..');
const list = (values, valid) => Array.isArray(values) && values.length <= 256 && Array.from(values).every(valid);
const fields = (obj, names) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.keys(obj).every(key => names.includes(key));

// Canonical field order makes retries insensitive to JSON property order.
// Accept explicit metadata only. No path, command or free text is acted upon.
function encode(event) {
  if (!fields(event, ['eventId', 'status', 'goal', 'decision', 'rationale', 'files', 'verification',
    'unresolved', 'next', 'commit', 'changes', 'assignee'])) throw invalid('Invalid handoff fields.');
  const { eventId, status, goal, decision, rationale, files, verification, unresolved, next,
    commit, changes, assignee } = event;
  if (!uuid(eventId) || !['completed', 'interrupted', 'reassigned'].includes(status) ||
      ![goal, decision, rationale].every(text) || !list(files, file) ||
      !fields(verification, ['command', 'result']) || !text(verification.command) ||
      !['pass', 'fail', 'not-run'].includes(verification.result) ||
      !list(unresolved, text) || !list(next, text) || !commitId(commit) || !changeId(changes) ||
      ((status === 'reassigned' || assignee !== undefined) && !text(assignee))) {
    throw invalid('Invalid handoff metadata.');
  }
  const body = JSON.stringify({ eventId, status, goal, decision, rationale, files: [...files],
    verification: { command: verification.command, result: verification.result },
    unresolved: [...unresolved], next: [...next], commit, changes, assignee });
  if (Buffer.byteLength(body) > 64 * 1024) throw invalid('Handoff metadata too large.');
  return body;
}

// The caller supplies an independently inspected checkout and optional change digest.
// Matching commits alone cannot establish equivalence of dirty worktrees.
export function compareMemory(event, checkout) {
  if (!commitId(event?.commit) || !changeId(event.changes) || !commitId(checkout?.commit) ||
      checkout.incompleteIndex || typeof checkout.dirty !== 'boolean') return 'unknown';
  if (event.commit !== checkout.commit) return 'different-commit';
  if (!checkout.dirty && event.changes === 'clean' &&
      (checkout.changes === undefined || checkout.changes === 'clean')) return 'same-commit';
  if (checkout.dirty && event.changes !== 'clean' && checkout.changes === event.changes) return 'same-changes';
  return 'transfer-required';
}

// A local, explicit handoff journal, separate from manually edited notes. Never
// infer ownership from a path or a commit. The caller validates checkout linkage.
export function taskMemory(db, { realmId, logicalProjectId, hostId } = {}, runtimeFile) {
  const binding = { realmId, logicalProjectId, hostId };
  taskGraph(db, { realmId, logicalProjectId });
  const scope = { realm: realmId, project: logicalProjectId };
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_memory (
      seq INTEGER PRIMARY KEY, realm TEXT NOT NULL, project TEXT NOT NULL,
      task TEXT NOT NULL, event TEXT NOT NULL, body TEXT NOT NULL,
      UNIQUE (realm, project, event),
      FOREIGN KEY (realm, project, task) REFERENCES graph_tasks(realm, project, id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS task_memory_history ON task_memory(realm, project, task, seq);
    CREATE TABLE IF NOT EXISTS task_origins (
      realm TEXT NOT NULL, project TEXT NOT NULL, task TEXT NOT NULL,
      event TEXT NOT NULL, parents TEXT NOT NULL,
      PRIMARY KEY (realm, project, task), UNIQUE (realm, project, event),
      FOREIGN KEY (realm, project, event) REFERENCES task_memory(realm, project, event),
      FOREIGN KEY (realm, project, task) REFERENCES graph_tasks(realm, project, id)
    ) STRICT;
    -- REPLACE can bypass DELETE triggers when recursive triggers are disabled.
    -- Suppress all replacements. The caller still checks exact replay equality.
    CREATE TRIGGER IF NOT EXISTS task_memory_no_replace BEFORE INSERT ON task_memory
      WHEN EXISTS (SELECT 1 FROM task_memory WHERE seq=NEW.seq
        OR (realm=NEW.realm AND project=NEW.project AND event=NEW.event))
      BEGIN SELECT RAISE(IGNORE); END;
    CREATE TRIGGER IF NOT EXISTS task_memory_no_update BEFORE UPDATE ON task_memory
      BEGIN SELECT RAISE(ABORT, 'Append-only task memory'); END;
    CREATE TRIGGER IF NOT EXISTS task_memory_no_delete BEFORE DELETE ON task_memory
      BEGIN SELECT RAISE(ABORT, 'Append-only task memory'); END;
  `);
  const add = db.prepare(`
    INSERT INTO task_memory (realm, project, task, event, body)
    SELECT realm, project, id, :event, :body FROM graph_tasks
    WHERE realm = :realm AND project = :project AND id = :task
    ON CONFLICT (realm, project, event) DO NOTHING
  `);
  const find = db.prepare(`
    SELECT m.body FROM task_memory m JOIN graph_tasks t
      ON t.realm=m.realm AND t.project=m.project AND t.id=m.task
    WHERE m.realm=:realm AND m.project=:project AND m.task=:task AND m.event=:event
  `);
  const history = db.prepare(`
    SELECT t.id, m.body FROM graph_tasks t LEFT JOIN task_memory m
      ON t.realm=m.realm AND t.project=m.project AND t.id=m.task
    WHERE t.realm=:realm AND t.project=:project AND (:task IS NULL OR t.id=:task)
    ORDER BY t.rowid, m.seq
  `);

  function append(taskId, event) {
    if (!uuid(taskId)) throw invalid('Invalid task ID.');
    const body = encode(event);
    const params = { ...scope, task: taskId, event: event.eventId };
    const duplicate = !add.run({ ...params, body }).changes;
    if (duplicate && find.get(params)?.body !== body) {
      throw invalid('Unknown task or conflicting handoff event.');
    }
    return { taskId, eventId: event.eventId, duplicate };
  }

  function get(taskId, eventId) {
    if (uuid(taskId) && typeof eventId === 'string' && eventId.startsWith('run:') && uuid(eventId.slice(4))) {
      const task = db.prepare('SELECT 1 FROM graph_tasks WHERE realm=? AND project=? AND id=?')
        .get(realmId,logicalProjectId,taskId);
      const evidence = task && runMemory(runtimeFile,binding,taskId,eventId.slice(4)).get(taskId);
      if (!evidence) throw invalid('Unknown run evidence.');
      return evidence.latest;
    }
    if (!uuid(taskId) || !uuid(eventId)) throw invalid('Invalid task or event ID.');
    const row = find.get({ ...scope, task: taskId, event: eventId });
    if (!row) throw invalid('Unknown handoff event.');
    return { taskId, ...JSON.parse(row.body) };
  }

  // Derive context only. No session, owner, verification result, code changes
  // or access rights are inherited. A merge needs an explicit reviewed decision.
  // Follow recorded event choices, never user-created graph links. A diamond
  // can select different revisions of one ancestor. Keep each choice on its
  // own edge, but expand the shared task just once in the registry snapshot.
  function lineage(taskId) {
    const fail = () => { throw invalid('Check the task and its recorded origins.'); };
    if (!uuid(taskId)) fail();
    const read = db.prepare(`
      SELECT m.event AS latest, o.event AS origin, o.parents,
        (SELECT first.event FROM task_memory first WHERE first.realm=m.realm
          AND first.project=m.project AND first.task=m.task ORDER BY first.seq LIMIT 1) AS initial
      FROM task_memory m JOIN graph_tasks t
        ON t.realm=m.realm AND t.project=m.project AND t.id=m.task
      LEFT JOIN task_origins o ON o.realm=m.realm AND o.project=m.project AND o.task=m.task
      WHERE m.realm=:realm AND m.project=:project AND m.task=:task
      ORDER BY m.seq DESC LIMIT 1`);
    const earlier = db.prepare(`
      SELECT 1 FROM task_memory p JOIN task_memory c
        ON c.realm=p.realm AND c.project=p.project AND p.seq<c.seq
      WHERE p.realm=:realm AND p.project=:project AND p.task=:task
        AND p.event=:event AND c.task=:child AND c.event=:origin`);
    const nodes = new Map();
    function load(task) {
      if (!nodes.has(task)) {
        if (nodes.size>=1024) throw invalid('Trace a smaller ancestry of at most 1024 tasks.');
        const row=read.get({...scope,task});
        if (!row || !uuid(row.latest)) fail();
        nodes.set(task,row);
      }
      return nodes.get(task);
    }
    load(taskId);
    const tasks=[];
    for (const [child,row] of nodes) {
      const parents=[];
      if (row.origin!==null) {
        if (!uuid(row.origin) || row.origin!==row.initial) fail();
        let refs;
        try { refs=JSON.parse(row.parents); } catch { fail(); }
        if (!Array.isArray(refs) || ![1,2].includes(refs.length)) fail();
        for (const ref of refs) {
          if (!fields(ref,['taskId','eventId']) || !uuid(ref.taskId) || !uuid(ref.eventId) ||
              parents.some(p=>p.taskId===ref.taskId) ||
              !earlier.get({...scope,task:ref.taskId,event:ref.eventId,child,origin:row.origin})) fail();
          parents.push({taskId:ref.taskId,eventId:ref.eventId,
            isLatest:load(ref.taskId).latest===ref.eventId});
        }
      }
      tasks.push({taskId:child,latestEventId:row.latest,originEventId:row.origin,parents});
    }
    return {taskId,tasks,writeAllowed:false};
  }

  function derive(input) {
    if (!fields(input,['title','eventId','parents','decision','rationale','next']) ||
        !uuid(input.eventId) || !text(input.title) || !Array.isArray(input.parents) ||
        ![1,2].includes(input.parents.length)) throw invalid('Select one or two reviewed events.');
    const {title,eventId}=input;
    const parents=Array.from(input.parents,ref=>{
      if (!fields(ref,['taskId','eventId']) || !uuid(ref.taskId) || !uuid(ref.eventId))
        throw invalid('Select a recorded handoff event.');
      return {taskId:ref.taskId,eventId:ref.eventId};
    });
    const merge=parents.length===2;
    if (merge && (parents[0].taskId===parents[1].taskId || !text(input.decision) ||
        !text(input.rationale) || !list(input.next,text))) throw invalid('Review both tasks and supply a merge decision.');
    db.exec('SAVEPOINT derive_task');
    try {
      const sources=parents.map(ref=>get(ref.taskId,ref.eventId));
      const first=sources[0];
      if (sources.some(row=>row.commit!==first.commit || row.changes!==first.changes))
        throw invalid('Reconcile both revisions and patches before merging context.');
      const union=field=>[...new Set(sources.flatMap(row=>row[field]))];
      const event={eventId,status:'interrupted',goal:merge?title:first.goal,
        decision:input.decision===undefined?first.decision:input.decision,
        rationale:input.rationale===undefined?first.rationale:input.rationale,
        next:input.next===undefined?first.next:input.next,files:union('files'),
        unresolved:union('unresolved'),commit:first.commit,changes:first.changes,
        verification:{command:'Review and verify the new task separately.',result:'not-run'}};
      const prior=db.prepare(`SELECT o.task,o.parents,t.title FROM task_origins o JOIN graph_tasks t
        ON t.realm=o.realm AND t.project=o.project AND t.id=o.task
        WHERE o.realm=:realm AND o.project=:project AND o.event=:event`).get({...scope,event:eventId});
      const refs=JSON.stringify(parents);
      if (prior && (prior.parents!==refs || prior.title!==title)) throw invalid('Conflicting task origin.');
      const graph=taskGraph(db,binding);
      const taskId=prior?.task ?? graph.createTask(title).taskId;
      const result=append(taskId,event);
      if (!prior) {
        for (const ref of parents) graph.link(ref.taskId,taskId,'derived');
        db.prepare('INSERT INTO task_origins VALUES (:realm,:project,:task,:event,:parents)')
          .run({...scope,task:taskId,event:eventId,parents:refs});
      }
      db.exec('RELEASE derive_task');
      return {...result,parents,writeAllowed:false};
    } catch (error) {
      db.exec('ROLLBACK TO derive_task; RELEASE derive_task');
      throw error;
    }
  }

  // Group only identical decisions AND reasons. Never overwrite a conflicting
  // decision. Every compressed entry references the original event(s) via get.
  function summaries(task) {
    const groups = new Map();
    for (const { id, body } of history.iterate({ ...scope, task })) {
      if (!groups.has(id)) groups.set(id, { taskId: id, count: 0, latest: null, decisions: new Map() });
      if (body === null) continue;
      const group = groups.get(id);
      group.latest = { taskId: id, ...JSON.parse(body) };
      group.count++;
      const { decision, rationale, eventId } = group.latest;
      const key = JSON.stringify([decision, rationale]);
      if (!group.decisions.has(key)) group.decisions.set(key, { decision, rationale, eventIds: [] });
      group.decisions.get(key).eventIds.push(eventId);
    }
    for (const row of db.prepare(`SELECT task,event,parents FROM task_origins
      WHERE realm=:realm AND project=:project AND (:task IS NULL OR task=:task)`).iterate({...scope,task})) {
      const group=groups.get(row.task);
      if (group) group.origin={eventId:row.event,parents:JSON.parse(row.parents)};
    }
    const runs = runMemory(runtimeFile,binding,task);
    return Array.from(groups.values(), group => {
      const summary = { ...group, decisions: [...group.decisions.values()] };
      const execution = runs.get(group.taskId);
      if (!execution) return summary;
      // Keep reviewed evidence primary. A successful exit alone says nothing
      // about the checkout, test results or the user's decisions.
      return { ...summary, latest:summary.latest ?? execution.latest,
        count:summary.count+execution.count, execution };
    });
  }

  // Pull only explicitly recorded decisions. Never include raw commands,
  // session handles or paths. Manual selections can target earlier evidence.
  function recallRows(taskId,selected,query,dismissed,latestFailure,candidatePage) {
    return readRecallRows(db,binding,taskId,selected,query,dismissed,latestFailure,candidatePage);
  }

  // Select the newest matching event per task, even when the latest
  // decision for that task is about another directory. Never read files
  // named in evidence or return a verification command in this overview.
  function folderHistory(folder) {
    const prefix=folder==='.'?'':folder+'/';
    const recent=db.prepare(`WITH matches AS (
        SELECT m.task,max(m.seq) AS seq FROM task_memory m
        WHERE m.realm=:realm AND m.project=:project AND (:prefix='' OR EXISTS (
          SELECT 1 FROM json_each(m.body,'$.files') f
          WHERE substr(f.value,1,length(:prefix))=:prefix))
        GROUP BY m.task ORDER BY seq DESC LIMIT 11)
      SELECT t.title,m.task,m.event,m.body,EXISTS(
        SELECT 1 FROM task_memory n WHERE n.realm=m.realm AND n.project=m.project
          AND n.task=m.task AND n.seq>m.seq) AS newer
      FROM matches JOIN task_memory m ON m.seq=matches.seq
      JOIN graph_tasks t ON t.realm=m.realm AND t.project=m.project AND t.id=m.task
      ORDER BY m.seq DESC`).all({...scope,prefix});
    const clip=text=>Array.from(text).slice(0,384).join('');
    return {more:recent.length>10,entries:recent.slice(0,10).map(row=>{
      const saved=JSON.parse(row.body);
      const decisionOmitted=clip(saved.decision)!==saved.decision;
      const unresolvedCount=saved.unresolved.length;
      // Later steps can constrain earlier ones. Show the complete set or
      // require opening the original evidence, never a partial instruction.
      const next=row.newer || decisionOmitted || unresolvedCount || saved.next.length>3 ||
        saved.next.some(step=>clip(step)!==step) ? [] : saved.next;
      return {taskId:row.task,eventId:row.event,title:clip(row.title),newer:Boolean(row.newer),
        decision:decisionOmitted?null:saved.decision,decisionOmitted,verification:saved.verification.result,
        unresolvedCount,hiddenSteps:saved.next.length-next.length,next,status:saved.status};
    })};
  }

  function summary(taskId) {
    if (!uuid(taskId)) throw invalid('Invalid task ID.');
    const [result] = summaries(taskId);
    if (!result) throw invalid('Unknown task.');
    return result;
  }
  const projectSummary = () => summaries(null).filter(group => group.count);
  return Object.freeze({ append, get, derive, lineage, recallRows, folderHistory, summary, projectSummary });
}

// Inspect the explicit journal in an existing, trusted snapshot. Do not call
// taskMemory() here: its normal initialization creates tables and triggers.
export function inspectHandoffs(db, {realmId,logicalProjectId,position,total}) {
  const rows=[];
  const check = ok => { if (!ok) throw invalid('Inconsistent handoff snapshot.'); };
  check(db.isTransaction && Number.isSafeInteger(total) && total>=0 && total<=100000);
  const args=[realmId,logicalProjectId];
  const summary=db.prepare(`SELECT count(*) AS n,coalesce(max(seq),0) AS last
    FROM task_memory WHERE realm=? AND project=?`).get(...args);
  check(summary.n===total && summary.last===position);
  const originCount=db.prepare(`SELECT count(*) AS n FROM task_origins
    WHERE realm=? AND project=?`).get(...args).n;
  const link=db.prepare(`SELECT 1 FROM graph_edges WHERE realm=? AND project=?
    AND source=? AND target=? AND kind='derived'`);
  const seen=new Map();
  let origins=0;
  const records=db.prepare(`SELECT m.seq,m.event,m.task,m.body,t.title,o.parents
    FROM task_memory m
    LEFT JOIN graph_tasks t ON t.realm=m.realm AND t.project=m.project AND t.id=m.task
    LEFT JOIN task_origins o ON o.realm=m.realm AND o.project=m.project
      AND o.task=m.task AND o.event=m.event
    WHERE m.realm=? AND m.project=? ORDER BY m.seq`);
  for (const row of records.iterate(...args)) {
    check(row.seq>0 && uuid(row.task) && uuid(row.event) && !seen.has(row.event) && text(row.title));
    let event, parents;
    try {
      event=JSON.parse(row.body);
      parents=row.parents===null ? [] : JSON.parse(row.parents);
    } catch { check(false); }
    check(event?.eventId===row.event && encode(event)===row.body);
    if (row.parents!==null) {
      origins++;
      check(Array.isArray(parents) && [1,2].includes(parents.length));
      const tasks=new Set();
      for (const ref of parents) {
        check(fields(ref,['taskId','eventId']) && uuid(ref.taskId) && uuid(ref.eventId) &&
          ref.taskId!==row.task && !tasks.has(ref.taskId) && seen.get(ref.eventId)===ref.taskId &&
          link.get(...args,ref.taskId,row.task));
        tasks.add(ref.taskId);
      }
      check(JSON.stringify(parents.map(({taskId,eventId})=>({taskId,eventId})))===row.parents);
    }
    seen.set(row.event,row.task);
    const content=JSON.stringify(['handoff-v1',row.task,row.title,event,parents]);
    rows.push({id:row.event,sequence:seen.size,contentDigest:createHash('sha256').update(content).digest('hex')});
  }
  check(seen.size===total && origins===originCount);
  return rows;
}


export function readRecallRows(db,{realmId,logicalProjectId},taskId,selected,query,dismissed=[],latestFailure=false,candidatePage) {
  const scope={realm:realmId,project:logicalProjectId};
  if (!uuid(taskId) || !list(selected,uuid) || !list(dismissed,uuid) ||
      !validRecallPage(!selected.length,candidatePage) || typeof latestFailure!=='boolean' || (latestFailure && selected.length) ||
      !db.prepare('SELECT 1 FROM graph_tasks WHERE realm=? AND project=? AND id=?')
        .get(realmId,logicalProjectId,taskId)) throw invalid('Select a linked task and valid events.');
  if (query!==undefined && (typeof query!=='string' || query.length>1024 || !query.isWellFormed()))
    throw invalid('Invalid recall query.');
  const wanted=recallTerms(query??'');
  const relatedTasks=[taskId];
  // Several edge kinds can connect the same pair. Limit distinct live
  // neighbours, otherwise duplicate links crowd older tasks out of recall.
  const edges=db.prepare(`SELECT t.id AS other FROM graph_edges e
    JOIN graph_tasks t ON t.realm=e.realm AND t.project=e.project
      AND t.id=CASE WHEN e.source=:id THEN e.target ELSE e.source END
    WHERE e.realm=:realm AND e.project=:project AND (e.source=:id OR e.target=:id)
    GROUP BY t.id ORDER BY max(e.rowid) DESC LIMIT 255`);
  for (const {other} of edges.iterate({...scope,id:taskId})) relatedTasks.push(other);
  // Build only a transient list of sequence numbers. Seek the latest
  // decision once per live task instead of once per historical event.
  // Manual selection uses the project/event key and may refer to old rows.
  const params={...scope,offset:((candidatePage??1)-1)*256,related:JSON.stringify(relatedTasks)};
  if (selected.length) params.selected=JSON.stringify(selected);
  const positions=selected.length ? `
    SELECT m.seq,m.task FROM task_memory m
    JOIN graph_tasks t ON t.realm=m.realm AND t.project=m.project AND t.id=m.task
    WHERE m.realm=:realm AND m.project=:project
      AND m.event IN (SELECT value FROM json_each(:selected))` : `
    SELECT (SELECT max(h.seq) FROM task_memory h
      WHERE h.realm=t.realm AND h.project=t.project AND h.task=t.id
        ${latestFailure ? "AND json_extract(h.body,'$.verification.result')='fail'" : ''}) AS seq,t.id AS task
    FROM graph_tasks t WHERE t.realm=:realm AND t.project=:project`;
  // Apply dismissals after picking the latest event per task but before
  // limiting the candidate window. Never substitute an older verification.
  // Manual callers still need all selected IDs for completeness checks.
  const filterHidden=!selected.length && dismissed.length>0;
  if (filterHidden) params.dismissed=JSON.stringify(dismissed);
  const rows=db.prepare(`WITH positions AS (${positions}),
    ranked AS (SELECT seq,task IN (SELECT value FROM json_each(:related)) AS linked
      FROM positions WHERE seq IS NOT NULL
      ${filterHidden ? `AND seq NOT IN (SELECT seq FROM task_memory
        WHERE realm=:realm AND project=:project AND event IN (SELECT value FROM json_each(:dismissed)))` : ''}
      ORDER BY linked DESC,seq DESC LIMIT 256 OFFSET :offset)
    SELECT m.task,m.event,m.body,${selected.length || latestFailure ? `EXISTS(
      SELECT 1 FROM task_memory later WHERE later.realm=m.realm AND later.project=m.project
      AND later.task=m.task AND later.seq>m.seq)` : '0'} AS newer
    FROM ranked r JOIN task_memory m ON m.seq=r.seq
    ORDER BY r.linked DESC,r.seq DESC`);
  const candidates=[];
  for (const {task,event,body,newer} of rows.iterate(params)) {
    let row;
    try { row=JSON.parse(body); } catch { throw invalid('Invalid recall record.'); }
    if (!uuid(task) || row?.eventId!==event || encode(row)!==body) throw invalid('Invalid recall record.');
    const included=[];
    let remaining=320;
    for (const item of row.unresolved) {
      const size=Array.from(item).length+Number(included.length>0);
      if (size>remaining) break;
      included.push(item);
      remaining-=size;
    }
    const omittedFields=[];
    const excerpt=(field,limit)=>{
      if (Array.from(row[field]).length<=limit) return row[field];
      omittedFields.push(field);
      return '…';
    };
    const text=[excerpt('goal',384),excerpt('decision',640),excerpt('rationale',640),
      included.join(' ')].join('\n');
    // Keep the full text in this read only. Return at most the caller's
    // own query words, not a second excerpt or a persistent keyword index.
    const omittedMatches=new Set();
    if (wanted.size) for (const field of omittedFields) {
      for (const word of recallTerms(row[field])) if (wanted.has(word)) omittedMatches.add(word);
    }
    if (wanted.size) for (let i=included.length;i<row.unresolved.length && omittedMatches.size<wanted.size;i++) {
      for (const word of recallTerms(row.unresolved[i])) if (wanted.has(word)) omittedMatches.add(word);
    }
    candidates.push({realmId,logicalProjectId,taskId:task,eventId:event,text,
      ...(newer?{superseded:true}:{}),...(latestFailure?{latestFailure:true}:{}),
      ...(omittedFields.length?{omittedFields}:{}),
      ...(omittedMatches.size?{omittedMatches:[...omittedMatches]}:{}),
      unresolvedCount:row.unresolved.length,omittedUnresolved:row.unresolved.length-included.length,
      verification:row.verification.result});
  }
  return {relatedTasks,candidates};
}
