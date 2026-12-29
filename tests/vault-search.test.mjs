import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {generateKeyPair} from 'jose';
import {createVault} from '@organis/vault';
import {localSearch,attachMacSearch} from '../packages/vault/src/search.mjs';

const [device,backup,writer] = await Promise.all(['RSA-OAEP-256','RSA-OAEP-256','EdDSA'].map(x=>generateKeyPair(x)));
const project = {realmId:'home',logicalProjectId:'alpha',space:randomUUID()};
const vault = await createVault({...project,syncSpace:project.space,devices:[device.publicKey],epoch:1,
  recovery:backup.publicKey,writer:writer.publicKey});
const message = await vault.seal({recordId:randomUUID(),kind:'record',epoch:1},
  new TextEncoder().encode(JSON.stringify({role:'user',text:'SYNTHETIC 가나다'})),writer.privateKey);
function fixture(t,overrides={}) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE vault_inbox(space TEXT,seq INTEGER,envelope TEXT)');
  const put = db.prepare('INSERT INTO vault_inbox VALUES (?,1,?)');
  put.run(project.space,message);
  put.run(randomUUID(),'unreadable in another project');
  let view;
  const window = new EventEmitter(), powerMonitor = new EventEmitter();
  const options = {db,projects:[project],window,powerMonitor,render:value=>{view=value;},
    acquire:async()=>({vault,privateKey:device.privateKey}),authenticate:async()=>true,...overrides};
  const api = options.systemPreferences ? attachMacSearch(options) : localSearch(options);
  t.after(()=>{window.emit('closed');api.dispose();db.close();});
  return {api,window,powerMonitor,view:()=>view};
}
const blank = view => assert.deepEqual(view(),{locked:true,query:'',results:[],preview:null});
test('search stays in the approved project, blanks on lock and requires fresh export authentication',async t=>{
  const calls=[];
  const {api,view} = fixture(t,{authenticate:async purpose=>{calls.push(purpose);return calls.length!==2;}});
  await assert.rejects(api.unlock(randomUUID()));
  await api.unlock(project.space);
  await api.search('가나다');
  assert.equal(view().results[0].title,'SYNTHETIC 가나다');
  assert.equal(view().preview,null);
  await assert.rejects(api.exportAll());
  assert.deepEqual(await api.exportAll(),[message]);
  assert.deepEqual(calls,['unlock','export','export']);
  api.lock();
  blank(view);
  await assert.rejects(api.search('test'));
  await assert.rejects(api.exportAll());
});
test('in-flight decrypt and export cannot publish after lock or revocation',async t=>{
  const {api,view}=fixture(t);
  await api.unlock(project.space);
  const search=api.search('synthetic');
  api.lock();
  await assert.rejects(search);
  blank(view);
  await api.unlock(project.space);
  const pending=api.exportAll();
  api.revoke(project.space);
  await assert.rejects(pending);
  await assert.rejects(api.unlock(project.space));
  blank(view);
});
test('auto lock erases the view and late authentication cannot unlock it',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1});
  const {api,view}=fixture(t,{idleMs:5000});
  await api.unlock(project.space);
  await api.search('synthetic');
  t.mock.timers.tick(5000);
  blank(view);
  const attempt=api.unlock(project.space);
  api.lock();
  await assert.rejects(attempt);
  blank(view);
});
test('desktop adapter locks on OS events and fails closed without Touch ID',async t=>{
  let enabled=false;
  const {api,view,window,powerMonitor}=fixture(t,{systemPreferences:{
    canPromptTouchID:()=>enabled,promptTouchID:async()=>{},
  }});
  await assert.rejects(api.unlock(project.space));
  enabled=true;
  for (const event of ['lock-screen','suspend','user-did-resign-active']) {
    await api.unlock(project.space);
    await api.search('synthetic');
    powerMonitor.emit(event);
    blank(view);
  }
  window.emit('closed');
  assert.equal(powerMonitor.listenerCount('lock-screen'),0);
  await assert.rejects(api.unlock(project.space));
});

test('a delayed unlock cannot outlive the inactivity limit',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1});
  const {api,view}=fixture(t,{idleMs:5000});
  const pending=api.unlock(project.space);
  t.mock.timers.tick(5000);
  await assert.rejects(pending);
  blank(view);
});
