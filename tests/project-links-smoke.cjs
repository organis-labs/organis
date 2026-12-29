// Use only a temporary Electron profile, a synthetic registry and a local Git repository.
const {app,BrowserWindow} = require('electron');
const {execFileSync} = require('node:child_process');
const {mkdtempSync,rmSync,mkdirSync} = require('node:fs');
const {randomUUID} = require('node:crypto');
const {tmpdir} = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = mkdtempSync(path.join(tmpdir(),'organis-history-smoke-'));
app.setPath('userData',path.join(root,'profile'));
app.on('quit',()=>rmSync(root,{recursive:true,force:true}));
app.whenReady().then(async()=>{
  const {ProjectRegistry} = await import('../packages/runtime/src/projects.mjs');
  const workspace = path.join(root,'repo'), stateDir = path.join(root,'state');
  mkdirSync(workspace);
  execFileSync('git',['init','-q','-b','main',workspace],{env:{...process.env,
    GIT_CONFIG_GLOBAL:path.join(root,'empty'),GIT_CONFIG_NOSYSTEM:'1'}});
  const registry = new ProjectRegistry(stateDir);
  app.prependOnceListener('quit',()=>registry.close());
  const {id} = await registry.addProject(workspace);
  await registry.bindCheckout(id,randomUUID());
  const parent=await registry.projectTasks(id,'create',['Synthetic task']);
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

  const desktop = path.resolve(__dirname,'../apps/desktop');
  const win = new BrowserWindow({show:false,width:1100,height:850,webPreferences:{
    preload:path.join(desktop,'preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false}});
  require('../apps/desktop/projects.cjs').registerProjectHandlers({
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
    const select = el('saved-project');
    await until(()=>select.options.length===2 && !select.disabled);
    select.selectedIndex=1;
    select.dispatchEvent(new Event('change'));
    await until(()=>!el('view-task').disabled && !el('view-devices').disabled);
    el('view-task').click();
    el('view-devices').click();
    await until(()=>!el('task-details').hidden && !el('device-details').hidden);
    const panel=el('device-details').innerText;
    if (!['FixtureCompiler','test-build','awaiting_approval','ready'].every(label=>panel.includes(label))
      || panel.includes('OMIT_THIS_FIELD')) throw new Error('Unexpected telemetry');
    return [['task-details','Synthetic task'],['device-details','Synthetic device']].map(([id,label])=>{
      const node=el(id);
      return node.innerText.includes(label) && node.clientWidth>0 && node.scrollWidth<=node.clientWidth+1;
    });
  })()`);
  assert.deepEqual(result,[true,true]);
  permissions.abort();
  await win.webContents.executeJavaScript(`(async()=>{
    const panel=document.getElementById('device-details');
    const toggle=document.getElementById('view-devices');
    if (!panel.hidden) toggle.click();
    toggle.click();
    for(let i=0;i<100;i++){
      if (!panel.hidden && panel.innerText.includes('unobserved') &&
          !/FixtureCompiler|test-build/.test(panel.innerText)) return;
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    throw new Error('Revoked device information persisted');
  })()`);
  console.log('Linked task and realm panels rendered from temporary SQLite through Electron IPC');
  win.destroy();
  app.quit();
}).catch(error=>{console.error(error);app.exit(1);});
