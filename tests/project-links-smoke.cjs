// Use only a temporary Electron profile, a synthetic registry and a local Git repository.
const {app,BrowserWindow} = require('electron');
const {execFileSync} = require('node:child_process');
const {mkdtempSync,rmSync,mkdirSync,writeFileSync} = require('node:fs');
const {randomUUID} = require('node:crypto');
const {tmpdir} = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const parentDir = process.env.ORGANIS_SMOKE_PARENT;
const root = mkdtempSync(path.join(parentDir || tmpdir(),'organis-history-smoke-'));
app.setPath('userData',path.join(root,'profile'));
if (!parentDir) app.on('quit',()=>rmSync(root,{recursive:true,force:true}));
app.whenReady().then(async()=>{
  const {ProjectRegistry} = await import('../packages/runtime/src/projects.mjs');
  const workspace = path.join(root,'repo'), stateDir = path.join(root,'state');
  mkdirSync(workspace);
  execFileSync('git',['init','-q','-b','main',workspace],{env:{...process.env,
    GIT_CONFIG_GLOBAL:path.join(root,'empty'),GIT_CONFIG_NOSYSTEM:'1'}});
  const registry = new ProjectRegistry(stateDir);
  app.prependOnceListener('quit',()=>registry.close());
  const {id} = await registry.addProject(workspace);
  const binding=await registry.bindCheckout(id,randomUUID());
  const {alertOutbox}=await import('../packages/runtime/src/alerts.mjs');
  const {DatabaseSync}=require('node:sqlite');
  const alertDb=new DatabaseSync(path.join(stateDir,'projects.sqlite'));
  try {
    const outbox=alertOutbox(alertDb,{...binding,deviceId:binding.hostId,authorize:()=>true});
    const ids={runId:randomUUID(),attemptId:randomUUID()};
    outbox.watch(ids,Date.now()+60000);
    outbox.ingest({...ids,sequence:1,state:'action_required'});
  } finally { alertDb.close(); }
  const parent=await registry.projectTasks(id,'create',['Synthetic task']);
  mkdirSync(path.join(workspace,'src'));
  writeFileSync(path.join(workspace,'AGENTS.md'),'PRIVATE_GUIDE');
  writeFileSync(path.join(workspace,'src','CLAUDE.md'),'PRIVATE_GUIDE');
  await registry.projectTasks(id,'record',[parent.taskId,{eventId:randomUUID(),status:'reassigned',
    goal:'Earlier goal',decision:'Postpone <b>fixture</b>',rationale:'Earlier reason',files:['old.ts'],
    assignee:'Reviewer',verification:{command:'PRIVATE_COMMAND',result:'fail'},unresolved:['Check again'],next:[],
    commit:'b'.repeat(40),changes:'clean'}]);
  for (let n=0;n<40;n++) {
    await registry.projectTasks(id,'record',[parent.taskId,{eventId:randomUUID(),status:'interrupted',
      goal:'Attempt '+n,decision:'Repeat check',rationale:'Same decision',files:['old.ts'],
      verification:{command:'PRIVATE_COMMAND',result:'not-run'},unresolved:[],next:[],
      commit:'b'.repeat(40),changes:'clean'}]);
  }
  await registry.projectTasks(id,'record',[parent.taskId,{eventId:randomUUID(),status:'completed',
    goal:'Synthetic',decision:'Check <b>fixture</b>',rationale:'Synthetic reason',files:['src/example.ts'],
    verification:{command:'PRIVATE_COMMAND',result:'pass'},unresolved:['Await approval'],next:['Verify handoff'],
    commit:'a'.repeat(40),changes:'clean'}]);
  const child=await registry.projectTasks(id,'create',['Synthetic review']);
  await registry.projectTasks(id,'link',[parent.taskId,child.taskId,'parent']);
  await registry.realmDevices(id,'register',['builder','execution-only','Synthetic device']);
  await registry.realmDevices(id,'pair',['builder']);
  const permissions=new AbortController();
  const reporter=await registry.deviceReporter(id,{deviceId:'builder',generation:1,
    authorize:scope=>scope.operation==='report' && scope.deviceId==='builder',signal:permissions.signal});
  await reporter.report({sequence:1,connected:true,version:'test-build',tools:['FixtureCompiler'],
    permissionReady:true,privateNote:'OMIT_THIS_FIELD'});
  const task={deviceId:'builder',generation:1,taskId:parent.taskId};
  await registry.recordDeviceTask(id,{...task,state:'queued'});
  for(const status of ['queued','running','awaiting_approval']) {
    await registry.recordDeviceTask(id,{...task,taskId:child.taskId,parentTaskId:parent.taskId,state:status});
  }

  const {Store}=await import('../packages/runtime/src/store.mjs');
  const store=new Store(stateDir);
  try {
    store.tx(()=>{
      const stamp=new Date().toISOString();
      store.run("INSERT INTO runs(id,task_id,mode,updated_at,created_at,state) VALUES (?,?,'codex-read-only',?,?,'completed')",
        'example',parent.taskId,stamp,stamp);
      store.addEvent('example','run_created',{binding:{...binding,taskId:parent.taskId},prompt:'PRIVATE_REQUEST'});
      store.db.exec('CREATE TABLE codex_local_session(run TEXT PRIMARY KEY REFERENCES runs(id),accountCheck TEXT NOT NULL) STRICT');
      store.run('INSERT INTO codex_local_session VALUES(?,?)','example','PRIVATE_CHECK');
      store.addEvent('example','codex_turn_started',{threadId:'sample-<b>thread</b>',turnId:'PRIVATE_TURN',savedLocally:true});
      // The parent session is still the latest for its task, outside the recent page.
      for (let n=0;n<50;n++) {
        const run='other-'+n;
        store.run("INSERT INTO runs(id,task_id,mode,state) VALUES (?,?,'codex-read-only','completed')",
          run,child.taskId);
        store.addEvent(run,'run_created',{binding:{...binding,taskId:child.taskId}});
      }
    });
  } finally {store.close();}
  const desktop = path.resolve(__dirname,'../apps/desktop');
  const win = new BrowserWindow({show:false,width:1100,height:850,webPreferences:{
    preload:path.join(desktop,'preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false}});
  const powerMonitor=new (require('node:events').EventEmitter)();
  require('../apps/desktop/projects.cjs').registerProjectHandlers({powerMonitor,
    app,stateDir,getWindow:()=>win,trustedSender:event=>event.sender===win.webContents
  });
  // Exercise only the real projects renderer. The rest of the application
  // has separate IPC owners and should never query providers during this test.
  win.webContents.session.webRequest.onBeforeRequest((details,done)=>{
    const url = new URL(details.url);
    done({cancel:url.protocol !== 'file:' ||
      (details.resourceType === 'script' && !url.pathname.endsWith('/projects.js'))});
  });
  await win.loadFile(path.join(desktop,'index.html'));
  const result = await win.webContents.executeJavaScript(`(async()=>{
    const el = id=>document.getElementById(id);
    async function until(fn) {
      for (let n=0;n<100;n++) {
        if (fn()) return;
        await new Promise(resolve=>setTimeout(resolve,30));
      }
      throw new Error('Expected panel did not render');
    }
    el('workspace').querySelector('summary').click();
    if (!el('workspace').open) throw new Error('Project tools did not open');
    const select = el('saved-project');
    await until(()=>select.options.length===2 && !select.disabled);
    select.selectedIndex=1;
    select.dispatchEvent(new Event('change'));
    await until(()=>!el('view-task').disabled && !el('view-devices').disabled);
    const folder=el('brief-path'), brief=el('brief-details');
    folder.value='src';
    el('view-brief').click();
    await until(()=>!brief.hidden);
    for (const text of ['AGENTS.md','CLAUDE.md','Check <b>fixture</b>','Unresolved items · 1','Hidden steps · 1']) {
      if (!brief.textContent.includes(text)) throw new Error('Missing folder detail');
    }
    if (brief.querySelector('b') || brief.textContent.includes('PRIVATE_')) throw new Error('Unexpected preview content');
    const folderPreview=await window.organisProjects.brief(select.value,'src');
    const selected=folderPreview.entries[0];
    let refused=false;
    try {
      await window.organisProjects.folderEvidence(select.value,'src',selected.taskId,selected.eventId,'stale');
    } catch { refused=true; }
    if (!refused) throw new Error('Accepted stale folder preview');
    const toggle=brief.querySelector('button');
    if (['Synthetic reason','Await approval','Verify handoff'].some(s=>brief.textContent.includes(s)))
      throw new Error('Eager disclosure');
    toggle.click();
    await until(()=>toggle.getAttribute('aria-expanded')==='true');
    if (!toggle.parentElement.textContent.includes('Recorded check · pass') || !brief.textContent.includes('Synthetic reason') || !brief.textContent.includes('src/example.ts') ||
        brief.textContent.includes('PRIVATE_') || brief.querySelector('b')) throw new Error('Unexpected handoff');
    if (!brief.textContent.includes('Await approval') || !brief.textContent.includes('Verify handoff'))
      throw new Error('Missing full handoff');
    toggle.click();
    if (brief.textContent.includes('Synthetic reason')) throw new Error('Retained evidence');
    const route=el('resume-check'), destination=route.querySelector('input');
    const provider=route.querySelector('select'), info=route.nextElementSibling;
    route.parentElement.open=true;
    route.requestSubmit();
    await until(()=>info.querySelector('strong'));
    if (!info.textContent.includes('This device · Original session candidate') ||
        !info.textContent.includes('Recorded check · pass. Current revision unverified.') ||
        !info.textContent.includes('No local commit to compare') ||
        !info.textContent.includes('Unresolved items · 1') || info.textContent.includes('Await approval') ||
        !info.textContent.includes('single writer claim') || /PRIVATE_|sample-|src.example/.test(info.textContent))
      throw new Error('Invalid local continuation preview');
    provider.value='claude';
    provider.dispatchEvent(new Event('change'));
    if (info.textContent) throw new Error('Previous provider retained');
    route.requestSubmit();
    await until(()=>info.querySelector('strong'));
    if (!info.textContent.includes('This device · New session') || info.textContent.includes('compare-transfer'))
      throw new Error('Unexpected local provider switch');
    destination.value='abaadaea-002b-4053-9441-5efa8199c523';
    destination.dispatchEvent(new Event('input'));
    route.requestSubmit();
    await until(()=>info.querySelector('strong'));
    if (!info.textContent.includes('Other device · New session') ||
        !info.textContent.includes('compare-transfer') || info.textContent.includes(destination.value))
      throw new Error('Unexpected transfer preview');
    route.requestSubmit();
    destination.dispatchEvent(new Event('input'));
    await new Promise(resolve=>setTimeout(resolve,100));
    if (info.textContent) throw new Error('Stale destination');
    route.parentElement.open=false;
    const search=el('handoff-search'), hits=el('handoff-matches');
    const query=search.querySelector('input');
    query.value='synthetic reason';
    query.dispatchEvent(new Event('input'));
    if (hits.childElementCount) throw new Error('Unrequested recall');
    search.requestSubmit();
    await until(()=>hits.childElementCount>0);
    if (!hits.textContent.includes('Synthetic reason') || !hits.textContent.includes('Matched · synthetic, reason') ||
        !hits.textContent.includes('Open items · 1') || hits.querySelector('b') ||
        /PRIVATE_|src.example|Verify handoff/.test(hits.textContent)) throw new Error('Invalid search result');
    const args=[select.value,search.querySelector('select').value,query.value,folderPreview.historyStamp];
    const [hit]=await window.organisProjects.recall(...args);
    const evidence={taskId:hit.taskId,eventId:hit.eventId};
    for (const hidden of [[hit.eventId],['invalid'],Array(257).fill(hit.eventId)]) {
      let denied=false;
      try { await window.organisProjects.recall(...args,evidence,hidden); }
      catch { denied=true; }
      if (!denied) throw new Error('Accepted a hidden result or invalid exclusion list');
    }
    const page=el('recall-page');
    if (page.options.length!==16 || page.value!=='1') throw new Error('Invalid summary ranges');
    page.value='2';
    page.dispatchEvent(new Event('change'));
    if (hits.textContent) throw new Error('Stale results on range change');
    search.requestSubmit();
    await until(()=>!search.querySelector('button[type=submit]').disabled);
    if (hits.textContent || brief.hidden) throw new Error('Unexpected second page');
    for (const n of [2,0,17,'2',null]) {
      let denied=false;
      try { await window.organisProjects.recall(...args,evidence,[],n); }
      catch { denied=true; }
      if (!denied) throw new Error('Opened evidence from another or invalid page');
    }
    query.dispatchEvent(new Event('input'));
    if (page.value!=='1') throw new Error('Range retained after editing keywords');
    search.requestSubmit();
    await until(()=>hits.childElementCount>0);
    const [read,hide]=hits.querySelectorAll('button');
    read.click();
    await until(()=>read.getAttribute('aria-expanded')==='true');
    if (!hits.textContent.includes('Decision · Check <b>fixture</b>') ||
        !hits.textContent.includes('Open · Await approval') || hits.querySelector('b') ||
        /PRIVATE_|src.example|Verify handoff/.test(hits.textContent)) throw new Error('Invalid evidence');
    read.click();
    if (hits.textContent.includes('Decision ·')) throw new Error('Closed evidence retained');
    read.click();
    hide.click();
    await new Promise(resolve=>setTimeout(resolve,100));
    if (hits.textContent) throw new Error('Dismissed result persisted');
    const restore=el('restore-recall');
    if (!restore || restore.hidden || !restore.textContent.includes('1')) throw new Error('Missing restore action');
    query.value='synthetic';
    query.dispatchEvent(new Event('input'));
    search.requestSubmit();
    await until(()=>!search.querySelector('button[type=submit]').disabled);
    if (brief.hidden || !restore.isConnected || hits.textContent.includes('Synthetic reason')) throw new Error('Hidden summary resurfaced');
    restore.click();
    if (!restore.hidden || hits.textContent) throw new Error('Undo must not reveal evidence automatically');
    search.requestSubmit();
    await until(()=>hits.textContent.includes('Synthetic reason'));
    hits.querySelectorAll('button')[1].click();
    search.querySelector('select').dispatchEvent(new Event('change'));
    if (!restore.hidden) throw new Error('Dismissal crossed reference tasks');
    search.requestSubmit();
    await until(()=>hits.textContent.includes('Synthetic reason'));
    search.requestSubmit();
    query.dispatchEvent(new Event('input'));
    await new Promise(resolve=>setTimeout(resolve,120));
    if (hits.textContent) throw new Error('Stale result after input');
    search.requestSubmit();
    toggle.click();
    window.dispatchEvent(new Event('blur'));
    await new Promise(resolve=>setTimeout(resolve,100));
    if (!brief.hidden || brief.textContent) throw new Error('Late handoff after blur');
    el('view-brief').click();
    await until(()=>!brief.hidden);
    folder.value='.';
    folder.dispatchEvent(new Event('input'));
    if (!brief.hidden || brief.textContent) throw new Error('Stale folder details');
    const inbox=el('alert-details');
    const updates=el('view-alerts');
    await until(()=>!updates.disabled);
    updates.click();
    await until(()=>inbox.innerText.includes('1 unread of 1') && inbox.querySelector('button'));
    if(!inbox.innerText.includes('Action required') || /[0-9a-f]{8}-/.test(inbox.innerText)) throw new Error('Unexpected alert content');
    inbox.querySelector('button').click();
    await until(()=>inbox.innerText.includes('0 unread of 1'));
    updates.click();
    if (!inbox.hidden || inbox.textContent) throw new Error('Closed inbox exposed alerts');
    updates.click();
    await until(()=>inbox.innerText.includes('0 unread of 1'));
    updates.click();
    el('view-task').click();
    el('view-devices').click();
    await until(()=>!el('task-details').hidden && !el('device-details').hidden);
    const task=el('task-details'), picker=task.querySelector('select');
    const preview=await window.organisProjects.task(select.value);
    if (JSON.stringify(preview.history.memory).includes('PRIVATE_COMMAND') ||
        JSON.stringify(preview.history.memory).includes('Earlier reason') ||
        !picker || picker.options.length!==42) throw new Error('Unexpected task preview');
    picker.selectedIndex=1;
    picker.dispatchEvent(new Event('change'));
    await until(()=>task.textContent.includes('Earlier reason'));
    if (!['Historical handoff','Checkout match unknown.','Assigned to: Reviewer','Saved verification: fail','old.ts','Check again'].every(v=>task.textContent.includes(v)) ||
        task.textContent.includes('PRIVATE_COMMAND') || task.querySelector('b')) throw new Error('Invalid evidence');
    picker.value='next';
    picker.dispatchEvent(new Event('change'));
    if (picker.options.length!==4 || picker.options[1].value!=='prev') throw new Error('Missing history page');
    picker.selectedIndex=2;
    picker.dispatchEvent(new Event('change'));
    await until(()=>task.textContent.includes('Goal: Attempt 39'));
    picker.selectedIndex=3;
    picker.dispatchEvent(new Event('change'));
    await until(()=>task.textContent.includes('Saved verification: pass'));
    if (!task.textContent.includes('Latest saved handoff') || task.textContent.includes('Goal: Attempt 39')) throw new Error('Previous decision not cleared');
    picker.selectedIndex=0;
    picker.dispatchEvent(new Event('change'));
    if (task.textContent.includes('Earlier reason')) throw new Error('Retained decision');
    const panel=el('device-details').innerText;
    if (!['FixtureCompiler','test-build','Last reported: awaiting_approval','Device: ready'].every(label=>panel.includes(label))
      || panel.includes('OMIT_THIS_FIELD')) throw new Error('Unexpected telemetry');
    return [['task-details','Synthetic task'],['device-details','Synthetic device']].map(([id,label])=>{
      const node=el(id);
      return node.innerText.includes(label) && node.clientWidth>0 && node.scrollWidth<=node.clientWidth+1;
    });
  })()`);
  assert.deepEqual(result,[true,true]);
  await win.webContents.executeJavaScript(`(async()=>{
    const el=id=>document.getElementById(id);
    const results=el('session-results');
    if (el('task-details').textContent.includes('sample-')) throw new Error('Duplicate session reference');
    if (!results.hidden || results.textContent) throw new Error('Eager session disclosure');
    el('session-query').value='sample';
    el('search-sessions').click();
    for(let n=0;n<100 && results.hidden;n++) await new Promise(r=>setTimeout(r,30));
    if (results.hidden || !results.textContent.includes('sample-<b>thread</b>') ||
        !results.textContent.includes('Synthetic task') || results.querySelector('b') ||
        results.textContent.includes('PRIVATE_')) throw new Error('Unexpected session view');
  })()`);
  async function searchHandoffs() {
    await win.webContents.executeJavaScript(`(async()=>{
      const el=id=>document.getElementById(id);
      const wait=async fn=>{
        for(let i=0;i<100;i++) { if(fn()) return; await new Promise(r=>setTimeout(r,30)); }
        throw new Error('Summary search unavailable');
      };
      el('view-brief').click();
      await wait(()=>el('handoff-search'));
      el('handoff-search').querySelector('input').value='synthetic';
      el('handoff-search').requestSubmit();
      await wait(()=>el('handoff-matches').childElementCount);
    })()`);
  }
  async function checkConcealed() {
    await win.webContents.executeJavaScript(`(async()=>{
      const brief=document.getElementById('brief-details');
      for(let i=0;i<120 && !brief.hidden;i++) await new Promise(r=>setTimeout(r,50));
      if(!brief.hidden || brief.textContent || document.getElementById('handoff-search'))
        throw new Error('Summary retained after concealment');
    })()`);
  }
  await searchHandoffs();
  registry.applySessionWithdrawals(id,[{...binding,provider:'codex',sessionId:'sample-<b>thread</b>',deleted:true}]);
  await win.webContents.executeJavaScript(`(async()=>{
    const results=document.getElementById('session-results');
    for(let n=0;n<120 && !results.hidden;n++) await new Promise(r=>setTimeout(r,50));
    if (!results.hidden || results.textContent || document.getElementById('session-query').value ||
        !document.getElementById('session-status').textContent.includes('cleared')) throw new Error('Stale session view');
  })()`);
  await checkConcealed();
  await searchHandoffs();
  writeFileSync(path.join(workspace,'AGENTS.md'),'PRIVATE_GUIDE_CHANGED');
  await checkConcealed();
  await searchHandoffs();
  powerMonitor.emit('lock-screen');
  await checkConcealed();
  await searchHandoffs();
  await registry.projectTasks(id,'record',[parent.taskId,{eventId:randomUUID(),status:'interrupted',
    goal:'Synthetic revision',decision:'Review again',rationale:'Revision',files:['src/example.ts'],
    verification:{command:'PRIVATE_COMMAND',result:'fail'},unresolved:[],next:[],
    commit:'b'.repeat(40),changes:'clean'}]);
  await win.webContents.executeJavaScript("document.querySelector('#handoff-matches button')?.click()");
  await checkConcealed();
  await win.webContents.executeJavaScript(`(async()=>{
    const panel=document.getElementById('device-details');
    if (!panel.hidden || panel.textContent) throw new Error('Device snapshot retained after lock');
    document.getElementById('view-devices').click();
    for(let i=0;i<100;i++){
      if (!panel.hidden && panel.innerText.includes('FixtureCompiler')) return;
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    throw new Error('Missing initial device information');
  })()`);
  permissions.abort();
  await win.webContents.executeJavaScript(`(async()=>{
    const panel=document.getElementById('device-details');
    for(let i=0;i<180;i++){
      if (!panel.hidden && panel.innerText.includes('Device: unobserved') &&
          !/FixtureCompiler|test-build/.test(panel.innerText)) return;
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    throw new Error('Revoked device information persisted');
  })()`);
  for (const operation of ['retire','reregister']) await registry.realmDevices(id,operation,['builder',1]);
  await registry.realmDevices(id,'pair',['builder',2]);
  const replacement=new AbortController();
  try {
    const next=await registry.deviceReporter(id,{deviceId:'builder',generation:2,
      authorize:scope=>scope.operation==='report' && scope.deviceId==='builder',signal:replacement.signal});
    await next.report({sequence:1,connected:true,permissionReady:true,version:'replacement-build'});
    await win.webContents.executeJavaScript(`(async()=>{
      const panel=document.getElementById('device-details');
      for(let i=0;i<180;i++){
        const text=panel.innerText;
        if (!panel.hidden && text.includes('replacement-build') && text.includes('Previous enrollment') &&
            text.includes('Last reported: awaiting_approval') && !text.includes('Device: ready')) return;
        await new Promise(resolve=>setTimeout(resolve,30));
      }
      throw new Error('Replacement obscured the origin of a pending task');
    })()`);
  } finally { replacement.abort(); }
  const source=await registry.projectTasks(id,'create',['Source']);
  async function recordSource() {
    const eventId=randomUUID();
    await registry.projectTasks(id,'record',[source.taskId,{eventId,status:'interrupted',
      goal:'Synthetic branch',decision:'Synthetic note',rationale:'PRIVATE_REASON',files:['src/branch.ts'],
      verification:{command:'PRIVATE_COMMAND',result:'not-run'},unresolved:[],next:[],
      commit:'a'.repeat(40),changes:'clean'}]);
    return {taskId:source.taskId,eventId};
  }
  async function derive(title,parents) {
    const eventId=randomUUID();
    const {taskId}=await registry.projectTasks(id,'derive',[{title,parents,eventId,
      decision:'Synthetic branch',rationale:'PRIVATE_REASON',next:['check']}]);
    return {taskId,eventId};
  }
  const old=await recordSource(), left=await derive('Left',[old]);
  const latest=await recordSource(), right=await derive('Right',[latest]);
  const merged=await derive('Together',[left,right]);
  await searchHandoffs();
  await win.webContents.executeJavaScript(`(async()=>{
    const panel=document.getElementById('task-lineage');
    const select=document.querySelector('#handoff-search select');
    function choose(value) {
      select.value=value;
      select.dispatchEvent(new Event('change'));
    }
    async function trace(count) {
      panel.open=true;
      for(let i=0;i<100;i++) {
        const rows=panel.querySelectorAll('li');
        if(rows.length===count) return rows;
        await new Promise(r=>setTimeout(r,30));
      }
      throw new Error('Trace unavailable');
    }
    if(panel.open || panel.querySelector('li')) throw new Error('Eager trace');
    choose('${merged.taskId}');
    const rows=await trace(4);
    rows[1].querySelector('details').open=true;
    if(!rows[0].textContent.includes('Merge of #2 and #3') ||
       !rows[1].textContent.includes('Fork from #4 · Newer source available') ||
       !rows[1].textContent.includes('${old.eventId}') || !rows[1].textContent.includes('${latest.eventId}') ||
       rows[2].textContent.includes('Newer source') || /PRIVATE_|Synthetic|branch.ts/.test(panel.textContent))
      throw new Error('Incorrect lineage');
    choose('${source.taskId}');
    if(panel.open || panel.querySelector('div').textContent) throw new Error('Trace retained on switch');
    await trace(1);
    if(panel.textContent.includes('${merged.taskId}')) throw new Error('Stale trace');
  })()`);
  powerMonitor.emit('lock-screen');
  await checkConcealed();
  const chooseOld=async()=>win.webContents.executeJavaScript(`(async()=>{
    const task=document.getElementById('task-details');
    const wait=async fn=>{
      for(let i=0;i<100;i++) { if(fn()) return; await new Promise(r=>setTimeout(r,30)); }
      throw new Error('Missing fork controls');
    };
    if(!task.hidden || task.textContent) throw new Error('Task retained after lock');
    document.getElementById('view-task').click();
    const selector='select[aria-label="Decision and evidence for ${source.taskId}"]';
    await wait(()=>task.querySelector(selector));
    const picker=task.querySelector(selector);
    picker.value='${old.eventId}';
    picker.dispatchEvent(new Event('change'));
    await wait(()=>task.querySelector('.decision-fork'));
    const panel=task.querySelector('.decision-fork');
    panel.open=true;
    if(!panel.querySelector('button').disabled) throw new Error('Missing title accepted');
    const title=panel.querySelector('input');
    title.value='Separate synthetic task';
    title.dispatchEvent(new Event('input'));
  })()`);
  await chooseOld();
  powerMonitor.emit('lock-screen');
  await win.webContents.executeJavaScript(`(async()=>{
    for(let i=0;i<100 && document.querySelector('.decision-fork');i++)
      await new Promise(r=>setTimeout(r,30));
  })()`);
  await chooseOld();
  await win.webContents.executeJavaScript(`(async()=>{
    const panel=document.querySelector('.decision-fork'), button=panel.querySelector('button');
    button.click();
    button.click();
    for(let i=0;i<100;i++) {
      if(button.disabled && panel.textContent.includes('Saved local task')) return;
      await new Promise(r=>setTimeout(r,30));
    }
    throw new Error('Missing fork confirmation');
  })()`);
  const children=(await registry.projectTasks(id)).tasks.filter(t=>t.title==='Separate synthetic task');
  assert.equal(children.length,1);
  const copy=await registry.projectTasks(id,'summary',[children[0].taskId]);
  assert.deepEqual(copy.origin.parents,[old]);
  assert.equal(copy.latest.verification.result,'not-run');
  assert.equal((await registry.projectTasks(id,'summary',[source.taskId])).latest.eventId,latest.eventId);
  await win.webContents.executeJavaScript(`(async()=>{
    async function wait(fn) {
      for(let i=0;i<100;i++) { if(fn()) return; await new Promise(r=>setTimeout(r,30)); }
      throw new Error('Combined task unavailable');
    }
    async function pick(task,event) {
      const select=document.querySelector('select[aria-label="Decision and evidence for '+task+'"]');
      select.value=event;
      select.dispatchEvent(new Event('change'));
      await wait(()=>select.parentElement.querySelector('.merge-source'));
      select.parentElement.querySelector('.merge-source').click();
      return select;
    }
    const first=await pick('${left.taskId}','${left.eventId}');
    await pick('${right.taskId}','${right.eventId}');
    if(!document.querySelector('.merge-review')) throw new Error('Missing comparison');
    first.value='';
    first.dispatchEvent(new Event('change'));
    if(document.querySelector('.merge-review')) throw new Error('Stale comparison');
    await pick('${left.taskId}','${left.eventId}');
    const panel=document.querySelector('.merge-review'), button=panel.querySelector('button');
    const fields=panel.querySelectorAll('input,textarea');
    if(!button.disabled || fields.length!==4 || !panel.textContent.includes('${right.eventId}') ||
      !panel.textContent.includes('${left.eventId}')) throw new Error('Invalid merge sources');
    fields.forEach((field,i)=>{
      field.value=['Combined fixture','Keep both','Independent reviews','Test again'][i];
      field.dispatchEvent(new Event('input',{bubbles:true}));
      if(i<3 && !button.disabled) throw new Error('Incomplete merge allowed');
    });
    button.click();
    button.click();
    await wait(()=>button.disabled && panel.textContent.includes('Saved combined task'));
  })()`);
  const combined=(await registry.projectTasks(id)).tasks.filter(t=>t.title==='Combined fixture');
  assert.equal(combined.length,1);
  const joined=await registry.projectTasks(id,'summary',[combined[0].taskId]);
  assert.deepEqual(joined.origin.parents,[right,left]);
  assert.deepEqual(joined.latest.next,['Test again']);
  assert.equal(joined.latest.verification.result,'not-run');
  console.log('Linked task and realm panels rendered from temporary SQLite through Electron IPC');
  const git=(...args)=>execFileSync('git',args,{cwd:workspace,env:{...process.env,
    GIT_CONFIG_GLOBAL:path.join(root,'empty'),GIT_CONFIG_NOSYSTEM:'1'}});
  writeFileSync(path.join(workspace,'tracked.txt'),'original');
  git('add','tracked.txt');
  git('update-index','--assume-unchanged','tracked.txt');
  writeFileSync(path.join(workspace,'tracked.txt'),'PRIVATE_CHANGE');
  await win.webContents.executeJavaScript(`(async()=>{
    const details=document.querySelector('#task-details');
    const view=document.querySelector('#view-task');
    if (!details.hidden) view.click();
    view.click();
    for(let n=0;n<200 && details.hidden;n++) await new Promise(r=>setTimeout(r,25));
    if (details.hidden || !document.querySelector('#task-status').textContent.includes('Check index flags') ||
        !details.textContent.includes('Changes detected') || details.textContent.includes('PRIVATE_CHANGE'))
      throw new Error('Missing incomplete index warning or unexpected file contents');
  })()`);
  console.log('Incomplete Git index and visible changes shown separately');
  // Keep the target outside page one even with a linked reference task.
  let reference;
  const target=randomUUID();
  for (let n=0;n<=256;n++) {
    const {taskId}=await registry.projectTasks(id,'create',['Page fixture '+n]);
    reference=taskId;
    await registry.projectTasks(id,'record',[taskId,{
      eventId:n?randomUUID():target,status:'completed',goal:n?'Background':'Oldkeyword',
      decision:'Inspect fixture',rationale:'Local test',files:['demo.ts'],
      verification:{command:'PRIVATE_COMMAND',result:'pass'},unresolved:[],next:[],
      commit:'a'.repeat(40),changes:'clean'
    }]);
  }
  await win.webContents.executeJavaScript(`(async()=>{
    const api=window.organisProjects;
    const args=['${id}','${reference}','oldkeyword',await api.recallStamp('${id}')];
    const target=row=>row.eventId==='${target}';
    if ((await api.recall(...args)).some(target)) throw new Error('Older event appeared on page one');
    const hit=(await api.recall(...args,undefined,[],2)).find(target);
    if (!hit) throw new Error('Missing older event on page two');
    const saved=await api.recall(...args,{eventId:hit.eventId,taskId:hit.taskId},[],2);
    if (saved.goal!=='Oldkeyword' || JSON.stringify(saved).includes('PRIVATE_COMMAND'))
      throw new Error('Unexpected page two evidence');
  })()`);
  console.log('Older summary and scoped evidence verified on page two');
  // Same HEAD and relative folder, separate registrations and realms.
  git('-c','user.name=Example','-c','user.email=fixture@example.invalid','commit','-qm','fixture');
  const head=git('rev-parse','HEAD').toString().trim();
  const sibling=path.join(root,'sibling');
  git('worktree','add','-q','-b','side',sibling);
  mkdirSync(path.join(sibling,'src'));
  const other=await registry.addProject(sibling);
  await registry.bindCheckout(other.id,randomUUID());
  await win.webContents.executeJavaScript(`(async()=>{
    const el=id=>document.getElementById(id);
    const select=el('saved-project'), task=el('task-details'), brief=el('brief-details');
    const tools=el('workspace');
    async function wait(check,label) {
      for (let i=0;i<150;i++) {
        if (check()) return;
        await new Promise(resolve=>setTimeout(resolve,30));
      }
      throw new Error('Missing worktree state: '+label);
    }
    el('refresh-projects').click();
    await wait(()=>select.options.length===3 && !select.disabled,'registration');
    for (const original of [true,false,true]) {
      select.value=original?'${id}':'${other.id}';
      select.dispatchEvent(new Event('change'));
      if (!task.hidden || !brief.hidden || task.textContent || brief.textContent)
        throw new Error('Previous checkout details survived a switch');
      await wait(()=>!select.disabled && !el('view-task').disabled,'selection');
      el('brief-path').value='src';
      el('view-brief').click();
      el('view-task').click();
      await wait(()=>!task.hidden && !brief.hidden,'history');
      const checks={
        head:task.textContent.includes('${head}'),
        branch:task.textContent.includes(original?'main':'side'),
        status:task.textContent.includes(original?'Changes detected':'No changes reported by Git'),
        guide:brief.textContent.includes('CLAUDE.md')===original,
        history:brief.textContent.includes('No saved handoffs for this folder.')!==original,
        // The full task intentionally shows its own rationale. The folder
        // summary and the unrelated registration must never include it.
        rationale:task.textContent.includes('PRIVATE_REASON')===original,
        redaction:!brief.textContent.includes('PRIVATE_') &&
          !task.textContent.replaceAll('PRIVATE_REASON','').includes('PRIVATE_')
      };
      for (const [name,ok] of Object.entries(checks)) {
        if (!ok) throw new Error('Checkout evidence mismatch: '+original+' '+name);
      }
    }
    tools.querySelector('summary').click();
    await wait(()=>task.hidden && brief.hidden,'collapse');
    tools.querySelector('summary').click();
    if (task.textContent || brief.textContent || el('brief-path').value!=='.')
      throw new Error('Reopened tools retained checkout evidence');
  })()`);
  console.log('Same-HEAD worktrees isolated across selection and collapse');
  win.destroy();
  app.quit();
}).catch(error=>{console.error(error);app.exit(1);});
