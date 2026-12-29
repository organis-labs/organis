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
  const {id} = await registry.addProject(workspace);
  await registry.bindCheckout(id,randomUUID());
  await registry.projectTasks(id,'create',['Synthetic task']);
  await registry.realmDevices(id,'register',['builder','execution-only','Synthetic device']);
  registry.close();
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
    return [['task-details','Synthetic task'],['device-details','Synthetic device']].map(([id,label])=>{
      const node=el(id);
      return node.innerText.includes(label) && node.clientWidth>0 && node.scrollWidth<=node.clientWidth+1;
    });
  })()`);
  assert.deepEqual(result,[true,true]);
  console.log('Linked task and realm panels rendered from temporary SQLite through Electron IPC');
  win.destroy();
  app.quit();
}).catch(error=>{console.error(error);app.exit(1);});
