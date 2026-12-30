import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { taskGraph } from '../packages/runtime/src/task-graph.mjs';
import { planWork, planStopTargets } from '../packages/runtime/src/work-plan.mjs';

const task = taskId => ({ taskId, title: 'Example' });
const work = (writes = [], extra = {}) => ({
  state: 'pending', attempts: 0, stage: 'execute', reads: [], writes, ...extra
});
const snapshot = { tasks: ['a','b','c','d'].map(task), edges: [] };
const options = { slots: 4 };
const states = result => Object.fromEntries(result.tasks.map(row => [row.taskId, row.state]));

test('uses real scoped graph edges and waits only for explicit prerequisites', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const graph = taskGraph(db, { realmId: 'example', logicalProjectId: 'demo' });
  const [a,b,c,d] = ['plan','execute','review','reference'].map(name => graph.createTask(name).taskId);
  graph.link(a,b,'parent');
  graph.link(a,d,'derived');
  graph.link(b,c,'predecessor');
  const specs = new Map([[a,work([], {stage:'plan'})], [b,work(['src/main'])],
    [c,work([], {stage:'review', reads:['src/main']})], [d,work()]]);
  const first = planWork(graph.list(), specs, options);
  assert.deepEqual(first.ready, [a,b,d]);
  assert.equal(first.tasks.find(row => row.taskId === c).by, b);
  assert.equal(specs.get(b).state, 'pending');
  specs.set(b, work([], {state:'done'}));
  assert.ok(planWork(graph.list(), specs, options).ready.includes(c));
});

test('GitHub snapshot deduplicates dependencies, respects closed and external blockers and rejects missing data', () => {
  const issues = snapshot.tasks.map(item => ({ ...item, state:'OPEN', blockedBy:[], hasExternalBlockers:false }));
  const input = { projectId:'project', tasks:issues };
  issues[0].state = 'CLOSED';
  issues[0].stateReason = 'COMPLETED';
  issues[1].blockedBy = ['a','a'];
  issues[2].hasExternalBlockers = true;
  issues[3].blockedBy = ['c'];
  const specs = new Map([['b',work()], ['c',work()], ['d',work()]]);
  assert.deepEqual(states(planWork(input, specs, options)), {a:'done', b:'ready', c:'external', d:'waiting'});
  assert.throws(() => planWork({...input, tasks:[...issues, issues[0]]}, specs));
  issues[1].blockedBy = ['missing'];
  assert.throws(() => planWork(input, specs));
  delete issues[1].blockedBy;
  assert.throws(() => planWork(input, specs));
});

test('running writers, parent directories, normalized aliases and read scopes constrain parallelism', () => {
  const specs = new Map([
    ['a',work(['Src/café/demo'])], ['b',work(['src/cafe\u0301'], {state:'running'})],
    ['c',work([], {stage:'review', reads:['src/café']})], ['d',work(['src/café2'])]
  ]);
  assert.deepEqual(states(planWork(snapshot,specs,options)), {a:'conflict', b:'running', c:'conflict', d:'ready'});
  assert.equal(states(planWork(snapshot,specs)).d,'capacity');
  specs.set('b',work(['src/café']));
  assert.deepEqual(planWork(snapshot,specs,options).ready, ['a','d']);
  for (const path of ['../escape','C:/temp','a\\b','/root','a//b','a.']) {
    specs.set('a',work([path]));
    assert.throws(() => planWork(snapshot,specs,options));
  }
  specs.set('a',work(['file'], {stage:'review'}));
  assert.throws(() => planWork(snapshot,specs,options));
});

test('retries are bounded, terminal failures propagate, and stopped plans offer no work', () => {
  const input = {...snapshot, edges:[['a','b'],['b','c']].map(([from,to]) => ({from,to,kind:'predecessor'}))};
  const specs = new Map(snapshot.tasks.map(({taskId}) => [taskId,work()]));
  specs.set('a',work([], {state:'failed', attempts:1}));
  assert.deepEqual(states(planWork(input,specs,options)), {a:'failed',b:'blocked',c:'blocked',d:'ready'});
  assert.deepEqual(planWork(input,specs,{...options,maxRetries:1}).ready,['a','d']);
  specs.set('a',work([], {state:'cancelled'}));
  assert.equal(states(planWork(input,specs,options)).c,'blocked');
  specs.set('d',work([], {state:'running'}));
  const stopped = planWork(input,specs,{...options,stopped:true});
  assert.deepEqual(stopped.ready,[]);
  assert.equal(states(stopped).d,'running');
  input.edges.push({from:'c',to:'a',kind:'predecessor'});
  assert.throws(() => planWork(input,specs,options),/Cyclic/);
});

