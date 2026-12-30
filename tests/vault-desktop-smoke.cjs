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
  const js = x=>win.webContents.executeJavaScript(x);
  const display = readFileSync(path.join(__dirname,'../apps/desktop/vault-view.js'),'utf8');
  let rendered;
  const powerMonitor = new EventEmitter();
  const api = attachMacSearch({db,projects:[project],window:win,powerMonitor,
    systemPreferences:{canPromptTouchID:()=>true,promptTouchID:async()=>{}},
    acquire:async()=>({vault,privateKey:device.privateKey}), render:state=>{
      if (!win.isDestroyed()) rendered=js('('+display+')(document.querySelector("main"),'+JSON.stringify(state)+')');
    }});
  await api.unlock(project.space);
  await api.search('marker_body');
  await rendered;
  assert.match(await js('document.body.innerText'),/PRIVATE_TITLE[\s\S]*MARKER_BODY/);
  assert.equal(await js('document.images.length'),0);
  powerMonitor.emit('lock-screen');
  await rendered;
  assert.equal(await js('document.body.innerText.trim()'),'Vault locked');
  assert.doesNotMatch(await js('document.body.innerHTML'),/marker_body|private_title/i);
  console.log('VAULT_ELECTRON_LOCK_OK');
  db.close();
  win.destroy();
  app.quit();
}).catch(error=>{console.error(error);app.exit(1);});
