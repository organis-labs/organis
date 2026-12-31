import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {githubPlanSource} from '../packages/runtime/src/worker-plan.mjs';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../apps/cli/src/main.mjs', import.meta.url));
const flags = ['example', '12', 'Example/demo', '--read-github', '--json'];
const mock = `#!${process.execPath}
const fs = require('node:fs');
const assert = require('node:assert/strict');
assert.deepEqual(process.argv.slice(2), ['api', 'graphql', '--hostname', 'github.com', '--input', '-']);
const {query, variables} = JSON.parse(fs.readFileSync(0, 'utf8'));
const mode = process.env.FIXTURE;
if (mode === 'worker-stalled') {
  fs.appendFileSync('requests','x');
  const start=Date.now();
  while (!fs.existsSync('resume') && Date.now()-start<12000) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);
  }
}
assert.ok(query.startsWith('query ') && !query.includes('mutation'));
const issue = (id, nameWithOwner = 'Example/demo') => ({id, repository: {nameWithOwner}});
const a = issue('a'), b = issue('b'), c = issue('private-id', 'Example/other');
const page = (nodes, more) => ({totalCount: nodes.length, nodes, pageInfo: {hasNextPage: more}});
let data;
if (query.startsWith('query Membership')) {
  const paged = mode.includes('paged');
  const after = variables.after;
  if (paged && after !== undefined) assert.match(after,/^private-cursor-[1-4]$/);
  assert.deepEqual(variables, {login: 'example', number: 12, ...(after ? {after} : {})});
  assert.ok(!query.includes('title'));
  const organization = query.includes('organization(login: $login)');
  assert.equal(organization, process.env.OWNER_KIND === 'organization');
  assert.equal(query.includes('user(login: $login)'), !organization);
  if (mode === 'drift-final' && fs.existsSync('last')) {
    fs.unlinkSync('last');
    process.exit(1);
  }
  if (mode === 'revoked' && fs.existsSync('read')) {
    console.error('fixture-token');
    process.exit(1);
  }
  const rows = [a, a, b, c].map(node => ({content: {__typename:'Issue', ...node}}));
  rows.push({content: {__typename: 'PullRequest'}}, {content: {__typename: 'DraftIssue'}});
  if (mode === 'redacted') rows.push({content: null});
  data = {[organization && mode !== 'wrongOwner' ? 'organization' : 'user']:{login:'Example', projectV2: {id:'p', number:12, public:mode === 'public',
    items:page(rows.map((row,i)=>({id:'card-'+i,...row})), mode === 'truncated')}}};
  if (paged) {
    assert.ok(query.includes('after: $after') && query.includes('endCursor'));
    const project=data[organization?'organization':'user'].projectV2;
    const offset=after ? 100*Number(after.slice(-1)) : 0;
    const length=mode==='paged-max'?500:mode==='paged-loop'?201:101;
    const cards=Array.from({length},(_,i)=>({id:'card-'+i,content:{__typename:'DraftIssue'}}));
    cards[0].content=rows[0].content;
    cards[length-1].content=rows[2].content;
    if (mode==='paged-over-selection') {
      for (let i=0;i<101;i++) cards[i].content={__typename:'Issue',...issue('issue-'+i)};
    }
    if (mode==='paged-repeat') cards[100].id=cards[0].id;
    if (mode==='paged-redacted') cards[100].content=null;
    if (after && mode==='paged-denied') { console.error('fixture-token'); process.exit(1); }
    if (after && mode==='paged-public') project.public=true;
    if (after && mode==='paged-moved') project.id='other';
    const totalCount=mode==='paged-limit'?501:mode==='paged-count' && after?102:length;
    const nodes=cards.slice(offset,offset+100);
    if (mode==='paged-short' && after) nodes.pop();
    project.items={totalCount,nodes,pageInfo:{
      hasNextPage:offset+100<length,
      endCursor:mode==='paged-no-cursor'?null:'private-cursor-'+(mode==='paged-loop'?1:offset/100+1)
    }};
  }
} else {
  if (mode.startsWith('paged-') && mode!=='paged-max') fs.writeFileSync('unexpected-details','');
  assert.ok(query.startsWith('query Details') && query.includes('blockedBy') && query.includes('stateReason'));
  assert.deepEqual(variables.ids, ['a','b']);
  if (mode === 'revoked') fs.writeFileSync('read','');
  data = {nodes: [
    {...a, state:'OPEN', stateReason:null, number:1, title:'Synthetic task', blockedBy:page([b,b,c],mode === 'partial')},
    {...b, state:'CLOSED', stateReason:mode === 'missingReason' ? undefined :
      mode === 'cancelled' ? 'NOT_PLANNED' : 'COMPLETED', number:2, title:'Other task', blockedBy:page([],false)}
  ]};
  if (query.includes('parent {')) {
    data.nodes[0].parent=mode==='cycle' ? b : c;
    data.nodes[1].parent=a;
    if (mode==='missing-parent') delete data.nodes[0].parent;
    if (mode==='mismatch-parent') data.nodes[1].parent=issue('a','Example/other');
  }
  if (mode.endsWith('-location')) {
    data.nodes[1].repository.nameWithOwner='example/DEMO';
    data.nodes[1].number=1;
  }
  if (mode.endsWith('-limit') || mode.endsWith('-overflow')) {
    const count=mode.endsWith('-limit') ? 50 : 51;
    data.nodes[0].blockedBy=page(Array.from({length:count},(_,i)=>issue('private-id-'+i,'Example/other')),false);
  }
  if (mode.startsWith('worker')) {
    assert.ok(!query.includes('title'));
    for (const row of data.nodes) delete row.title;
    if (mode==='worker-ready') data.nodes[0].blockedBy=page([b],false);
    if (mode==='worker-duplicate') data.nodes[1].number=1;
  }
  if (mode.endsWith('-self')) data.nodes[0].blockedBy=page([a],false);
  if (mode.endsWith('-loop-edge')) data.nodes[1].blockedBy=page([a],false);
  if (mode.startsWith('drift-')) {
    if (!fs.existsSync('read')) fs.writeFileSync('read','');
    else {
      fs.unlinkSync('read');
      if (mode==='drift-parent') data.nodes[1].parent=null;
      if (mode==='drift-outside') data.nodes[0].parent=issue('private-id-two','Example/other');
      if (mode==='drift-blocker') data.nodes[0].blockedBy=page([b,issue('private-id-two','Example/other')],false);
      if (mode==='drift-state') data.nodes[1].stateReason='NOT_PLANNED';
      if (mode==='drift-edge') data.nodes[0].blockedBy=page([],false);
      if (mode==='drift-final') fs.writeFileSync('last','');
      if (mode==='drift-access') process.exit(1);
    }
  }
}
console.log(JSON.stringify(mode === 'errors' ? {data,errors:[{message:'fixture-token'}]} : {data}));
`;

