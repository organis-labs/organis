import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../packages/runtime/src/store.mjs';
import {searchSessions} from '../packages/runtime/src/session-directory.mjs';

const binding={realmId:'lab',logicalProjectId:'project',hostId:'local',registrationId:'reg',checkoutId:'one'};
const session={...binding,provider:'codex',sessionId:'example',title:'first',summary:'hidden 한국어',updatedAt:1,deleted:false};

test('explicit directory ranks exact and prefix IDs before newer literal matches',()=>{
  const entries=[session,{...session,sessionId:'example-2',updatedAt:2},
    {...session,sessionId:'other',title:'EXAMPLE _%',updatedAt:3}];
  const hits=query=>searchSessions(binding,entries,{query}).map(x=>x.sessionId);
  assert.deepEqual(hits('Example'),['example','example-2','other']);
  assert.deepEqual(hits('amp'),['other','example-2','example']);
  assert.deepEqual(hits('_%'),['other']);
  assert.deepEqual(hits('한국어'.normalize('NFD')),['other','example-2','example']);
  assert.deepEqual(hits('unknown'),[]);
  assert.deepEqual(hits(''),['other','example-2','example']);
  assert.doesNotMatch(JSON.stringify(searchSessions(binding,entries,{query:'hidden'})),/hidden|summary/);
});

test('directory requires a current scoped record and never returns deleted entries',()=>{
  for(const key of Object.keys(binding)) {
    assert.deepEqual(searchSessions(binding,[{...session,[key]:'elsewhere'}],{query:''}),[]);
  }
  assert.deepEqual(searchSessions(binding,[{...session,deleted:true}],{query:''}),[]);
  assert.throws(()=>searchSessions(binding,[session,{...session,deleted:true}],{query:''}));
  for(const input of [null,{query:'q',limit:201},{query:'q',realmId:'other'},{query:'x'.repeat(257)}])
    assert.throws(()=>searchSessions(binding,[],input));
});

test('CLI searches beyond recent history without returning prompts or old checkout sessions',t=>{
  const base=mkdtempSync(join(tmpdir(),'directory-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const state=join(base,'state'),folder=join(base,'checkout');
  mkdirSync(folder);
  const cli=(args,input)=>JSON.parse(execFileSync(process.execPath,
    ['apps/cli/src/main.mjs','project',...args,'--state-dir',state,'--json'],
    {input:JSON.stringify(input),encoding:'utf8'}));
  const id=cli(['add',folder]).project.id;
  const link=cli(['new-project',id,randomUUID()]);
  const taskId=cli(['new-task',id,'검색 테스트']).taskId;
  const find=(query,limit=100)=>cli(['sessions',id],{query,limit});
  assert.deepEqual(find(''),[]);
  const store=new Store(state);
  try {
    store.tx(()=>{
      function add(i,threadId,scope) {
        const runId=randomUUID(),stamp=new Date(1700000000000+i).toISOString();
        store.run("INSERT INTO runs(id,task_id,mode,updated_at,created_at) VALUES (?,?,'codex-read-only',?,?)",
          runId,taskId,stamp,stamp);
        store.addEvent(runId,'run_created',{binding:{...scope,taskId},prompt:'hidden prompt'});
        store.addEvent(runId,'codex_turn_started',{threadId});
      }
      for(let i=0;i<65;i++) add(i,'record-'+i,link);
      add(66,'record-64',link);
      add(67,'private',{...link,checkoutId:randomUUID()});
    });
  } finally { store.close(); }
  assert.equal(find('검색').length,65);
  assert.equal(find('record-0')[0].resumable,false);
  assert.deepEqual(find('record-6',2).map(x=>x.sessionId),['record-6','record-64']);
  assert.deepEqual(find('hidden'),[]);
  assert.deepEqual(find('private'),[]);
  cli(['unlink-checkout',id,link.checkoutId]);
  cli(['link-checkout',id,link.realmId,link.logicalProjectId]);
  assert.deepEqual(find(''),[]);
});

import {ProjectRegistry} from '../packages/runtime/src/projects.mjs';

test('withdrawals survive registry restart, replay and checkout replacement without hiding unrelated runs',async t=>{
  const base=mkdtempSync(join(tmpdir(),'withdraw-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const state=join(base,'state'),folder=join(base,'checkout');
  mkdirSync(folder);
  execFileSync('git',['init','-q',folder]);
  execFileSync('git',['-C',folder,'-c','user.name=Test','-c','user.email=test@example.invalid',
    '-c','commit.gpgsign=false','commit','--allow-empty','-qm','fixture']);
  const cli=(args,input={})=>JSON.parse(execFileSync(process.execPath,
    ['apps/cli/src/main.mjs','project',...args,'--state-dir',state,'--json'],
    {input:JSON.stringify(input),encoding:'utf8'}));
  const id=cli(['add',folder]).project.id;
  const link=cli(['new-project',id,randomUUID()]);
  const task=cli(['new-task',id,'test']).taskId;
  const sessions=()=>cli(['sessions',id],{query:''}).map(row=>row.sessionId);
  function run(scope,threadId,taskId=task) {
    const store=new Store(state);
    try {
      const runId=randomUUID(),stamp=new Date().toISOString();
      store.tx(()=>{
        store.run("INSERT INTO runs(id,task_id,mode,updated_at,created_at) VALUES (?,?,'codex-read-only',?,?)",
          runId,taskId,stamp,stamp);
        store.addEvent(runId,'run_created',{binding:{...scope,taskId}});
        store.addEvent(runId,'codex_turn_started',{threadId});
      });
    } finally {store.close();}
  }
  run(link,'withdraw-me');
  run(link,'keep');
  const row={...link,provider:'codex',sessionId:'withdraw-me',deleted:true};
  function apply(...rows) {
    const registry=new ProjectRegistry(state);
    try { return registry.applySessionWithdrawals(id,rows); } finally { registry.close(); }
  }
  for(const key of Object.keys(link)) assert.throws(()=>apply(row,{...row,[key]:randomUUID()}));
  assert.throws(()=>apply(row,{...row,deleted:false}));
  assert.throws(()=>apply({...row,summary:'private'}));
  assert.deepEqual(apply({...row,provider:'other'}),{applied:1});
  assert.deepEqual(sessions().sort(),['keep','withdraw-me']);
  assert.deepEqual(apply(row,row),{applied:1});
  assert.deepEqual(apply(row),{applied:0});
  run(link,'withdraw-me');
  assert.deepEqual(sessions(),['keep']);
  const runs=cli(['history',id]).history.runs;
  assert.equal(runs.length,3);
  assert.deepEqual(runs.map(r=>r.session?.sessionId).filter(Boolean),['keep']);
  cli(['unlink-checkout',id,link.checkoutId]);
  const relink=cli(['link-checkout',id,link.realmId,link.logicalProjectId]);
  assert.throws(()=>apply(row));
  run(relink,'withdraw-me');
  assert.deepEqual(sessions(),[]);
  cli(['unlink-checkout',id,relink.checkoutId]);
  const other=cli(['new-project',id,link.realmId]);
  run(other,'withdraw-me',cli(['new-task',id,'other']).taskId);
  assert.deepEqual(sessions(),['withdraw-me']);
});
