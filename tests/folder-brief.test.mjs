import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,linkSync,symlinkSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {ProjectRegistry} from '../packages/runtime/src/projects.mjs';

async function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'folder-brief-'));
  const state=join(root,'state'),repo=join(root,'repo');
  execFileSync('git',['init','-q','-b','main',repo],{env:{...process.env,
    GIT_CONFIG_GLOBAL:join(root,'empty'),GIT_CONFIG_NOSYSTEM:'1'}});
  const registry=new ProjectRegistry(state);
  t.after(()=>{registry.close();rmSync(root,{recursive:true,force:true});});
  const {id}=await registry.addProject(repo);
  await registry.bindCheckout(id,randomUUID());
  mkdirSync(join(repo,'src','feature'),{recursive:true});
  const create=async title=>(await registry.projectTasks(id,'create',[title])).taskId;
  const record=(task,files,decision)=>registry.projectTasks(id,'record',[task,{
    eventId:randomUUID(),status:'completed',goal:'fixture',decision,rationale:'fixture',
    files,verification:{command:'PRIVATE_COMMAND',result:'pass'},unresolved:[],
    next:['review changes'],commit:'a'.repeat(40),changes:'clean'}]);
  return {repo,root,create,record,
    here:(cwd,args=[],input)=>spawnSync(process.execPath,[resolve('apps/cli/src/main.mjs'),'project','brief',id,
      '--here','--state-dir',state,'--json',...args],{cwd,input,encoding:'utf8',timeout:12000}),
    open:(folder,selection)=>registry.folderBrief(id,folder,selection),brief:folder=>registry.folderBrief(id,folder),
    cli:(folder,args=[],input)=>execFileSync(process.execPath,['apps/cli/src/main.mjs','project','brief',id,
      folder,'--state-dir',state,'--json',...args],{input,stdio:'pipe',encoding:'utf8',timeout:12000})};
}

test('opening a handoff requires a current folder match and omits unrelated paths and commands',async t=>{
  const {create,record,open}=await fixture(t);
  const taskId=await create('Feature');
  const {eventId}=await record(taskId,['src/feature/a','PRIVATE_OTHER'],'first');
  const selection={taskId,eventId};
  const detail=await open('src/feature',selection);
  assert.deepEqual(detail.files,['src/feature/a']);
  assert.equal(detail.rationale,'fixture');
  assert.ok(!JSON.stringify(detail).includes('PRIVATE'));
  await assert.rejects(open('src/feature',{...selection,taskId:randomUUID()}),/Refresh/);
  const other=await record(taskId,['other'],'second');
  await assert.rejects(open('src/feature',{taskId,eventId:other.eventId}),/Refresh/);
  assert.equal((await open('src/feature',selection)).newer,true);
  await record(taskId,['src/feature/b'],'third');
  await assert.rejects(open('src/feature',selection),/Refresh/);
});

test('folder history follows only the ancestor chain and flags newer work elsewhere',async t=>{
  const {repo,create,record,brief,cli}=await fixture(t);
  writeFileSync(join(repo,'AGENTS.md'),'PRIVATE_GUIDE');
  writeFileSync(join(repo,'src','CLAUDE.md'),'PRIVATE_GUIDE');
  const task=await create('Feature');
  await record(task,['src/feature/a.ts'],'older');
  const evt=await record(task,['src/feature/b.ts'],'relevant');
  await record(task,['src/feature-old/c.ts'],'PRIVATE_OTHER');
  await record(await create('PRIVATE_TITLE'),['src/other.ts'],'PRIVATE_OTHER');
  const result=await brief('src/feature');
  assert.deepEqual(result.tree,[{folder:'.',guides:['AGENTS.md']},{folder:'src',guides:['CLAUDE.md']},
    {folder:'src/feature',guides:[]}]);
  assert.equal(result.entries.length,1);
  assert.equal(result.entries[0].decision,'relevant');
  assert.equal(result.entries[0].eventId,evt.eventId);
  assert.equal(result.entries[0].newer,true);
  assert.equal(result.entries[0].hiddenSteps,1);
  assert.deepEqual(result.entries[0].next,[]);
  const output=cli('src/feature');
  assert.ok(!output.includes('PRIVATE') && !output.includes(repo));
  assert.deepEqual(JSON.parse(output),result);
  assert.equal((await brief('.')).entries.length,2);
});

