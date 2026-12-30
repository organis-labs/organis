import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { taskGraph } from '../packages/runtime/src/task-graph.mjs';
import { taskMemory, compareMemory } from '../packages/runtime/src/task-memory.mjs';

const scope = { realmId: randomUUID(), logicalProjectId: randomUUID() };
const commit = 'a'.repeat(40);
const changes = 'sha256:' + 'b'.repeat(64);
function event(overrides = {}) {
  return {
    eventId: randomUUID(), status: 'interrupted', goal: 'Review example',
    decision: 'Keep local', rationale: 'Offline access', files: ['src/fixture.mjs'],
    verification: { command: 'node --test', result: 'not-run' },
    unresolved: ['Verify changes'], next: ['Run tests'], commit, changes, ...overrides
  };
}

function fixture(t) {
  const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });
  t.after(() => db.close());
  const graph = taskGraph(db, scope);
  return { db, graph, memory: taskMemory(db, scope), id: graph.createTask('review').taskId };
}

test('task and project summaries group repeated evidence without erasing conflicting decisions', t => {
  const { memory, graph, id } = fixture(t);
  const other = graph.createTask('review').taskId;
  graph.createTask('empty');
  assert.deepEqual(memory.summary(id), { taskId: id, count: 0, latest: null, decisions: [] });
  const first = event();
  const second = event({ status: 'reassigned', assignee: 'worker-b' });
  const third = event({ status: 'completed', decision: 'Publish', rationale: 'Reviewed',
    verification: { command: 'node --test', result: 'pass' }, unresolved: [], next: [] });
  for (const item of [first, second, third]) memory.append(id, item);
  memory.append(other, event());
  const task = memory.summary(id);
  assert.equal(task.count, 3);
  assert.deepEqual(task.latest, { taskId: id, ...third });
  assert.deepEqual(task.decisions, [
    { decision: first.decision, rationale: first.rationale, eventIds: [first.eventId, second.eventId] },
    { decision: third.decision, rationale: third.rationale, eventIds: [third.eventId] }
  ]);
  assert.deepEqual(memory.get(id, task.decisions[0].eventIds[1]), { taskId: id, ...second });
  assert.deepEqual(memory.projectSummary(), [task, memory.summary(other)]);
});