// Windows cannot launch the shebang fixture. Redirect only the test CLI's
// gh invocation to the same Node fixture, preserving stdin, argv and exit codes.
const bridge = `
const child = require('node:child_process');
const run = child.execFile;
child.execFile = (file, args, options, callback) => {
  require('node:assert/strict').equal(file, 'gh');
  return run(process.execPath, [require('node:path').resolve('gh'), ...args], options, callback);
};
require('node:module').syncBuiltinESMExports();
`;

function fixture(t, portable = process.platform === 'win32') {
  const cwd = mkdtempSync(join(tmpdir(), 'project-preview-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'gh'), mock, { mode: 0o700 });
  const preload = join(cwd, 'bridge.cjs');
  if (portable) writeFileSync(preload, bridge);
  const prefix = portable ? ['--require', preload] : [];
  return (mode, args = flags) => {
    const result = spawnSync(process.execPath, [...prefix, entry, 'project', 'github', ...args], {
      cwd, encoding: 'utf8', env: { PATH: cwd, HOME: cwd, FIXTURE: mode,
        OWNER_KIND: args.includes('--organization') ? 'organization' : 'user' }
    });
    if (mode !== 'revoked') assert.deepEqual(readdirSync(cwd).sort(), portable ? ['bridge.cjs', 'gh'] : ['gh']);
    return result;
  };
}

test('portable gh fixture supports organization reads and rejects lost access', t => {
  const args = [...flags, '--organization'];
  const run = fixture(t, true);
  const result = run('ok', args);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).tasks.length, 2);
  const denied = run('revoked', args);
  assert.equal(denied.status, 1);
  assert.equal(denied.stdout, '');
  assert.doesNotMatch(denied.stderr, /fixture-token/);
});