test('missing local assignments are not permission to schedule or skip dependencies', () => {
  const input = {...snapshot, edges:[{from:'a',to:'b',kind:'predecessor'}]};
  const specs = new Map([['b',work()], ['c',work([], {stage:'review', reads:['same']})],
    ['d',work([], {stage:'plan', reads:['same']})]]);
  assert.deepEqual(states(planWork(input,specs,options)), {a:'unassigned', b:'waiting', c:'ready', d:'ready'});
  assert.deepEqual(planWork(input,specs,{...options,stopped:true}).ready,[]);
  specs.set('outside',work());
  assert.throws(() => planWork(input,specs,options));
  specs.delete('outside');
  specs.set('a',work(['same'], {state:'running'}));
  specs.set('b',work(['same'], {state:'running'}));
  assert.throws(() => planWork(input,specs,options));
});

test('one extra attempt cannot bypass a retry cap by switching back to pending', () => {
  const specs = new Map([['a',work([], {state:'pending', attempts:2})]]);
  assert.equal(states(planWork(snapshot,specs,{maxRetries:1})).a,'failed');
  assert.deepEqual(planWork(snapshot,specs,{maxRetries:2}).ready,['a']);
  for (const invalid of [{maxRetries:-1},{slots:0},{stopped:'no'}]) {
    assert.throws(() => planWork(snapshot,specs,invalid));
  }
});

test('CLI previews a supplied snapshot without registering or executing tasks',async()=>{
  const {spawnSync}=await import('node:child_process');
  const input={snapshot,specs:snapshot.tasks.map(row=>({...row,...work(['src/common'])})),options};
  const run=()=>spawnSync(process.execPath,['apps/cli/src/main.mjs','project','plan','--json'],
    {input:JSON.stringify(input),encoding:'utf8',timeout:10000});
  const result=run();
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).ready,['a']);
  assert.ok(!result.stdout.includes('src/common'));
  input.snapshot={...snapshot,edges:[{from:'a',to:'b',kind:'parent'}]};
  input.options={...options,stoppedRoots:['a']};
  const limited=run();
  assert.equal(limited.status,0,limited.stderr);
  assert.deepEqual(states(JSON.parse(limited.stdout)),{a:'stopped',b:'stopped',c:'ready',d:'conflict'});
  input.specs.push(input.specs[0]);
  assert.equal(run().status,2);
});

test('cached local success cannot bypass new GitHub blockers or a failed ancestor', () => {
  const tasks = snapshot.tasks.map(({taskId},i) => ({
    taskId, state:'OPEN', stateReason:null, hasExternalBlockers:i === 0,
    blockedBy:i && i < 3 ? [snapshot.tasks[i-1].taskId] : []
  }));
  const specs = new Map([
    ['a',work([], {state:'done'})], ['b',work([], {state:'done'})],
    ['c',work(['file'])], ['d',work(['file'], {state:'running'})]
  ]);
  const plan = () => planWork({projectId:'p',tasks},specs,options);
  assert.deepEqual(states(plan()),{a:'external', b:'waiting', c:'waiting', d:'running'});
  tasks[0].hasExternalBlockers = false;
  specs.set('a',work([], {state:'failed',attempts:1}));
  assert.deepEqual(states(plan()),{a:'failed', b:'blocked', c:'blocked', d:'running'});
  specs.set('a',work([], {state:'done'}));
  assert.equal(states(plan()).c,'conflict');
  specs.set('d',work([], {state:'done'}));
  assert.deepEqual(plan().ready,['c']);
});

test('only explicit GitHub completion releases dependants, even with local success', () => {
  const tasks = [
    {taskId:'a',state:'CLOSED',blockedBy:[],hasExternalBlockers:false},
    {taskId:'b',state:'OPEN',blockedBy:['a'],hasExternalBlockers:false}
  ];
  const specs = new Map([['b',work()]]);
  const plan = () => planWork({projectId:'p',tasks},specs,options);
  assert.equal(states(plan()).b,'waiting');
  for (const reason of ['NOT_PLANNED','DUPLICATE']) {
    tasks[0].stateReason = reason;
    assert.deepEqual(states(plan()),{a:'cancelled',b:'blocked'});
    specs.set('a',work([],{state:'done'}));
    assert.deepEqual(states(plan()),{a:'cancelled',b:'blocked'});
    specs.delete('a');
  }
  for (const reason of [null,'UNRECOGNIZED']) {
    tasks[0].stateReason = reason;
    assert.deepEqual(states(plan()),{a:'unassigned',b:'waiting'});
  }
  tasks[0].stateReason = 'COMPLETED';
  assert.deepEqual(plan().ready,['b']);
});