test('event replay across connections and restart keeps manual notes and the original event intact', t => {
  const dir = mkdtempSync(join(tmpdir(), 'organis-memory-'));
  const file = join(dir, 'tasks.sqlite');
  const connections = [];
  function open() {
    const db = new DatabaseSync(file);
    connections.push(db);
    return db;
  }
  t.after(() => {
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  mkdirSync(join(dir, '.ai-context'));
  const notes = ['current.md', 'journal.md'].map(name => join(dir, '.ai-context', name));
  for (const note of notes) writeFileSync(note, 'manual draft');
  const a = open(), b = open();
  const { taskId } = taskGraph(a, scope).createTask('example');
  const left = taskMemory(a, scope), right = taskMemory(b, scope);
  const item = event();
  a.exec('BEGIN IMMEDIATE');
  assert.deepEqual(left.append(taskId, item), { taskId, eventId: item.eventId, duplicate: false });
  assert.equal(right.summary(taskId).count, 0);
  a.exec('COMMIT');
  for (const note of notes) writeFileSync(note, 'manual edit');
  assert.equal(right.append(taskId, { ...item, verification: { result: 'not-run', command: 'node --test' } }).duplicate, true);
  assert.throws(() => right.append(taskId, { ...item, decision: 'Overwrite' }), /conflicting/);
  assert.throws(() => a.exec("UPDATE task_memory SET body='other'"), /Append-only/);
  assert.throws(() => a.exec('DELETE FROM task_memory'), /Append-only/);
  a.exec('PRAGMA recursive_triggers = OFF');
  const replace = a.prepare(`INSERT OR REPLACE INTO task_memory (realm, project, task, event, body)
    SELECT realm, project, task, event, 'replacement' FROM task_memory`);
  assert.equal(replace.run().changes, 0);
  right.append(taskId, event());
  a.close();
  b.close();
  const resumed = taskMemory(open(), scope);
  assert.deepEqual(resumed.get(taskId, item.eventId), { taskId, ...item });
  assert.equal(resumed.summary(taskId).count, 2);
  for (const note of notes) assert.equal(readFileSync(note, 'utf8'), 'manual edit');
});

test('unknown, cross-task, cross-project and cross-realm references fail even without SQLite foreign keys', t => {
  const { db, memory, graph, id } = fixture(t);
  const item = event();
  memory.append(id, item);
  const second = graph.createTask('another').taskId;
  assert.throws(() => memory.append(second, item), /conflicting/);
  assert.throws(() => memory.get(second, item.eventId), /Unknown/);
  assert.throws(() => memory.append(randomUUID(), event()), /Unknown/);
  for (const other of [{ ...scope, realmId: randomUUID() }, { ...scope, logicalProjectId: randomUUID() }]) {
    const foreign = taskMemory(db, other);
    assert.deepEqual(foreign.projectSummary(), []);
    assert.throws(() => foreign.append(id, item), /Unknown/);
    assert.throws(() => foreign.get(id, item.eventId), /Unknown/);
    assert.throws(() => foreign.summary(id), /Unknown/);
    const localId = taskGraph(db, other).createTask('foreign').taskId;
    assert.equal(foreign.append(localId, item).duplicate, false);
  }
  assert.equal(memory.summary(id).count, 1);
});

test('invalid records and transaction rollback cannot consume an event ID', t => {
  const { memory, db, id } = fixture(t);
  const item = event();
  for (const patch of [
    { eventId: '' }, { status: 'reassigned' }, { status: 'posted' }, { changes: 'dirty' },
    { commit: 'short' }, { files: ['../private'] }, { files: ['/local'] }, { files: ['C:\\test'] },
    { next: [''] }, { verification: { command: 'x', result: 'ok' } }, { transcript: 'extra' },
    { unresolved: Array(100).fill('x'.repeat(1024)) }
  ]) assert.throws(() => memory.append(id, { ...item, ...patch }), /handoff|Handoff/);
  assert.equal(memory.summary(id).count, 0);
  db.exec('BEGIN IMMEDIATE');
  memory.append(id, item);
  db.exec('ROLLBACK');
  assert.equal(memory.append(id, item).duplicate, false);
});

test('checkout comparison requires matching commit and explicit evidence for a dirty checkout', () => {
  const record = event();
  const clean = event({ changes: 'clean' });
  assert.equal(compareMemory(clean, { commit, dirty: false }), 'same-commit');
  assert.equal(compareMemory(record, { commit, dirty: true, changes }), 'same-changes');
  assert.equal(compareMemory(record, { commit, dirty: true }), 'transfer-required');
  assert.equal(compareMemory(record, { commit, dirty: true, changes: 'sha256:' + 'c'.repeat(64) }), 'transfer-required');
  assert.equal(compareMemory(record, { commit, dirty: false }), 'transfer-required');
  assert.equal(compareMemory(clean, { commit, dirty: true }), 'transfer-required');
  assert.equal(compareMemory(record, { commit: 'c'.repeat(40), dirty: true, changes }), 'different-commit');
  assert.equal(compareMemory(record, { commit: null, dirty: true }), 'unknown');
});

test('recall deduplicates direct task links before the window and preserves referenced evidence',t=>{
  const {memory,graph,id,db}=fixture(t);
  const first=event();
  memory.append(id,first);
  const derived=memory.derive({parents:[{taskId:id,eventId:first.eventId}],
    title:'review earlier decision',eventId:randomUUID(),decision:'use earlier decision',
    rationale:'reviewed',next:[]});
  const latest=event();
  memory.append(id,latest);
  for (let i=0;i<86;i++) {
    const peer=graph.createTask('peer').taskId;
    for (const kind of ['parent','derived','predecessor']) graph.link(id,peer,kind);
  }
  for (let i=0;i<260;i++) memory.append(graph.createTask('other').taskId,event());
  db.exec('PRAGMA query_only=ON');
  const {relatedTasks,candidates}=memory.recallRows(id,[]);
  assert.equal(relatedTasks.length,88);
  assert.equal(new Set(relatedTasks).size,88);
  assert.equal(candidates.length,256);
  assert.deepEqual(candidates.slice(0,2).map(c=>c.eventId),[latest.eventId,derived.eventId]);
  assert.ok(!candidates.some(c=>c.eventId===first.eventId));
  assert.equal(memory.recallRows(id,[first.eventId]).candidates[0].eventId,first.eventId);
  assert.equal(memory.get(id,first.eventId).decision,first.decision);
  assert.equal(db.prepare('SELECT count(*) n FROM task_origins').get().n,1);
  assert.equal(db.prepare('SELECT count(*) n FROM task_memory').get().n,263);
});

test('a missing task cannot supply orphaned recall evidence even by explicit ID',t=>{
  const {memory,graph,id,db}=fixture(t);
  const orphan=graph.createTask('discarded').taskId;
  const old=event();
  memory.append(orphan,old);
  db.prepare('DELETE FROM graph_tasks WHERE id=?').run(orphan);
  for (const selected of [[],[old.eventId]]) {
    assert.deepEqual(memory.recallRows(id,selected).candidates,[]);
  }
});

test('concurrent writers replay one handoff, preserve opposing decisions and leave manual edits intact',
  {timeout:20000},async t=>{
    const {Worker}=await import('node:worker_threads');
    const {once}=await import('node:events');
    const root=mkdtempSync(join(tmpdir(),'organis-writers-'));
    const file=join(root,'registry.sqlite');
    const db=new DatabaseSync(file);
    const workers=[];
    t.after(async()=>{
      await Promise.all(workers.map(worker=>worker.terminate()));
      db.close();
      rmSync(root,{recursive:true,force:true,maxRetries:5});
    });
    const {taskId}=taskGraph(db,scope).createTask('parallel writers');
    const memory=taskMemory(db,scope);
    const shared=event();
    const decisions=[event({decision:'Accept change'}),event({decision:'Reject change'})];
    const manual=join(root,'.ai-context');
    mkdirSync(manual);
    const notes=['current.md','journal.md'].map(name=>join(manual,name));
    for (const note of notes) writeFileSync(note,'draft');
    const source=new URL('data:text/javascript,'+encodeURIComponent(`
      import {parentPort,workerData} from 'node:worker_threads';
      import {DatabaseSync} from 'node:sqlite';
      const {file,scope,taskId,shared,decision,moduleUrl}=workerData;
      const {taskMemory}=await import(moduleUrl);
      const db=new DatabaseSync(file);
      db.exec('PRAGMA busy_timeout=5000');
      const memory=taskMemory(db,scope);
      parentPort.on('message',phase=>{
        if (phase==='contend') {
          db.exec('PRAGMA busy_timeout=0');
          try { memory.append(taskId,shared); }
          catch (error) {
            if (error.errcode!==5) throw error;
            parentPort.postMessage('busy');
            return;
          }
          throw new Error('Expected SQLite write contention');
        }
        db.exec('PRAGMA busy_timeout=5000');
        try {
          const result=memory.append(taskId,shared);
          memory.append(taskId,decision);
          parentPort.postMessage(result.duplicate);
        } finally { db.close(); parentPort.close(); }
      });
      parentPort.postMessage('ready');
    `));
    await Promise.all(decisions.map(async decision=>{
      const worker=new Worker(source,{workerData:{file,scope,taskId,shared,decision,
        moduleUrl:new URL('../packages/runtime/src/task-memory.mjs',import.meta.url).href}});
      workers.push(worker);
      assert.deepEqual(await once(worker,'message'),['ready']);
    }));
    db.exec('BEGIN IMMEDIATE');
    const busy=workers.map(worker=>once(worker,'message'));
    for (const worker of workers) worker.postMessage('contend');
    assert.deepEqual(await Promise.all(busy),[['busy'],['busy']]);
    for (const note of notes) writeFileSync(note,'manual edit while locked');
    db.exec('COMMIT');
    const results=workers.map(worker=>once(worker,'message'));
    for (const worker of workers) worker.postMessage('retry');
    assert.deepEqual((await Promise.all(results)).flat().sort(),[false,true]);
    const summary=memory.summary(taskId);
    assert.equal(summary.count,3);
    assert.deepEqual(summary.decisions.flatMap(row=>row.eventIds).sort(),
      [shared,...decisions].map(row=>row.eventId).sort());
    for (const item of [shared,...decisions]) assert.deepEqual(memory.get(taskId,item.eventId),{taskId,...item});
    for (const note of notes) assert.equal(readFileSync(note,'utf8'),'manual edit while locked');
  });

test('folder previews never present steps without unresolved context or a complete decision',t=>{
  const {id,memory}=fixture(t);
  for (const patch of [
    {unresolved:['PRIVATE_RESTRICTION']},
    {unresolved:[],decision:'x'.repeat(384)+' do not deploy'},
    {unresolved:[],next:['first','x'.repeat(384)+' only after approval']},
    {unresolved:[],next:['first','second','third','wait for approval']}
  ]) {
    const note=event(patch);
    memory.append(id,note);
    const [entry]=memory.folderHistory('src').entries;
    assert.deepEqual(entry.next,[]);
    assert.equal(entry.unresolvedCount,note.unresolved.length);
    assert.equal(entry.hiddenSteps,note.next.length);
    assert.equal(entry.decisionOmitted,note.decision.length>384);
    assert.ok(!JSON.stringify(entry).includes('PRIVATE_RESTRICTION'));
    assert.deepEqual(memory.get(id,note.eventId).next,note.next);
  }
  const exact=event({unresolved:[],decision:'한'.repeat(384),next:['🌐'.repeat(384)]});
  memory.append(id,exact);
  assert.deepEqual(memory.folderHistory('src').entries[0].next,exact.next);
});

test('recall never clips a restriction into a different statement',t=>{
  const {id,memory}=fixture(t);
  for (const [unresolved,count] of [
    [['a'.repeat(320)],0],
    [['a'.repeat(319),'b'],1],
    [['🟡'.repeat(318),'X'],0],
    [['Wait','Deploy'.padEnd(320,'x')+' prohibited','Later'],2]
  ]) {
    const note=event({unresolved});
    memory.append(id,note);
    const [row]=memory.recallRows(id,[]).candidates;
    assert.equal(row.unresolvedCount,unresolved.length);
    assert.equal(row.omittedUnresolved,count);
    assert.equal(row.text.split('\n').at(-1),unresolved.slice(0,unresolved.length-count).join(' '));
  }
});

test('recall preserves whole fields at the Unicode boundary and searches omitted restrictions locally',t=>{
  const {id,memory}=fixture(t);
  const exact={goal:'🌐'.repeat(384),decision:'한'.repeat(640),rationale:'안'.repeat(640)};
  const first=event({...exact,unresolved:[]});
  memory.append(id,first);
  const before=memory.recallRows(id,[]).candidates[0];
  assert.equal(before.omittedFields,undefined);
  assert.deepEqual(before.text.split('\n'),[...Object.values(exact),'']);
  const next=event({goal:exact.goal+' target',decision:exact.decision+' restriction',
    rationale:exact.rationale+' hidden',unresolved:[]});
  memory.append(id,next);
  const after=memory.recallRows(id,[],'target restriction').candidates[0];
  assert.deepEqual(after.omittedFields,['goal','decision','rationale']);
  assert.deepEqual(after.omittedMatches,['target','restriction']);
  assert.equal(after.text,'…\n…\n…\n');
  assert.equal(after.superseded,undefined);
  assert.equal(memory.recallRows(id,[first.eventId]).candidates[0].superseded,true);
});

test('lineage rejects broken or post-fork references and ignores manual links',t=>{
  const {db,graph,memory,id}=fixture(t);
  const parent=event();
  memory.append(id,parent);
  const ref={taskId:id,eventId:parent.eventId};
  const child=memory.derive({parents:[ref],title:'fork',eventId:randomUUID()});
  const later=event();
  memory.append(id,later);
  const manual=graph.createTask('manual').taskId;
  memory.append(manual,event());
  graph.link(id,manual,'derived');
  assert.equal(memory.lineage(manual).tasks.length,1);
  for (const other of [{...scope,realmId:randomUUID()},{...scope,logicalProjectId:randomUUID()}])
    assert.throws(()=>taskMemory(db,other).lineage(child.taskId));
  for (const refs of ['bad',[],[ref,ref],[{...ref,eventId:later.eventId}],
    [{...ref,taskId:manual}],[{...ref,extra:'private'}]]) {
    db.prepare('UPDATE task_origins SET parents=? WHERE task=?')
      .run(Array.isArray(refs)?JSON.stringify(refs):refs,child.taskId);
    assert.throws(()=>memory.lineage(child.taskId),/recorded origins/);
  }
});

test('lineage is iterative and refuses to silently truncate a long history',t=>{
  const {db,memory,id}=fixture(t);
  const root=event();
  memory.append(id,root);
  let prior={taskId:id,eventId:root.eventId};
  db.exec('BEGIN');
  for (let i=1;i<=1024;i++) {
    const taskId=randomUUID(),eventId=randomUUID();
    db.prepare('INSERT INTO graph_tasks VALUES (?,?,?,?)')
      .run(scope.realmId,scope.logicalProjectId,taskId,'fixture');
    memory.append(taskId,event({eventId}));
    db.prepare('INSERT INTO task_origins VALUES (?,?,?,?,?)')
      .run(scope.realmId,scope.logicalProjectId,taskId,eventId,JSON.stringify([prior]));
    if (i===1023) assert.equal(memory.lineage(taskId).tasks.length,1024);
    prior={taskId,eventId};
  }
  db.exec('COMMIT');
  assert.throws(()=>memory.lineage(prior.taskId),/1024/);
});

test('hidden latest decisions do not crowd out other tasks or revive older decisions',async t=>{
  const {memory,graph,id}=fixture(t);
  const earlier=event({goal:'needle earlier'});
  const latest=event({goal:'needle latest'});
  memory.append(id,earlier);
  memory.append(id,latest);
  const fallback=event({goal:'needle fallback'});
  memory.append(graph.createTask('fallback').taskId,fallback);
  const dismissed=[latest.eventId];
  for (let i=0;i<255;i++) {
    const note=event();
    memory.append(graph.createTask('other '+i).taskId,note);
    dismissed.push(note.eventId);
  }
  const {recallProject}=await import('../apps/cli/src/project-recall.mjs');
  const registry={
    async projectTasks(_,operation,args) {
      assert.equal(operation,'recall');
      return {binding:scope,...memory.recallRows(...args)};
    },
    directoryIdentity(){}
  };
  const find=hidden=>recallProject(registry,'fixture',id,{
    automatic:true,query:'needle',byteBudget:4096,dismissed:hidden
  });
  assert.deepEqual((await find([])).map(x=>x.eventId),[latest.eventId]);
  assert.deepEqual((await find(dismissed)).map(x=>x.eventId),[fallback.eventId]);
  assert.deepEqual((await find([latest.eventId])).map(x=>x.eventId),[fallback.eventId]);
  assert.deepEqual((await find([])).map(x=>x.eventId),[latest.eventId]);
  assert.equal(memory.recallRows(id,[earlier.eventId]).candidates[0].superseded,true);
  assert.throws(()=>memory.recallRows(id,[],'needle',[...dismissed,randomUUID()]));
});

test('automatic recall can reach an older keyword beyond 256 unrelated tasks',async t=>{
  const {memory,graph,id}=fixture(t);
  const target=event({goal:'needle'});
  memory.append(graph.createTask('target').taskId,target);
  for(let i=0;i<256;i++) memory.append(graph.createTask('other '+i).taskId,event());
  const {recallProject}=await import('../apps/cli/src/project-recall.mjs');
  let reads=0;
  const registry={
    async projectTasks(_,operation,args) {
      reads++;
      return {binding:scope,...memory.recallRows(...args)};
    },
    directoryIdentity(){}
  };
  const find=options=>recallProject(registry,'fixture',id,{
    automatic:true,query:'needle',byteBudget:4096,...options
  });
  assert.deepEqual(await find(),[]);
  assert.deepEqual((await find({candidatePage:2})).map(hit=>hit.eventId),[target.eventId]);
  assert.deepEqual(await find({candidatePage:2,dismissed:[target.eventId]}),[]);
  assert.deepEqual(await find({candidatePage:16}),[]);
  const before=reads;
  for(const candidatePage of [0,-1,1.5,17,'2',null]) {
    await assert.rejects(find({candidatePage}));
    assert.throws(()=>memory.recallRows(id,[],'needle',[],false,candidatePage));
  }
  await assert.rejects(find({automatic:false,selected:[target.eventId],candidatePage:1}));
  assert.equal(reads,before);
});