test('read-only project preview deduplicates tasks and dependencies without returning other repositories', t => {
  const run = fixture(t);
  const result = run('ok');
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /private-id|Example\/other/);
  assert.deepEqual(JSON.parse(result.stdout), {
    projectId: 'p', tasks: [
      { taskId: 'github.com:issue:a', repository: 'Example/demo', number: 1, title: 'Synthetic task',
        state: 'OPEN', stateReason: null, blockedBy: ['github.com:issue:b'], hasExternalBlockers: true },
      { taskId: 'github.com:issue:b', repository: 'Example/demo', number: 2, title: 'Other task',
        state: 'CLOSED', stateReason: 'COMPLETED', blockedBy: [], hasExternalBlockers: false }
    ]
  });
  const cancelled = run('cancelled');
  assert.equal(cancelled.status, 0, cancelled.stderr);
  assert.equal(JSON.parse(cancelled.stdout).tasks[1].stateReason, 'NOT_PLANNED');
  const denied = run('revoked');
  assert.equal(denied.status, 1);
  assert.equal(denied.stdout, '');
  assert.doesNotMatch(denied.stderr, /fixture-token|Synthetic task/);
});

test('project preview fails closed on public, incomplete, redacted or partial GraphQL responses', t => {
  const run = fixture(t);
  for (const mode of ['public', 'partial', 'redacted', 'truncated', 'errors', 'missingReason']) {
    const result = run(mode);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(JSON.parse(result.stderr).code, 'GITHUB_PREVIEW_UNAVAILABLE');
    assert.doesNotMatch(result.stderr, /fixture-token/);
  }
});

test('project preview requires an explicit network opt-in, project number and exact repositories', t => {
  const run = fixture(t);
  for (const args of [flags.slice(0, 3), ['example', '12', '--read-github'],
    ['example', '12', 'example/*', '--read-github'], [...flags, '--state-dir', 'cache']]) {
    assert.equal(run('ok', args).status, 2);
  }
});

test('project preview drops stale details even when project membership stays unchanged', t => {
  for (const mode of ['drift-state','drift-edge','drift-access','drift-final']) {
    const result = fixture(t)(mode);
    assert.equal(result.status,1);
    assert.equal(result.stdout,'');
    assert.equal(JSON.parse(result.stderr).code,'GITHUB_PREVIEW_UNAVAILABLE');
    assert.doesNotMatch(result.stderr,/Synthetic task|private-id/);
  }
});

test('organization preview keeps every read scoped to the selected owner type', t => {
  const args = [...flags, '--organization'];
  const result = fixture(t)('ok', args);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), JSON.parse(fixture(t)('ok').stdout));
  for (const mode of ['wrongOwner','revoked','public','truncated','drift-edge','drift-final']) {
    const denied = fixture(t)(mode, args);
    assert.equal(denied.status, 1, mode);
    assert.equal(denied.stdout, '');
    assert.equal(JSON.parse(denied.stderr).code, 'GITHUB_PREVIEW_UNAVAILABLE');
    assert.doesNotMatch(denied.stderr, /Synthetic task|private-id|fixture-token/);
  }
  assert.equal(fixture(t)('ok', [...args, '--organization']).status, 2);
  assert.equal(fixture(t)('ok', args.filter(arg => arg !== '--read-github')).status, 2);
});

test('worker projection preserves edges, omits titles and rejects duplicate issue locations',t=>{
  const run=fixture(t,true);
  const args=[...flags,'--worker-ids'];
  const view=run('worker',args);
  assert.equal(view.status,0,view.stderr);
  assert.doesNotMatch(view.stdout,/title|private-id|github.com:issue|Example\/other/);
  const [a,b]=JSON.parse(view.stdout).tasks;
  assert.match(a.taskId,/^gh-[a-f0-9]{64}$/);
  assert.notEqual(a.taskId,b.taskId);
  assert.deepEqual(a.blockedBy,[b.taskId]);
  assert.equal(a.hasExternalBlockers,true);
  const org=run('worker',[...args,'--organization']);
  assert.deepEqual(JSON.parse(org.stdout),JSON.parse(view.stdout));
  for (const mode of ['worker-duplicate','drift-edge','partial','revoked']) {
    const invalid=run(mode,args);
    assert.equal(invalid.status,1);
    assert.equal(invalid.stdout,'');
  }
});