test('completed GitHub intermediates propagate unresolved predecessors without re-running', () => {
  const tasks = snapshot.tasks.map(({taskId}, i) => ({
    taskId, state:i < 2 ? 'CLOSED' : 'OPEN', stateReason:i < 2 ? 'COMPLETED' : null,
    blockedBy:i && i < 3 ? [snapshot.tasks[i-1].taskId] : [], hasExternalBlockers:false
  }));
  const specs = new Map([['c',work()], ['d',work()]]);
  const plan = () => planWork({projectId:'p',tasks}, specs, options);
  assert.deepEqual(plan().ready.sort(), ['c','d']);
  tasks[0].stateReason = 'NOT_PLANNED';
  assert.deepEqual(states(plan()), {a:'cancelled',b:'blocked',c:'blocked',d:'ready'});
  specs.set('b',work([], {state:'done'}));
  tasks[0].stateReason = 'COMPLETED';
  tasks[0].hasExternalBlockers = true;
  assert.deepEqual(states(plan()), {a:'external',b:'waiting',c:'waiting',d:'ready'});
  tasks[0].hasExternalBlockers = false;
  tasks[0].state = 'OPEN';
  tasks[0].stateReason = 'REOPENED';
  assert.deepEqual(plan().ready, ['d']);
  specs.set('a',work([], {state:'done'}));
  assert.deepEqual(states(plan()), {a:'unassigned',b:'waiting',c:'waiting',d:'ready'});
  specs.set('a',work());
  assert.deepEqual(plan().ready.sort(), ['a','d']);
  specs.set('a',work([], {state:'done'}));
  tasks[0].state = 'CLOSED';
  tasks[0].stateReason = 'COMPLETED';
  assert.deepEqual(plan().ready.sort(), ['c','d']);
});

test('hierarchy labels never consume slots or grant access across a conflict',()=>{
  const tasks=['parent','child','peer'].map(taskId=>({taskId,state:'OPEN',stateReason:null,
    parentTaskId:taskId==='parent'?null:'parent',hasExternalParent:false,
    blockedBy:[],hasExternalBlockers:false}));
  const specs=new Map([['parent',work(['docs'])],['child',work(['src'])],['peer',work(['src/main'])]]);
  const run=()=>planWork({projectId:'example',tasks},specs,options);
  const result=run();
  assert.deepEqual(result.ready,['parent','child']);
  assert.deepEqual(result.tasks[0].childTaskIds,['child','peer']);
  assert.equal(result.tasks[2].state,'conflict');
  assert.equal(result.tasks[2].by,'child');
  tasks[0].blockedBy=['child'];
  assert.equal(states(run()).parent,'waiting');
  for(const value of ['peer','missing','parent']) {
    tasks[0].parentTaskId=value;
    assert.throws(run);
  }
  tasks[0].parentTaskId=null;
  tasks[1].hasExternalParent=true;
  assert.throws(run);
  delete tasks[1].hasExternalParent;
  assert.throws(run);
});

test('manual hierarchy and derivation remain distinguishable in the local plan',()=>{
  const specs=new Map(snapshot.tasks.map(t=>[t.taskId,work()]));
  const result=planWork({...snapshot,edges:[
    {from:'a',to:'b',kind:'parent'},{from:'a',to:'b',kind:'parent'},
    {from:'c',to:'b',kind:'derived'},{from:'b',to:'d',kind:'predecessor'}
  ]},specs,options);
  assert.deepEqual(result.ready,['a','b','c']);
  assert.deepEqual(result.tasks[1].parentTaskIds,['a']);
  assert.deepEqual(result.tasks[1].derivedFrom,['c']);
  assert.equal(result.tasks[3].by,'b');
});

