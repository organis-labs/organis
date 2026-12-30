// Explicit synthetic smoke. No IPC endpoints, user profiles or native auth dialogs.
const {app, BrowserWindow} = require('electron');
const assert = require('node:assert/strict');
const {mkdtempSync,readFileSync,rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {EventEmitter} = require('node:events');
const root = mkdtempSync(path.join(tmpdir(),'organis-search-'));
app.setPath('userData', root);
app.on('quit',()=>rmSync(root,{recursive:true,force:true}));
app.whenReady().then(async ()=>{
  const {attachMacSearch} = await import('../packages/vault/src/search.mjs');
  const {createVault} = await import('../packages/vault/src/index.mjs');
  const {generateKeyPair} = await import('jose');
  const {DatabaseSync} = require('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const project = {space:randomUUID(),realmId:'home',logicalProjectId:'test'};
  const [device,backup,writer]=await Promise.all(['RSA-OAEP-256','RSA-OAEP-256','EdDSA'].map(alg=>generateKeyPair(alg)));
  const vault=await createVault({...project,syncSpace:project.space,epoch:1,writer:writer.publicKey,
    devices:[device.publicKey],recovery:backup.publicKey});
  const body = JSON.stringify({role:'user',text:'PRIVATE_TITLE '+'.'.repeat(80)+' MARKER_BODY <img src=x>'});
  const item = await vault.seal({recordId:randomUUID(),kind:'record',epoch:1},new TextEncoder().encode(body),writer.privateKey);
  db.exec('CREATE TABLE vault_inbox(space TEXT,seq INTEGER,envelope TEXT)');
  db.prepare('INSERT INTO vault_inbox VALUES (?,1,?)').run(project.space,item);
  const win = new BrowserWindow({show:false, webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}});
  await win.loadURL('data:text/html,'+encodeURIComponent(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'"><main></main>`));
  const {watchApprovedTranscript} = require('../apps/desktop/vault-source.cjs');
  const {collector} = await import('../packages/vault/src/collector.mjs');
  const {collectionPolicy} = await import('../packages/vault/src/collection-policy.mjs');
  const fs = require('node:fs');
  const selected = path.join(fs.realpathSync.native(root),'sample.jsonl');
  fs.writeFileSync(selected,JSON.stringify({type:'user',message:{content:'Synthetic message'}})+'\n');
  const policy=collectionPolicy({...project,syncSpace:project.space,deviceId:'fixture',grants:{record:['read']}});
  const fileDb=new DatabaseSync(":memory:");
  const options={db:fileDb,vault,policy,stream:randomUUID(),epoch:1,provider:'claude',
    signingKey:writer.privateKey};
  const monitor=new EventEmitter();
  let approvals=0;
  const watcher=watchApprovedTranscript({window:win,collector,options,powerMonitor:monitor,intervalMs:100,
    dialog:{showOpenDialog:async()=>({canceled:false,filePaths:[selected]}),
      showMessageBox:async(parent,request)=>{
        assert.equal(parent,win);
        assert.doesNotMatch(request.detail,/Synthetic message/);
        if (++approvals===2) monitor.emit('lock-screen');
        return {response:2};
      }}});
  assert.equal((await watcher.next()).value.stored,1);
  fs.appendFileSync(selected,JSON.stringify({type:'user',message:{content:'Second message'}})+'\n');
  assert.equal((await watcher.next()).done,true);
  assert.equal(approvals,2);
  assert.equal(policy.allows('record','read'),false);
  const inspect=collector({...options,policy:collectionPolicy({...project,syncSpace:project.space,
    deviceId:'fixture',grants:{record:['read']}})});
  assert.equal(inspect.status().last,1);
  assert.deepEqual(inspect.pending(),{unsent:1,blocked:1});
  console.log('VAULT_ELECTRON_CONSENT_OK');
  fileDb.close();
  console.log('VAULT_ELECTRON_SELECTION_OK');
  const js = x=>win.webContents.executeJavaScript(x);
  const display = readFileSync(path.join(__dirname,'../apps/desktop/vault-view.js'),'utf8');
  let rendered;
  const powerMonitor = new EventEmitter();
  const {vaultOperations}=await import('../packages/vault/src/operations.mjs');
  const api = attachMacSearch({db,operations:vaultOperations(project),projects:[project],window:win,powerMonitor,
    systemPreferences:{canPromptTouchID:()=>true,promptTouchID:async()=>{}},
    acquire:async()=>({vault,privateKey:device.privateKey}), render:state=>{
      if (!win.isDestroyed()) rendered=js('('+display+')(document.querySelector("main"),'+JSON.stringify(state)+')');
    }});
  await api.unlock(project.space);
  await api.search('marker_body');
  await rendered;
  assert.match(await js('document.body.innerText'),/PRIVATE_TITLE[\s\S]*MARKER_BODY/);
  const metrics=await js('document.querySelector("aside").innerText');
  assert.match(metrics,/Last completed search: [0-9]+ ms/);
  assert.match(metrics,/Authentication: 1 approved, 0 cancelled/);
  assert.match(metrics,/Latest upload: not observed/);
  assert.match(metrics,/Wait before this upload: not measured/);
  assert.match(metrics,/Latest restore: not observed/);
  assert.match(metrics,/Restore attempts with missing data: 0/);
  assert.equal(await js('document.images.length'),0);
  const measured={locked:false,query:'',results:[],operations:{
    approvals:{approved:1,cancelled:0,denied:0,unavailable:0},searchMs:9,
    upload:{status:'succeeded',durationMs:7,queueMs:1250},recovery:null,missingRestores:0
  }};
  await js('('+display+')(document.querySelector("main"),'+JSON.stringify(measured)+')');
  const timed=await js('document.querySelector("aside").innerText');
  assert.match(timed,/Latest upload: succeeded \(7 ms\)/);
  assert.match(timed,/Wait before this upload: 1250 ms/);
  await api.search('marker_body');
  await rendered;
  assert.doesNotMatch(await js('document.body.innerText'),/1250 ms/);
  powerMonitor.emit('lock-screen');
  await rendered;
  assert.equal(await js('document.body.innerText.trim()'),'Vault locked');
  assert.doesNotMatch(await js('document.body.innerHTML'),/marker_body|private_title/i);
  console.log('VAULT_ELECTRON_LOCK_OK');
  db.close();
  win.destroy();
  app.quit();
}).catch(error=>{console.error(error);app.exit(1);});