test('a projected issue can claim a local worker but transfer or reopening stops launch',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {workerBudget}=await import('../packages/runtime/src/worker-budget.mjs');
  const {claimControl,localClaims}=await import('../packages/runtime/src/local-claim.mjs');
  const run=fixture(t,true);
  const result=run('worker-ready',[...flags,'--worker-ids']);
  assert.equal(result.status,0,result.stderr);
  for (const scenario of ['ready','transfer','renumber','reopen','outside','permission','expired','restore','pending','extra-field']) {
    const snapshot=JSON.parse(result.stdout);
    const [issue,prior]=snapshot.tasks, task=issue.taskId;
    const db=new DatabaseSync(':memory:');
    t.after(()=>db.close());
    const spec={stage:'execute',state:'pending',attempts:0,account:'example',model:'test',
      tool:'codex',artifact:'reviewed',reads:[],writes:['src']};
    let ticks=0;
    const now=()=>100;
    const source=githubPlanSource(db,{repositories:['Example/demo','Example/other'],projectId:snapshot.projectId,now,elapsed:()=>ticks,maxAgeMs:500,
      readLocal:()=>({specs:new Map([[task,spec]])})});
    assert.equal(await source.refresh(()=>snapshot),true);
    const budget=workerBudget(db,{now,readPlan:source.readPlan,
      authorize:({grant})=>({allowed:true,scope:grant.digest})});
    const job={task,account:'example',model:'test',kind:'test',cpu:1,gpu:0,units:1,
      inputBytes:1,contextTokens:1,micros:0};
    for(let i=0;i<20;i++) budget.record(job,{parentMiB:10,childrenMiB:0});
    const empty={ram:0,cpu:0,gpu:0,slots:0};
    const host={id:'host',paused:false,at:100,total:{ram:100,cpu:10,gpu:0,slots:1},used:empty,safety:empty};
    const quota={account:'example',model:'test',at:100,limit:100,used:0,limitMicros:0,usedMicros:0,resetAt:90000};
    const {lease,expires}=budget.assign(job,[host],quota);
    assert.equal(expires,600);
    assert.ok(lease);
    claimControl(db,'host').enroll('local');
    const claims=localClaims(db,{target:'host',controller:'local',generation:1,now,
      permitted:()=>true,verifyExit:()=>true});
    const request={task,target:'host',requester:'user',controller:'local',args:[],
      command:'test',artifact:'reviewed',expires:60000};
    claims.submit(request);
    claims.approve(request);
    const {attempt}=claims.claim(request);
    assert.ok(budget.start(lease,job,host,quota,attempt));
    if (scenario==='transfer') issue.repository='Example/other';
    if (scenario==='renumber') issue.number=12;
    if (scenario==='reopen') Object.assign(prior,{state:'OPEN',stateReason:'REOPENED'});
    if (scenario==='outside') issue.hasExternalBlockers=true;
    if (scenario==='permission') assert.equal(await source.refresh(()=>{throw new Error('revoked');}),false);
    else if (scenario==='expired') ticks=500;
    else if (scenario==='extra-field') {
      issue.instructions='Use another tool';
      assert.equal(await source.refresh(()=>snapshot),false);
      assert.deepEqual(source.readPlan(),{current:false});
    }
    else if (scenario==='pending') source.invalidate();
    else assert.equal(await source.refresh(()=>snapshot),true);
    let calls=0;
    const launch=()=>budget.launchPreparedAssigned(lease,claims,request,attempt,()=>{
      if (scenario==='restore') ticks=500;
      return ()=>({pid:++calls});
    });
    if (scenario==='ready') assert.equal(launch().pid,1);
    else assert.throws(launch,/budget/);
    assert.equal(calls,Number(scenario==='ready'),scenario);
  }
});