test('folder preview rejects navigation, linked files, nested checkouts and directory aliases',async t=>{
  const {repo,root,brief}=await fixture(t);
  for (const path of ['','..','../src','src//feature','.git','src/.GIT','src/../src','src\\feature',
    'src:other','/src','C:/src', 'missing']) await assert.rejects(brief(path));
  symlinkSync(join(repo,'src'),join(repo,'alias'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(brief('alias'));
  writeFileSync(join(repo,'src','feature','.git'),'untrusted');
  await assert.rejects(brief('src/feature'));
  writeFileSync(join(root,'outside'),'PRIVATE');
  linkSync(join(root,'outside'),join(repo,'src','AGENTS.md'));
  await assert.rejects(brief('src'));
});

test('overview is bounded and ordered by latest matching handoff, not task creation',async t=>{
  const {create,record,brief}=await fixture(t);
  const first=await create('first');
  for (let n=0;n<11;n++) await record(await create('task '+n),['src/x'],String(n));
  await record(first,['src/latest'],'last');
  const result=await brief('src');
  assert.equal(result.more,true);
  assert.equal(result.entries.length,10);
  assert.equal(result.entries[0].taskId,first);
  assert.equal(result.entries.at(-1).decision,'2');
});

test('guidance rejects a shared file in any two scopes but allows identical content',async t=>{
  const {root,repo}=await fixture(t);
  const target=join(repo,'src','feature');
  const global=join(root,'global.md'),area=join(root,'AGENTS.md');
  const checkout=join(repo,'CLAUDE.md'),module=join(target,'AGENTS.md');
  for (const file of [global,area,join(repo,'AGENTS.md'),checkout,module])
    writeFileSync(file,'PRIVATE_INSTRUCTION');
  const run=(file,base,...flags)=>spawnSync(process.execPath,
    ['apps/cli/src/main.mjs','project','guidance',target,file,base,...flags,'--json'],
    {encoding:'utf8',timeout:12000});
  assert.equal(JSON.parse(run(global,root).stdout).guides.length,5);
  for (const [file,base,first,second] of [[area,root,'global','area'],[checkout,root,'global','checkout'],
    [module,root,'global','module'],[global,repo,'area','checkout']]) {
    const preview=run(file,base);
    assert.equal(preview.status,2);
    assert.doesNotMatch(preview.stdout+preview.stderr,/PRIVATE_|AGENTS.md|CLAUDE.md/);
    const report=JSON.parse(run(file,base,'--diagnose').stdout);
    assert.equal(report.complete,false);
    assert.deepEqual(report.guides,[]);
    assert.deepEqual(report.layers.filter(x=>x.status==='duplicate-path').map(x=>[x.firstScope,x.scope]),
      [[first,second]]);
  }
});

test('guidance diagnosis reports each layer without loading instructions or selecting a partial chain',async t=>{
  const {root,repo}=await fixture(t);
  const target=join(repo,'src','feature');
  const global=join(root,'global.md');
  const run=(file=global,...other)=>JSON.parse(execFileSync(process.execPath,
    ['apps/cli/src/main.mjs','project','guidance',target,file,root,...other,'--diagnose','--json'],
    {encoding:'utf8',timeout:12000}));
  writeFileSync(join(repo,'src','CLAUDE.md'),'PRIVATE_MODULE');
  const start=run();
  assert.equal(start.complete,false);
  assert.deepEqual(start.guides,[]);
  assert.deepEqual(start.layers.map(x=>[x.scope,x.status]),[
    ['global','missing'],['area','missing'],['checkout','missing'],['checkout','missing'],
    ['module','optional-absent'],['module','present'],
    ['module','optional-absent'],['module','optional-absent']
  ]);
  for (const file of [global,join(root,'AGENTS.md'),join(repo,'AGENTS.md'),join(repo,'CLAUDE.md')])
    writeFileSync(file,'PRIVATE_INSTRUCTION');
  for (const [area,problem] of [[global,'area-not-directory'],[join(root,'missing'),'area-missing']]) {
    assert.deepEqual(run(global,area),{complete:false,problem,guides:[],layers:[]});
    const {locateGuidance}=await import('../packages/runtime/src/guidance.mjs');
    await assert.rejects(locateGuidance(target,global,[root,area]),/area directory/);
  }
  const ready=run();
  assert.equal(ready.complete,true);
  assert.deepEqual(ready.guides.map(g=>g.scope),['global','area','checkout','checkout','module']);
  assert.doesNotMatch(JSON.stringify(ready),/PRIVATE_/);
  const shared=run(join(root,'AGENTS.md'));
  assert.equal(shared.layers[1].status,'duplicate-path');
  assert.deepEqual(shared.guides,[]);
  assert.deepEqual(run(global,target),{complete:false,problem:'area-conflict',guides:[],layers:[]});
  linkSync(global,join(target,'AGENTS.md'));
  const linked=run();
  assert.equal(linked.complete,false);
  assert.deepEqual(linked.layers.filter(l=>l.status==='unsafe').map(l=>l.scope),['global','module']);
  const {locateGuidance}=await import('../packages/runtime/src/guidance.mjs');
  await assert.rejects(locateGuidance(target,global,[root]),/regular files/);
});

test('CLI opens only a selected current folder handoff and rejects a stale preview',async t=>{
  const {cli,create,record}=await fixture(t);
  const taskId=await create('Feature');
  const {eventId}=await record(taskId,['src/feature/a','PRIVATE_OTHER'],'first');
  const folder='src/feature';
  const review=()=>JSON.parse(cli(folder,['--review']));
  const snapshot=review();
  const choice={folder,taskId,eventId,stamp:snapshot.stamp};
  const show=value=>cli(folder,['--open'],JSON.stringify(value));
  const result=JSON.parse(show(choice));
  assert.equal(result.check,'pass');
  assert.deepEqual(result.files,['src/feature/a']);
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
  for (const selection of [null,{...choice,folder:'.'},{...choice,stamp:''},
    {...choice,taskId:randomUUID()},{...choice,eventId:randomUUID()},{...choice,extra:true}])
    assert.throws(()=>show(selection),err=>err.status===2 && !err.stderr.includes('PRIVATE'));
  await record(taskId,['other'],'second');
  assert.throws(()=>show(choice),err=>err.status===2 && err.stderr.includes('Refresh'));
  assert.equal(JSON.parse(show({...choice,stamp:review().stamp})).newer,true);
  await record(taskId,['src/feature/b'],'third');
  assert.throws(()=>show({...choice,stamp:review().stamp}),err=>err.status===2);
});

test('folder review tracks guide metadata only along the selected ancestry',async t=>{
  const {cli,repo,create,record}=await fixture(t);
  const folder='src/feature';
  const taskId=await create('Example');
  const {eventId}=await record(taskId,['src/feature/a'],'handoff');
  const review=()=>JSON.parse(cli(folder,['--review']));
  const show=stamp=>cli(folder,['--open'],JSON.stringify({folder,taskId,eventId,stamp}));
  const rootGuide=join(repo,'AGENTS.md'),moduleGuide=join(repo,'src','CLAUDE.md');
  let current=review();
  for (const change of [()=>writeFileSync(rootGuide,'PRIVATE_GLOBAL'),
      ()=>writeFileSync(moduleGuide,'PRIVATE_MODULE'),
      ()=>writeFileSync(moduleGuide,'PRIVATE_MODULE_UPDATED'),
      ()=>rmSync(rootGuide)]) {
    change();
    assert.throws(()=>show(current.stamp),err=>err.status===2 && err.stderr.includes('Refresh'));
    const next=review();
    assert.notEqual(next.stamp,current.stamp);
    assert.ok(!JSON.stringify(next).includes('PRIVATE'));
    current=next;
  }
  mkdirSync(join(repo,'sibling'));
  writeFileSync(join(repo,'sibling','AGENTS.md'),'PRIVATE_SIBLING');
  assert.equal(JSON.parse(show(current.stamp)).decision,'handoff');
});

test('brief --here reviews the physical current folder and rechecks it when opening',async t=>{
  const {repo,root,create,record,here,cli}=await fixture(t);
  const nested=join(repo,'src','feature');
  writeFileSync(join(repo,'AGENTS.md'),'PRIVATE_GUIDE');
  const taskId=await create('Feature');
  const {eventId}=await record(taskId,['src/feature/a.ts','elsewhere/b.ts'],'decision');
  await record(await create('PRIVATE_TITLE'),['src/sibling.ts'],'unrelated');
  const review=here(nested,['--review']);
  assert.equal(review.status,0,review.stderr);
  const {folder,stamp}=JSON.parse(review.stdout);
  assert.equal(folder,'src/feature');
  assert.doesNotMatch(review.stdout,/PRIVATE|elsewhere/);
  assert.deepEqual(JSON.parse(here(repo).stdout),JSON.parse(cli('.')));
  const input=JSON.stringify({taskId,eventId,folder,stamp});
  const detail=here(nested,['--open'],input);
  assert.equal(detail.status,0,detail.stderr);
  assert.deepEqual(JSON.parse(detail.stdout).files,['src/feature/a.ts']);
  // On a case-sensitive volume a different checkout may differ only in case.
  const alternate=join(root,'REPO');
  let distinct=true;
  try { mkdirSync(alternate); }
  catch (error) { if (error.code!=='EEXIST') throw error; distinct=false; }
  if (distinct) {
    const denied=here(alternate);
    assert.equal(denied.status,2);
    assert.equal(denied.stdout,'');
  }
  const sibling=repo+'-other';
  mkdirSync(sibling);
  for(const result of [here(root),here(sibling),here(repo,['--open'],input),here(nested,['.']),here(repo,['--here'])]){
    assert.equal(result.status,2);
    assert.equal(JSON.parse(result.stderr).code,'INVALID_ARGUMENT');
    assert.equal(result.stdout,'');
    assert.doesNotMatch(result.stderr,/PRIVATE|folder-brief-|decision/);
  }
  writeFileSync(join(nested,'CLAUDE.md'),'PRIVATE_NEW');
  assert.equal(here(nested,['--open'],input).status,2);
  mkdirSync(join(nested,'.git'));
  assert.equal(here(nested).status,2);
});