test('an explicit subtree stop follows hierarchy but neither origins nor prerequisites',()=>{
  const specs=new Map(snapshot.tasks.map(t=>[t.taskId,work()]));
  const graph={...snapshot,edges:[
    {from:'a',to:'b',kind:'parent'},{from:'b',to:'c',kind:'parent'},
    {from:'a',to:'d',kind:'derived'},{from:'d',to:'a',kind:'predecessor'}
  ]};
  const plan=()=>planWork(graph,specs,{...options,stoppedRoots:['a','b']});
  assert.deepEqual(states(plan()),{a:'stopped',b:'stopped',c:'stopped',d:'ready'});
  specs.set('b',work(['src'],{state:'running'}));
  specs.set('d',work(['src/file']));
  const result=plan();
  assert.equal(result.tasks.find(row=>row.taskId==='b').stopRequested,true);
  assert.deepEqual(states(result),{a:'stopped',b:'running',c:'stopped',d:'conflict'});
  for (const roots of [['absent'],['a','a'],'a',null]) {
    assert.throws(()=>planWork(graph,specs,{...options,stoppedRoots:roots}));
  }
});

test('GitHub subissues honor selected stops even through a completed parent',()=>{
  const tasks=['root','child','leaf','outside'].map((taskId,i)=>({
    taskId,state:i===1?'CLOSED':'OPEN',stateReason:i===1?'COMPLETED':null,
    hasExternalBlockers:false,blockedBy:i===3?['leaf']:[],
    parentTaskId:[null,'root','child',null][i],hasExternalParent:false
  }));
  const specs=new Map(tasks.filter(t=>t.state==='OPEN').map(t=>[t.taskId,work()]));
  const result=planWork({projectId:'project',tasks},specs,{slots:4,stoppedRoots:['root']});
  assert.deepEqual(states(result),{root:'stopped',child:'done',leaf:'stopped',outside:'waiting'});
  assert.deepEqual(result.ready,[]);
});

test('local parent cycles cannot promote work or expand a selected stop to an ancestor',()=>{
  const specs=new Map(snapshot.tasks.map(t=>[t.taskId,work()]));
  const graph={...snapshot,edges:[
    {from:'a',to:'b',kind:'parent'},{from:'b',to:'c',kind:'parent'},
    {from:'c',to:'a',kind:'parent'}
  ]};
  assert.throws(()=>planWork(graph,specs,options),{code:'INVALID_ARGUMENT'});
  assert.throws(()=>planStopTargets(graph,{stoppedRoots:['b']}),{code:'INVALID_ARGUMENT'});
  graph.edges.pop();
  graph.edges.push({from:'d',to:'c',kind:'parent'},{from:'c',to:'a',kind:'predecessor'});
  assert.deepEqual(planStopTargets(graph,{stoppedRoots:['b']}),new Set(['b','c']));
  assert.deepEqual(states(planWork(graph,specs,options)),{a:'waiting',b:'ready',c:'ready',d:'ready'});
});

test('deep local hierarchies support shared children without recursive traversal',()=>{
  const tasks=Array.from({length:12000},(_,i)=>task(String(i)));
  const edges=tasks.slice(1).map(({taskId},i)=>({from:String(i),to:taskId,kind:'parent'}));
  edges.push({from:'0',to:'11999',kind:'parent'});
  assert.equal(planStopTargets({tasks,edges},{stoppedRoots:['0']}).size,tasks.length);
  edges.push({from:'11999',to:'1',kind:'parent'});
  assert.throws(()=>planWork({tasks,edges},new Map()),{code:'INVALID_ARGUMENT'});
});

test('portable path comparisons handle decomposed case pairs without changing grants',()=>{
  for (const [dir,alias] of [['Straße','STRAẞE'],['İ','i\u0307'],['ΐ','Ϊ\u0301'],['한글','한글']]) {
    const specs=new Map([
      ['a',work([dir],{state:'running'})],
      ['b',work([alias+'/file'])],
      ['c',work([],{stage:'review',reads:[alias]})],
      ['d',work([alias+'2/file'])]
    ]);
    assert.deepEqual(states(planWork(snapshot,specs,options)),
      {a:'running',b:'conflict',c:'conflict',d:'ready'},dir);
    assert.deepEqual(specs.get('a').writes,[dir]);
    assert.deepEqual(specs.get('b').writes,[alias+'/file']);
    specs.set('a',work([],{stage:'review',reads:[dir],state:'running'}));
    assert.deepEqual(planWork(snapshot,specs,options).ready,['c','d']);
  }
});