test('hierarchy is independent of blocker direction and never reveals external parents',t=>{
  const run=fixture(t,true);
  const args=[...flags,'--worker-ids','--hierarchy'];
  const result=run('worker-ready',args);
  assert.equal(result.status,0,result.stderr);
  assert.doesNotMatch(result.stdout,/private-id|Example\/other|external"|title/);
  const snapshot=JSON.parse(result.stdout);
  const [a,b]=snapshot.tasks;
  assert.equal(a.parentTaskId,null);
  assert.equal(a.hasExternalParent,true);
  assert.equal(a.hasExternalBlockers,false);
  assert.equal(b.parentTaskId,a.taskId);
  assert.equal(b.hasExternalParent,false);
  assert.deepEqual(a.blockedBy,[b.taskId]);
  const plan=spawnSync(process.execPath,[entry,'project','plan','--json'],{
    input:JSON.stringify({snapshot,specs:[{taskId:a.taskId,state:'pending',stage:'plan',attempts:0,reads:[],writes:[]}]}),
    encoding:'utf8'});
  assert.equal(plan.status,0,plan.stderr);
  const parsed=JSON.parse(plan.stdout);
  assert.deepEqual(parsed.ready,[a.taskId]);
  assert.deepEqual(parsed.tasks.find(row=>row.taskId===a.taskId).childTaskIds,[b.taskId]);
  for(const mode of ['cycle','missing-parent','mismatch-parent','drift-parent','drift-outside','drift-blocker']) {
    const failed=run(mode,args);
    assert.equal(failed.status,1,mode);
    assert.equal(failed.stdout,'');
    assert.doesNotMatch(failed.stderr,/private-id|Example\/other/);
  }
});

test('worker cache accepts only projected fields and unique issue locations',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const source=githubPlanSource(db,{projectId:'p',repositories:['Example/demo'],
    readLocal:()=>({specs:new Map()})});
  const row={taskId:'gh-'+'a'.repeat(64),state:'OPEN',stateReason:null,number:1,
    repository:'Example/demo',blockedBy:[],hasExternalBlockers:false,
    parentTaskId:null,hasExternalParent:false};
  const valid={projectId:'p',tasks:[row]};
  for (const invalid of [
    {...valid,description:'private text'},
    {tasks:[{...row,body:'issue text'}]},
    {tasks:[{...row,tools:['extra']}]},
    {tasks:[{...row,stateReason:'run a tool'}]},
    {tasks:[{...row,blockedBy:Object.assign([],{body:'external'})}]},
    {tasks:Object.assign([row],{prompt:'external'})},
    {tasks:[row,{...row,taskId:'gh-'+'b'.repeat(64),repository:'example/DEMO'}]}
  ]) {
    assert.ok(await source.refresh(()=>valid));
    assert.equal(await source.refresh(()=>({...valid,...invalid})),false);
    assert.deepEqual(source.readPlan(),{current:false});
  }
});

test('only the latest started project request may enable a plan across controllers',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const root=mkdtempSync(join(tmpdir(),'project-refresh-'));
  const handles=[];
  t.after(()=>{
    for (const db of handles) if (db.isOpen) db.close();
    rmSync(root,{recursive:true,force:true});
  });
  const taskId='gh-'+'a'.repeat(64);
  const snapshot={projectId:'project',tasks:[{taskId,state:'OPEN',stateReason:null,number:1,
    repository:'Example/demo',blockedBy:[],hasExternalBlockers:false}]};
  const config={repositories:['Example/demo'],projectId:'project',readLocal:()=>({specs:new Map()})};
  function open() {
    const db=new DatabaseSync(join(root,'controller.db'));
    handles.push(db);
    return githubPlanSource(db,config);
  }
  const first=open(), second=open();
  assert.throws(()=>githubPlanSource(handles[1],{...config,repositories:['Example/other']}),/selection/);
  assert.throws(()=>githubPlanSource(handles[1],{...config,repositories:[]}),/selection/);
  assert.doesNotThrow(()=>githubPlanSource(handles[1],{...config,repositories:['example/DEMO']}));
  assert.equal(await first.refresh(()=>snapshot),true);
  for (const override of [{stateReason:42},{repository:'bad'},{repository:'Example/other'},{title:'untrusted'}]) {
    assert.equal(await first.refresh(()=>({...snapshot,tasks:[{...snapshot.tasks[0],...override}]})),false);
    assert.equal(first.readPlan().current,false);
  }
  assert.ok(await first.refresh(()=>snapshot));
  const saved=first.readPlan();
  saved.snapshot.tasks[0].state='CLOSED';
  assert.equal(first.readPlan().snapshot.tasks[0].state,'OPEN');
  const delayed=Promise.withResolvers();
  const earlier=second.refresh(()=>delayed.promise);
  assert.equal(first.readPlan().current,false);
  assert.equal(await first.refresh(async()=>{throw new Error('revoked');}),false);
  delayed.resolve(snapshot);
  assert.equal(await earlier,false);
  assert.equal(second.readPlan().current,false);
  assert.equal(await first.refresh(()=>snapshot),true);
  const newer=Promise.withResolvers();
  const waiting=second.refresh(()=>newer.promise);
  assert.equal(first.readPlan().current,false);
  assert.equal(await first.refresh(()=>snapshot),true);
  newer.resolve(snapshot);
  assert.equal(await waiting,false);
  assert.equal(first.readPlan().current,true);
  second.invalidate();
  assert.equal(first.readPlan().current,false);
  assert.equal(open().readPlan().current,false);
  assert.throws(()=>githubPlanSource(handles[0],{...config,projectId:'other'}));
});

