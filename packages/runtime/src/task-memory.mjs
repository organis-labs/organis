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
      typeof checkout.dirty !== 'boolean') return 'unknown';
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

  function summary(taskId) {
    if (!uuid(taskId)) throw invalid('Invalid task ID.');
    const [result] = summaries(taskId);
    if (!result) throw invalid('Unknown task.');
    return result;
  }
  const projectSummary = () => summaries(null).filter(group => group.count);
  return Object.freeze({ append, get, derive, summary, projectSummary });
}