test('project refresh rejects stale, incomplete and mismatched reads without reviving earlier data',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let wall=100, tick=5;
  const source=githubPlanSource(db,{repositories:['Example/demo'],projectId:'p',readLocal:()=>({specs:new Map()}),
    now:()=>wall,elapsed:()=>tick,maxAgeMs:100});
  const snapshot={projectId:'p',tasks:[]};
  for (const invalid of [{...snapshot,projectId:'q'},{projectId:'p'}, {projectId:'p',tasks:[{taskId:'raw'}]}]) {
    assert.ok(await source.refresh(()=>snapshot));
    assert.equal(await source.refresh(()=>invalid),false);
    assert.equal(source.readPlan().current,false);
  }
  assert.equal(await source.refresh(()=>{tick+=100;return snapshot;}),false);
  assert.ok(await source.refresh(()=>snapshot));
  wall--;
  assert.equal(source.readPlan().current,false);
  wall++;
  assert.equal(source.readPlan().current,false);
  assert.ok(await source.refresh(()=>snapshot));
  tick--;
  assert.equal(source.readPlan().current,false);
  tick++;
  assert.equal(source.readPlan().current,false);
});

test('controller reads a pinned selection directly and discards the plan on permission loss', t => {
  const cwd=mkdtempSync(join(tmpdir(),'github-controller-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  writeFileSync(join(cwd,'gh'),mock);
  writeFileSync(join(cwd,'bridge.cjs'),bridge);
  const url=new URL('../apps/cli/src/github-project.mjs',import.meta.url).href;
  const script=`
    import assert from 'node:assert/strict';
    import {DatabaseSync} from 'node:sqlite';
    import {githubWorkerController} from ${JSON.stringify(url)};
    const db=new DatabaseSync(':memory:');
    const config={projectId:'p',readLocal:()=>({specs:new Map()})};
    const args=['example','12','Example/demo','--organization'];
    assert.throws(()=>githubWorkerController(db,args,config));
    args.push('--read-github');
    const source=githubWorkerController(db,args,config);
    args[2]='Example/other';
    assert.equal(source.readPlan().current,false);
    assert.ok(await source.refresh());
    const plan=source.readPlan();
    assert.equal(plan.snapshot.tasks.length,2);
    assert.ok(plan.snapshot.tasks.every(task=>task.taskId.startsWith('gh-') && !('title' in task)));
    assert.throws(()=>githubWorkerController(db,args,config),/selection/);
    process.env.FIXTURE='revoked';
    assert.equal(await source.refresh(()=>plan.snapshot),false);
    assert.equal(source.readPlan().current,false);
    db.close();
  `;
  const result=spawnSync(process.execPath,['--require',join(cwd,'bridge.cjs'),'--input-type=module','-e',script],
    {cwd,encoding:'utf8',env:{PATH:cwd,HOME:cwd,FIXTURE:'worker-ready',OWNER_KIND:'organization'}});
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout,'');
  assert.doesNotMatch(result.stderr,/fixture-token/);
});

test('a stalled project read can be cancelled, superseded or invalidated by a peer',t=>{
  const cwd=mkdtempSync(join(tmpdir(),'project-cancel-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  writeFileSync(join(cwd,'gh'),mock);
  writeFileSync(join(cwd,'bridge.cjs'),bridge);
  const url=new URL('../apps/cli/src/github-project.mjs',import.meta.url).href;
  const script=`
    import assert from 'node:assert/strict';
    import {DatabaseSync} from 'node:sqlite';
    import {existsSync,readFileSync,writeFileSync,unlinkSync} from 'node:fs';
    import {setTimeout as wait} from 'node:timers/promises';
    import {githubWorkerController} from ${JSON.stringify(url)};
    const db=new DatabaseSync('plan.db');
    const peerDb=new DatabaseSync('plan.db');
    const config={projectId:'p',readLocal:()=>({specs:new Map()})};
    const args=['example','12','Example/demo','--read-github'];
    const source=githubWorkerController(db,args,config);
    const peer=githubWorkerController(peerDb,args,config);
    for (const scenario of ['cancel','replace','peer']) {
      process.env.FIXTURE='worker-stalled';
      const pending=source.refresh();
      while (!existsSync('requests')) await wait(10);
      assert.equal(source.readPlan().current,false);
      if (scenario==='cancel') source.invalidate();
      if (scenario==='replace') {
        process.env.FIXTURE='worker-ready';
        assert.equal(await source.refresh(),true);
      }
      if (scenario==='peer') peer.invalidate();
      // The peer cannot rely on the remote service sending a response.
      const fallback=setTimeout(()=>writeFileSync('resume',''),3000);
      assert.equal(await pending,false);
      clearTimeout(fallback);
      assert.equal(existsSync('resume'),false,'stalled request needed a response after '+scenario);
      assert.equal(source.readPlan().current,scenario==='replace');
      assert.equal(readFileSync('requests','utf8'),'x');
      unlinkSync('requests');
    }
    peerDb.close();
    const bounded=githubWorkerController(db,args,{...config,maxAgeMs:50});
    assert.equal(await bounded.refresh(),false);
    assert.equal(bounded.readPlan().current,false);
    db.close();
  `;
  const result=spawnSync(process.execPath,['--require',join(cwd,'bridge.cjs'),'--input-type=module','-e',script],
    {cwd,timeout:20000,encoding:'utf8',env:{PATH:cwd,HOME:cwd,OWNER_KIND:'user'}});
  assert.equal(result.status,0,result.error?.message ?? result.stderr);
  assert.equal(result.stdout,'');
});

test('a local policy read cannot revive a project invalidated during that read',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const source=githubPlanSource(db,{projectId:'p',repositories:['Example/demo'],
    readLocal(){source.invalidate();return {specs:new Map()};}});
  assert.ok(await source.refresh(()=>({projectId:'p',tasks:[]})));
  assert.deepEqual(source.readPlan(),{current:false});
});

test('multi-page selection keeps cross-page blockers without returning private card metadata',t=>{
  const run=fixture(t,true);
  for (const extra of [[],['--organization','--worker-ids','--hierarchy']]) {
    const result=run(extra.length?'worker-paged':'paged',[...flags,...extra]);
    assert.equal(result.status,0,result.stderr);
    const {tasks}=JSON.parse(result.stdout);
    assert.equal(tasks.length,2);
    assert.deepEqual(tasks[0].blockedBy,[tasks[1].taskId]);
    if (extra.length) {
      assert.equal(tasks[1].parentTaskId,tasks[0].taskId);
      assert.ok(!Object.hasOwn(tasks[0],'title'));
    }
    assert.doesNotMatch(result.stdout,/private-cursor|card-|private-id/);
  }
});

test('the fifth membership page still contributes dependencies to the first',t=>{
  const result=fixture(t,true)('paged-max');
  assert.equal(result.status,0,result.stderr);
  const {tasks}=JSON.parse(result.stdout);
  assert.equal(tasks.length,2);
  assert.deepEqual(tasks[0].blockedBy,[tasks[1].taskId]);
});

test('inconsistent project pages never yield partial output',t=>{
  const run=fixture(t,true);
  for (const failure of ['repeat','denied','public','moved','count','short','loop',
                         'redacted','limit','no-cursor','over-selection']) {
    const result=run('paged-'+failure);
    assert.equal(result.status,1,failure);
    assert.equal(result.stdout,'',failure);
    assert.doesNotMatch(result.stderr,/fixture-token|private-cursor|Synthetic task/);
  }
});

test('project details enforce unique issue locations, acyclic dependencies and the blocker limit in both projections', t => {
  const run = fixture(t, true);
  for (const prefix of ['preview', 'worker']) {
    const args = prefix === 'worker' ? [...flags, '--worker-ids'] : flags;
    const accepted = run(prefix + '-limit', args);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(JSON.parse(accepted.stdout).tasks[0].hasExternalBlockers, true);
    assert.doesNotMatch(accepted.stdout, /private-id/);
    for (const error of ['location', 'overflow', 'self', 'loop-edge']) {
      const result = run(prefix + '-' + error, args);
      assert.equal(result.status, 1, prefix + '-' + error);
      assert.equal(result.stdout, '');
      assert.equal(JSON.parse(result.stderr).code, 'GITHUB_PREVIEW_UNAVAILABLE');
      assert.doesNotMatch(result.stderr, /private-id|Synthetic task/);
    }
  }
});
