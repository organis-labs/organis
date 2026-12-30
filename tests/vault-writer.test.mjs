import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,randomBytes,subtle} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {copyFileSync,mkdtempSync,realpathSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {desktopWriter} from '../apps/desktop/vault-writer.cjs';
import {localCollection} from '../packages/vault/src/desktop-collection.mjs';

const pair=()=>subtle.generateKey({name:'RSA-OAEP',modulusLength:2048,
  publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},false,['encrypt','decrypt']);
const [device,backup,other]=await Promise.all([pair(),pair(),pair()]);
function setup(t) {
  const dir=realpathSync.native(mkdtempSync(join(tmpdir(),'vault-writer-')));
  const path=join(dir,'vault.db');
  const records=new Map(),window=new EventEmitter(),powerMonitor=new EventEmitter();
  window.isDestroyed=()=>false;
  const storage={
    isAsyncEncryptionAvailable:async()=>true,
    getSelectedStorageBackend:()=> 'gnome_libsecret',
    encryptStringAsync:async text=>{
      const id=randomBytes(32);
      records.set(id.toString('hex'),text);
      return id;
    },
    decryptStringAsync:async bytes=>({result:records.get(bytes.toString('hex')),shouldReEncrypt:false})
  };
  const authority=join(dir,'authority.db');
  let db=new DatabaseSync(path),writerDb=new DatabaseSync(authority);
  t.after(()=>{writerDb.close();db.close();rmSync(dir,{recursive:true,force:true});});
  const make=(change={})=>desktopWriter({db,writerDb,window,powerMonitor,platform:'linux',storage,
    current:()=>true,approve:async()=>true,load:async()=>localCollection,...change});
  const project={realmId:randomUUID(),logicalProjectId:randomUUID(),syncSpace:randomUUID(),
    epoch:1,devices:[device.publicKey],recovery:backup.publicKey};
  const config={project,deviceId:randomUUID(),provider:'codex',stream:randomUUID()};
  const source=join(dir,'fixture.jsonl');
  writeFileSync(source,JSON.stringify({type:'event_msg',payload:{type:'user_message',message:'fixture'}})+'\n');
  let picked=0;
  const dialog={showOpenDialog:async()=>{picked++;return {canceled:false,filePaths:[source]};},
    showMessageBox:async()=>({response:2})};
  return {make,config,storage,powerMonitor,dialog,records,picked:()=>picked,db:()=>db,
    writerDb:()=>writerDb,path,dir,
    restart(snapshot){
      writerDb.close();db.close();
      if (snapshot) copyFileSync(snapshot,path);
      db=new DatabaseSync(path);writerDb=new DatabaseSync(authority);
    }};
}

test('restart unwraps only for the authorized recipients and device, then rewraps on request',async t=>{
  const f=setup(t);
  const writer=await f.make().enroll(f.config);
  await assert.rejects(f.make().enroll(f.config));
  const project={...f.config.project,writer};
  const input={...f.config,project};
  f.restart();
  for (const change of [{deviceId:randomUUID()},{project:{...project,epoch:2}},
    {project:{...project,logicalProjectId:randomUUID()}},{project:{...project,recovery:other.publicKey}},
    {project:{...project,devices:[other.publicKey]}},{project:{...project,writer:other.publicKey}}]) {
    await assert.rejects(f.make().watch({...input,...change},{dialog:f.dialog}).next(),/unavailable/);
  }
  assert.equal(f.picked(),0);
  const unwrap=f.storage.decryptStringAsync;
  f.storage.decryptStringAsync=async bytes=>({...await unwrap(bytes),shouldReEncrypt:true});
  const watch=f.make().watch(input,{dialog:f.dialog});
  assert.equal((await watch.next()).value.stored,1);
  await watch.return();
  assert.equal(f.records.size,2);
  const key=f.writerDb().prepare('SELECT protectedKey FROM desktop_writer').get().protectedKey;
  assert.equal(Buffer.from(key).toString('hex'),[...f.records.keys()][1]);
  assert.equal(f.powerMonitor.listenerCount('lock-screen'),0);
});

test('unavailable storage, plaintext fallback, denied enrollment and lock while sealing never persist a writer',async t=>{
  const f=setup(t);
  for (const change of [{storage:{...f.storage,isAsyncEncryptionAvailable:async()=>false}},
    {storage:{...f.storage,getSelectedStorageBackend:()=> 'basic_text'}},{approve:async()=>false},
    {current:()=>false},{storage:{...f.storage,encryptStringAsync:async()=>{
      f.powerMonitor.emit('lock-screen');return randomBytes(32);}}}]) {
    await assert.rejects(f.make(change).enroll(f.config),/unavailable/);
  }
  assert.equal(f.writerDb().prepare('SELECT count(*) AS n FROM desktop_writer').get().n,0);
  assert.equal(f.records.size,0);
});

test('lock while unlocking and revocation during consent do not store transcript data',async t=>{
  const f=setup(t);
  f.config.project.writer=await f.make().enroll(f.config);
  const storage={...f.storage,decryptStringAsync:async bytes=>{
    f.powerMonitor.emit('suspend');
    return f.storage.decryptStringAsync(bytes);
  }};
  assert.equal((await f.make({storage}).watch(f.config,{dialog:f.dialog}).next()).done,true);
  assert.equal(f.picked(),0);
  let allowed=true;
  const watcher=f.make({current:()=>allowed}).watch(f.config,{dialog:{...f.dialog,
    showMessageBox:async()=>{allowed=false;return {response:2};}}});
  await watcher.next().then(r=>assert.equal(r.done,true),e=>assert.match(e.message,/unavailable/));
  assert.equal(f.picked(),1);
  assert.equal(f.db().prepare('SELECT count(*) AS n FROM vault_events').get().n,0);
});

test('native consent defaults to cancellation and a closed window cannot finish registration',async t=>{
  const f=setup(t);
  for (const mode of ['cancel','close','change']) {
    let allowed=true;
    const controller=f.make({approve:undefined,current:()=>allowed,approvalDialog:{
      showMessageBox:async(parent,options)=>{
        assert.equal(options.defaultId,0);
        assert.equal(options.cancelId,0);
        assert.deepEqual(options.buttons,['Cancel','Register']);
        assert.ok(options.detail.includes(f.config.project.logicalProjectId));
        assert.ok(!options.detail.includes(f.config.stream));
        if (mode==='close') parent.emit('closed');
        if (mode==='change') allowed=false;
        return {response:mode==='cancel'?0:1};
      }
    }});
    await assert.rejects(controller.enroll(f.config),/unavailable/);
    assert.equal(f.writerDb().prepare('SELECT count(*) AS n FROM desktop_writer').get().n,0);
    assert.equal(f.writerDb().prepare('SELECT count(*) AS n FROM desktop_writer_pin').get().n,0);
  }
});

test('registration is atomic and a revoked writer cannot resume after restart or late consent',async t=>{
  const f=setup(t);
  await assert.rejects(f.make({approve:async()=>false}).enroll(f.config));
  f.writerDb().exec("CREATE TRIGGER fail_pin BEFORE INSERT ON desktop_writer_pin BEGIN SELECT RAISE(ABORT,'fixture'); END");
  await assert.rejects(f.make().enroll(f.config));
  assert.equal(f.writerDb().prepare('SELECT count(*) AS n FROM desktop_writer').get().n,0);
  f.writerDb().exec('DROP TRIGGER fail_pin');
  await f.make().enroll(f.config);
  f.restart();
  let revokeCount=0;
  const watch=f.make().watch(f.config,{dialog:{...f.dialog,showMessageBox:async()=>{
    const locked={isAsyncEncryptionAvailable:async()=>false};
    await f.make({storage:locked,approve:undefined,approvalDialog:{showMessageBox:async(_,prompt)=>{
      assert.deepEqual(prompt.buttons,['Cancel','Revoke']);
      revokeCount++;
      return {response:1};
    }}}).revoke(f.config);
    return {response:2};
  }}});
  await watch.next().then(result=>assert.equal(result.done,true),error=>assert.match(error.message,/unavailable/));
  assert.equal(revokeCount,1);
  assert.equal(f.db().prepare('SELECT count(*) AS n FROM vault_events').get().n,0);
  f.restart();
  await assert.rejects(f.make().watch(f.config,{dialog:f.dialog}).next());
  await assert.rejects(f.make().enroll(f.config));
  assert.equal(f.picked(),1);
});

test('missing, aliased, attached and legacy stores fail before consent',async t=>{
  const f=setup(t);
  let prompts=0;
  const approve=async()=>{prompts++;return true;};
  const alias=new DatabaseSync(f.path);
  try {
    for (const writerDb of [undefined,f.db(),alias])
      await assert.rejects(f.make({writerDb,approve}).enroll(f.config),/unavailable/);
  } finally {alias.close();}
  f.db().exec("ATTACH ':memory:' AS extra");
  await assert.rejects(f.make({approve}).enroll(f.config));
  f.db().exec('DETACH extra; CREATE TABLE desktop_writer(slot TEXT)');
  await assert.rejects(f.make({approve}).enroll(f.config));
  assert.equal(prompts,0);
});

test('restoring a queue snapshot cannot undo a later local revocation',async t=>{
  const f=setup(t);
  await f.make().enroll(f.config);
  const watch=f.make().watch(f.config,{dialog:f.dialog});
  assert.equal((await watch.next()).value.stored,1);
  await watch.return();
  assert.equal(f.db().prepare("SELECT 1 FROM sqlite_schema WHERE name GLOB 'desktop_writer*'").get(),undefined);
  assert.equal(f.writerDb().prepare("SELECT 1 FROM sqlite_schema WHERE name='vault_events'").get(),undefined);
  const snapshot=join(f.dir,'old.db');
  f.db().prepare('VACUUM INTO ?').run(snapshot);
  await f.make().revoke(f.config);
  f.db().exec('DELETE FROM vault_events');
  f.restart(snapshot);
  assert.equal(f.db().prepare('SELECT count(*) n FROM vault_events').get().n,1);
  await assert.rejects(f.make().watch(f.config,{dialog:f.dialog}).next());
  await assert.rejects(f.make().enroll(f.config));
  assert.equal(f.picked(),1);
});

test('replacement during consent fences the old session and lower generations after restart',async t=>{
  const f=setup(t);
  await f.make().enroll(f.config);
  const newer={...f.config,project:{...f.config.project,epoch:3}};
  const watch=f.make().watch(f.config,{dialog:{...f.dialog,showMessageBox:async()=>{
    await f.make().enroll(newer);
    return {response:2};
  }}});
  await watch.next().then(result=>assert.equal(result.done,true),error=>assert.match(error.message,/unavailable/));
  assert.equal(f.db().prepare('SELECT count(*) n FROM vault_events').get().n,0);
  f.restart();
  await assert.rejects(f.make().watch(f.config,{dialog:f.dialog}).next());
  await assert.rejects(f.make().enroll({...f.config,project:{...f.config.project,epoch:2}}));
  const fresh=f.make().watch(newer,{dialog:f.dialog});
  assert.equal((await fresh.next()).value.stored,1);
  await fresh.return();
});

import {fleet} from '../packages/runtime/src/fleet.mjs';
import {collectionGrant} from '../packages/runtime/src/collection-grant.mjs';

function authorizedFixture(t,role='agent') {
  const f=setup(t);
  const fleetDb=new DatabaseSync(join(f.dir,'fleet.db'));
  const peer=new DatabaseSync(join(f.dir,'fleet.db'));
  const scope={realmId:f.config.project.realmId,controllerId:randomUUID()};
  const admin=fleet(peer,scope);
  const {deviceId}=f.config;
  admin.register({deviceId,label:'Fixture',role});
  const stop=new AbortController();
  const grant=(action,change={})=>collectionGrant({...f.config,action,fleetDb,generation:1,
    controllerId:scope.controllerId,signal:stop.signal,...change});
  return {...f,admin,stop,deviceId,grant,dispose(){peer.close();fleetDb.close();}};
}

test('execution-only, unpaired and wrong-controller devices cannot mint collection grants',async t=>{
  for (const role of ['execution-only','agent']) {
    const f=authorizedFixture(t,role);
    try {
      await assert.rejects(f.grant('enroll'));
      f.admin.pair(f.deviceId);
      await assert.rejects(f.grant('enroll',{controllerId:randomUUID()}));
      await assert.rejects(f.grant('enroll',{generation:2}));
      await assert.rejects(f.grant('send'));
      await assert.rejects(f.grant('execute'));
      if (role==='execution-only') await assert.rejects(f.grant('enroll'));
      else assert.equal(typeof await f.grant('enroll'),'function');
      f.stop.abort();
      await assert.rejects(f.grant('enroll'));
    } finally {f.dispose();}
  }
});

test('a fleet grant binds the exact approved project, writer, recipients, provider and stream',async t=>{
  const f=authorizedFixture(t);
  try {
    f.admin.pair(f.deviceId);
    const {project}=f.config;
    project.writer=await f.make({current:await f.grant('enroll')}).enroll(f.config);
    for (const change of [{provider:'claude'},{stream:randomUUID()},
      ...[{logicalProjectId:randomUUID()},{writer:await subtle.generateKey('Ed25519',true,['sign','verify']).then(k=>k.publicKey)},
        {devices:[other.publicKey]},{recovery:other.publicKey}].map(delta=>({project:{...project,...delta}}))]) {
      const current=await f.grant('open',change);
      await assert.rejects(f.make({current}).watch(f.config,{dialog:f.dialog}).next());
    }
    const current=await f.grant('open');
    f.stop.abort();
    await assert.rejects(f.make({current}).watch(f.config,{dialog:f.dialog}).next());
    assert.equal(f.picked(),0);
  } finally {f.dispose();}
});

test('another controller connection retires and re-pairs the device during message approval',async t=>{
  const f=authorizedFixture(t);
  try {
    f.admin.pair(f.deviceId);
    f.config.project.writer=await f.make({current:await f.grant('enroll')}).enroll(f.config);
    const current=await f.grant('open');
    let changed=false;
    const watch=f.make({current}).watch(f.config,{dialog:{...f.dialog,showMessageBox:async()=>{
      f.admin.retire(f.deviceId);
      f.admin.reregister(f.deviceId);
      f.admin.pair(f.deviceId,2);
      changed=true;
      return {response:2};
    }}});
    await watch.next().then(result=>assert.equal(result.done,true),error=>assert.match(error.message,/unavailable/));
    assert.equal(changed,true);
    assert.equal(f.db().prepare('SELECT count(*) n FROM vault_events').get().n,0);
    await assert.rejects(f.grant('open'));
    await assert.rejects(f.make({current}).watch(f.config,{dialog:f.dialog}).next());
    assert.equal(f.picked(),1);
  } finally {f.dispose();}
});

for (const phase of ['register','unlock','picker','message','idle']) {
  test('logout stops collection without waiting for '+phase,{timeout:4000},async t=>{
    const f=authorizedFixture(t);
    const waiting=Promise.withResolvers(),late=Promise.withResolvers();
    try {
      f.admin.pair(f.deviceId);
      const enroll=phase==='register';
      if (!enroll) f.config.project.writer=await f.make({current:await f.grant('enroll')}).enroll(f.config);
      const current=await f.grant(enroll?'enroll':'open');
      const pause=(_,options)=>{waiting.resolve(options.signal);return late.promise;};
      const controller=f.make({current,approve:undefined,approvalDialog:{
        showMessageBox:enroll || phase==='unlock'?pause:async()=>({response:1})
      }});
      const dialog={...f.dialog};
      if (phase==='picker') dialog.showOpenDialog=pause;
      if (phase==='message') dialog.showMessageBox=pause;
      const watcher=controller.watch(f.config,{dialog,intervalMs:60000});
      if (phase==='idle') assert.equal((await watcher.next()).value.stored,1);
      const pending=enroll?controller.enroll(f.config):watcher.next();
      const signal=phase==='idle'?await new Promise(resolve=>setImmediate(resolve)):await waiting.promise;
      f.stop.abort();
      if (phase!=='picker' && phase!=='idle') assert.equal(signal.aborted,true);
      if (enroll) await assert.rejects(pending,/unavailable/);
      else assert.equal((await pending).done,true);
      assert.equal(f.powerMonitor.listenerCount('lock-screen'),0);
      if (phase==='picker') late.reject(new Error('late picker failure'));
      else late.resolve({response:phase==='message'?2:1});
      await new Promise(resolve=>setImmediate(resolve));
      if (enroll) assert.equal(f.records.size,0);
      if (phase==='message') assert.equal(f.db().prepare('SELECT count(*) n FROM vault_events').get().n,0);
      if (phase==='picker' || phase==='unlock') assert.equal(f.picked(),0);
    } finally {late.resolve({response:0});f.dispose();}
  });
}

import {ProjectRegistry} from '../packages/runtime/src/projects.mjs';
import {mkdirSync,renameSync} from 'node:fs';

import {recipientFingerprint,approverFingerprint} from '../packages/runtime/src/collection-grant.mjs';
const approvalPair=()=>subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},false,['sign','verify']);
const signChallenge=async (key,challenge)=>new Uint8Array(await subtle.sign(
  {name:'ECDSA',hash:'SHA-256'},key,Buffer.from(JSON.stringify(challenge))));
async function linkedWriter(t,shared) {
  const approval=shared?.approval??await approvalPair();
  const f=setup(t);
  const state=join(f.dir,'state'),folder=join(f.dir,'checkout');
  mkdirSync(folder);
  const registry=new ProjectRegistry(state);
  const {id}=await registry.addProject(folder);
  const {project,deviceId}=f.config;
  if (shared) {
    for (const key of ['realmId','logicalProjectId','syncSpace']) project[key]=shared.config.project[key];
  }
  const {checkoutId}=await registry.bindCheckout(id,project.realmId,project.logicalProjectId);
  await registry.realmDevices(id,'register',[deviceId,'agent','Fixture']);
  await registry.realmDevices(id,'pair',[deviceId]);
  const recipient=shared?.config.deviceId??deviceId;
  if (shared) {
    await registry.realmDevices(id,'register',[recipient,'agent','Shared recipient']);
    await registry.realmDevices(id,'pair',[recipient]);
  }
  const selection={checkoutId,syncSpace:project.syncSpace,epoch:project.epoch,
    recoveryFingerprint:await recipientFingerprint(backup.publicKey),
    recipients:[{deviceId:recipient,generation:1,fingerprint:await recipientFingerprint(device.publicKey)}]};
  await registry.pinCollectionRecipients(id,selection);
  const expectedFingerprint=await approverFingerprint(approval.publicKey);
  await registry.pairCollectionApprover(id,{checkoutId,deviceId,generation:1,
    approverKey:approval.publicKey,expectedFingerprint});
  const authority=shared?.authority??await revoker();
  await registry.pinCollectionRevoker(project.realmId,authority.publicKey,authority.digest);
  const status=query=>registry.answerCollectionStatus(project.realmId,query,authority.privateKey);
  const grant=(action,options={})=>registry.authorizeCollection(id,{checkoutId,action,requestStatus:status,
    approverKey:approval.publicKey,requestApproval:challenge=>signChallenge(approval.privateKey,challenge),
    input:f.config,generation:1,expiresAt:Date.now()+60000,signal:new AbortController().signal,
    authorize:scope=>scope.checkoutId===checkoutId && scope.deviceId===deviceId &&
      scope.operation===(action==='open'?'read-record':'enroll-writer'),...options});
  project.writer=await f.make({current:await grant('enroll')}).enroll(f.config);
  return {...f,grant,registry,id,selection,folder,checkoutId,state,approval,expectedFingerprint,authority,status};
}

test('registry denies expired or unrelated checkout authority before file selection',async t=>{
  const f=await linkedWriter(t);
  try {
    for (const options of [{expiresAt:Date.now()-1},{checkoutId:randomUUID()},
      {input:{...f.config,project:{...f.config.project,logicalProjectId:randomUUID()}}},
      {input:{...f.config,project:{...f.config.project,realmId:randomUUID()}}}])
      await assert.rejects(f.grant('open',options));
    for (const authorize of [()=>false,()=>Promise.resolve(true),scope=>scope.operation==='report']) {
      await assert.rejects(f.grant('open',{authorize}));
    }
    assert.equal(f.picked(),0);
  } finally {f.registry.close();}
});

for (const action of ['unlink','replace','policy','close','recipients']) {
  test('registry stops a pending message on '+action,async t=>{
    const f=await linkedWriter(t);
    let closed=false,allowed=true,attempted=false;
    try {
      const current=await f.grant('open',{authorize:scope=>allowed && Object.isFrozen(scope) &&
        scope.stream===f.config.stream && scope.operation==='read-record' && !!scope.writer && !!scope.recipients});
      const watcher=f.make({current}).watch(f.config,{dialog:{...f.dialog,showMessageBox:async()=>{
        if (action==='unlink') {
          const peer=new ProjectRegistry(f.state);
          try {peer.unlinkCheckout(f.id,f.checkoutId);} finally {peer.close();}
        }
        if (action==='replace') {renameSync(f.folder,f.folder+'-old');mkdirSync(f.folder);}
        if (action==='recipients') {
          const peer=new ProjectRegistry(f.state);
          try {await peer.pinCollectionRecipients(f.id,{...f.selection,epoch:2});}
          finally {peer.close();}
        }
        if (action==='policy') allowed=false;
        if (action==='close') {f.registry.close();closed=true;}
        attempted=true;
        return {response:2};
      }}});
      await watcher.next().then(result=>assert.equal(result.done,true),error=>assert.match(error.message,/unavailable/));
      assert.equal(attempted,true);
      assert.equal(f.db().prepare('SELECT count(*) n FROM vault_events').get().n,0);
      if (closed) assert.equal(current.signal.aborted,true);
    } finally {if (!closed) f.registry.close();}
  });
}

test('registry deadline interrupts unanswered consent without another file poll',{timeout:6000},async t=>{
  const f=await linkedWriter(t);
  try {
    const current=await f.grant('open',{expiresAt:Date.now()+1200});
    let pending=false;
    const watcher=f.make({current}).watch(f.config,{dialog:{...f.dialog,showMessageBox:()=>{
      pending=true;
      return new Promise(()=>{});
    }}});
    const keepAlive=setTimeout(()=>{},4500);
    try {assert.equal((await watcher.next()).done,true);}
    finally {clearTimeout(keepAlive);}
    assert.equal(pending,true);
    assert.equal(current.signal.aborted,true);
    assert.equal(f.db().prepare('SELECT count(*) n FROM vault_events').get().n,0);
  } finally {f.registry.close();}
});

test('signed consent binds all fields and accepts neither a substitute key nor a boolean',async t=>{
  const f=await linkedWriter(t);
  try {
    const wrong=await approvalPair();
    for (const requestApproval of [()=>true,()=>null,()=>new Uint8Array(63),
      c=>signChallenge(wrong.privateKey,c)]) {
      await assert.rejects(f.grant('open',{requestApproval}),/authorization unavailable/);
    }
    await assert.rejects(f.grant('open',{approverKey:undefined}));
    const fields=['domain','nonce','realmId','logicalProjectId','hostId','registrationId','checkoutId',
      'deviceId','generation','operation','syncSpace','epoch','provider','stream','recipients','writer','expiresAt'];
    for (const field of fields) {
      let observed;
      await assert.rejects(f.grant('open',{requestApproval:c=>{
        observed=c;
        return signChallenge(f.approval.privateKey,{...c,[field]:'changed'});
      }}),/authorization unavailable/);
      assert.deepEqual(Object.keys(observed),fields);
      assert.equal(Object.isFrozen(observed),true);
      assert.equal(JSON.stringify(observed).includes(f.folder),false);
    }
    assert.equal(f.picked(),0);
  } finally {f.registry.close();}
});

test('one signed challenge unlocks only one writer even with identical deadline and input',async t=>{
  const f=await linkedWriter(t);
  try {
    let receipt,first,second;
    const expiresAt=Date.now()+60000;
    const current=await f.grant('open',{expiresAt,requestApproval:async c=>{
      first=c.nonce;
      receipt=await signChallenge(f.approval.privateKey,c);
      return receipt;
    }});
    await assert.rejects(f.grant('open',{expiresAt,requestApproval:c=>{second=c.nonce;return receipt;}}));
    assert.notEqual(first,second);
    const watch=f.make({current}).watch(f.config,{dialog:f.dialog});
    assert.equal((await watch.next()).value.stored,1);
    await assert.rejects(f.make({current}).watch(f.config,{dialog:f.dialog}).next());
    await watch.return();
    await assert.rejects(f.make({current}).watch(f.config,{dialog:f.dialog}).next());
    assert.equal(f.picked(),1);
  } finally {f.registry.close();}
});

test('logout cancels an outstanding signature and a late response never authorizes',async t=>{
  const f=await linkedWriter(t);
  try {
    const stop=new AbortController(),waiting=Promise.withResolvers(),late=Promise.withResolvers();
    const grant=f.grant('open',{signal:stop.signal,requestApproval:c=>{waiting.resolve(c);return late.promise;}});
    const request=await waiting.promise;
    stop.abort();
    await assert.rejects(grant,/authorization unavailable/);
    late.resolve(await signChallenge(f.approval.privateKey,request));
    assert.equal(f.picked(),0);
  } finally {f.registry.close();}
});

test('unpaired signing key and attempted overwrite fail before the approval transport',async t=>{
  const f=await linkedWriter(t);
  try {
    const other=await approvalPair();
    const key={checkoutId:f.checkoutId,deviceId:f.config.deviceId,generation:1,
      approverKey:other.publicKey,expectedFingerprint:await approverFingerprint(other.publicKey)};
    await assert.rejects(f.registry.pairCollectionApprover(f.id,key));
    let prompts=0;
    await assert.rejects(f.grant('open',{approverKey:other.publicKey,
      requestApproval:c=>{prompts++;return signChallenge(other.privateKey,c);}}));
    assert.equal(prompts,0);
    assert.equal(typeof await f.grant('open'),'function');
  } finally {f.registry.close();}
});

test('a revoked approver stays blocked across registry reopen and device replacement',async t=>{
  const f=await linkedWriter(t);
  const {realmId}=f.config.project;
  const {deviceId}=f.config;
  try {
    const peer=new ProjectRegistry(f.state);
    try {
      assert.equal(peer.revokeCollectionApprover(randomUUID(),f.expectedFingerprint),false);
      assert.equal(peer.revokeCollectionApprover(realmId,f.expectedFingerprint),true);
      assert.equal(peer.revokeCollectionApprover(realmId,f.expectedFingerprint),false);
    } finally {peer.close();}
    await assert.rejects(f.grant('open'));
    const reopened=new ProjectRegistry(f.state);
    try {
      for (const op of ['retire','reregister']) await reopened.realmDevices(f.id,op,[deviceId]);
      await reopened.realmDevices(f.id,'pair',[deviceId,2]);
      const input={checkoutId:f.checkoutId,deviceId,generation:2,
        approverKey:f.approval.publicKey,expectedFingerprint:f.expectedFingerprint};
      await assert.rejects(reopened.pairCollectionApprover(f.id,input));
      const replacement=await approvalPair();
      await assert.rejects(reopened.pairCollectionApprover(f.id,{...input,approverKey:replacement.publicKey}));
      await reopened.pairCollectionApprover(f.id,{...input,approverKey:replacement.publicKey,
        expectedFingerprint:await approverFingerprint(replacement.publicKey)});
      await assert.rejects(f.grant('open',{generation:2,approverKey:replacement.publicKey,
        requestApproval:c=>signChallenge(replacement.privateKey,c)}));
      await reopened.pinCollectionRecipients(f.id,{...f.selection,
        recipients:[{...f.selection.recipients[0],generation:2}]});
      const current=await f.grant('open',{generation:2,approverKey:replacement.publicKey,
        requestApproval:c=>signChallenge(replacement.privateKey,c)});
      const watch=f.make({current}).watch(f.config,{dialog:f.dialog});
      assert.equal((await watch.next()).value.stored,1);
      await watch.return();
    } finally {reopened.close();}
  } finally {f.registry.close();}
});

test('approver revocation on a separate connection invalidates an in-flight message',async t=>{
  const f=await linkedWriter(t);
  let revoked=false;
  try {
    const current=await f.grant('open');
    const watch=f.make({current}).watch(f.config,{dialog:{...f.dialog,showMessageBox:async()=>{
      const peer=new ProjectRegistry(f.state);
      try {revoked=peer.revokeCollectionApprover(f.config.project.realmId,f.expectedFingerprint);}
      finally {peer.close();}
      return {response:2};
    }}});
    await watch.next().then(r=>assert.equal(r.done,true),e=>assert.match(e.message,/unavailable/));
    assert.equal(revoked,true);
    assert.equal(f.db().prepare('SELECT count(*) n FROM vault_events').get().n,0);
  } finally {f.registry.close();}
});

test('removing the checkout does not prevent loss reporting for its approver',async t=>{
  const f=await linkedWriter(t);
  try {
    f.registry.unlinkCheckout(f.id,f.checkoutId);
    assert.equal(f.registry.revokeCollectionApprover(f.config.project.realmId,f.expectedFingerprint),true);
  } finally {f.registry.close();}
});

async function revoker() {
  const keys=await subtle.generateKey('Ed25519',false,['sign','verify']);
  const digest=Buffer.from(await subtle.digest('SHA-256',
    await subtle.exportKey('spki',keys.publicKey))).toString('hex');
  return {...keys,digest};
}

test('signed loss between independent registries aborts queued approval and persists before restart',async t=>{
  const a=await linkedWriter(t);
  const b=await linkedWriter(t,a);
  const authority=a.authority;
  const realm=a.config.project.realmId;
  let peer;
  try {
    await assert.rejects(a.registry.exportCollectionLoss(realm,a.expectedFingerprint,authority.privateKey));
    const waiting=Promise.withResolvers();
    const current=await b.grant('open');
    const watch=b.make({current}).watch(b.config,{dialog:{...b.dialog,showMessageBox:async(_,request)=>{
      waiting.resolve(request.signal);
      return new Promise(()=>{});
    }}});
    const pending=watch.next();
    const signal=await waiting.promise;
    assert.equal(a.registry.revokeCollectionApprover(realm,a.expectedFingerprint),true);
    const notice=await a.registry.exportCollectionLoss(realm,a.expectedFingerprint,authority.privateKey);
    assert.equal(notice.includes(a.config.deviceId),false);
    assert.equal(signal.aborted,false);
    assert.equal(await b.registry.importCollectionLoss(realm,notice),true);
    assert.equal(signal.aborted,true);
    assert.equal((await pending).done,true);
    assert.equal(b.db().prepare('SELECT count(*) n FROM vault_events').get().n,0);
    peer=new ProjectRegistry(b.state);
    assert.equal(await peer.importCollectionLoss(realm,notice),false);
    await assert.rejects(b.grant('open'));
  } finally {peer?.close();a.registry.close();b.registry.close();}
});

test('foreign or malformed loss notices cannot disable a different realm or replace the pinned authority',async t=>{
  const a=await linkedWriter(t);
  const b=await linkedWriter(t,a);
  const authority=a.authority,other=await revoker();
  const realm=a.config.project.realmId;
  try {
    a.registry.revokeCollectionApprover(realm,a.expectedFingerprint);
    await assert.rejects(a.registry.exportCollectionLoss(realm,a.expectedFingerprint,other.privateKey));
    const notice=await a.registry.exportCollectionLoss(realm,a.expectedFingerprint,authority.privateKey);
    const blank=new ProjectRegistry(join(b.dir,'blank'));
    try {await assert.rejects(blank.importCollectionLoss(realm,notice));} finally {blank.close();}
    await assert.rejects(b.registry.pinCollectionRevoker(realm,other.publicKey,authority.digest));
    await assert.rejects(b.registry.pinCollectionRevoker(realm,other.publicKey,other.digest));
    await assert.rejects(b.registry.importCollectionLoss(randomUUID(),notice));
    const fields=JSON.parse(notice);
    for (const invalid of ['{',' '.repeat(513),notice+' ',JSON.stringify([...fields,'extra']),
      notice.replace(fields[0],'other'),notice.replace(fields[2],'0'.repeat(64)),notice.replace(fields[3],'A'.repeat(86))])
      await assert.rejects(b.registry.importCollectionLoss(realm,invalid));
    assert.equal(typeof await b.grant('open'),'function');
  } finally {a.registry.close();b.registry.close();}
});

import {createServer} from 'node:http';

test('fresh checks reject offline, empty, wrong-key and replayed answers before requesting consent',async t=>{
  const f=await linkedWriter(t);
  try {
    let old,asked=0;
    await f.grant('open',{requestStatus:async query=>(old=await f.status(query))});
    const foreign=await revoker();
    for (const requestStatus of [undefined,()=>true,()=>'',()=>old,()=>{throw Error('offline');},
      async query=>Buffer.from(await subtle.sign('Ed25519',foreign.privateKey,Buffer.from(query))).toString('base64url')]) {
      await assert.rejects(f.grant('open',{requestStatus,requestApproval:()=>{asked++;}}),/authorization unavailable/);
    }
    assert.equal(asked,0);
    assert.equal(f.picked(),0);
  } finally {f.registry.close();}
});

test('two registries over loopback reject a loss during approval and keep it after disconnection',async t=>{
  const a=await linkedWriter(t),b=await linkedWriter(t,a);
  const queries=[];
  const server=createServer(async(req,res)=>{
    try {
      let text='';
      for await (const chunk of req) text+=chunk;
      queries.push(text);
      res.end(await a.status(text));
    } catch {res.writeHead(400).end();}
  });
  try {
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
    const requestStatus=async(query,signal)=>{
      const res=await fetch('http://127.0.0.1:'+server.address().port,{method:'POST',
        redirect:'error',body:query,signal});
      if (!res.ok) throw Error('query failed');
      return res.text();
    };
    let revoked=false;
    await assert.rejects(b.grant('open',{requestStatus,requestApproval:async challenge=>{
      const signature=await signChallenge(b.approval.privateKey,challenge);
      revoked=a.registry.revokeCollectionApprover(a.config.project.realmId,a.expectedFingerprint);
      return signature;
    }}));
    assert.equal(revoked,true);
    assert.equal(queries.length,2);
    assert.notEqual(queries[0],queries[1]);
    for (const q of queries) {
      assert.equal(q.includes(b.config.deviceId),false);
      assert.equal(q.includes(b.config.project.logicalProjectId),false);
    }
    let contacted=false;
    await assert.rejects(b.grant('open',{requestStatus:()=>{contacted=true;}}));
    assert.equal(contacted,false);
    assert.equal(b.picked(),0);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    a.registry.close();b.registry.close();
  }
});

test('a successful first status cannot be reused after the user responds',async t=>{
  const f=await linkedWriter(t);
  try {
    let saved,calls=0;
    await assert.rejects(f.grant('open',{requestStatus:async q=>{
      calls++;
      if (!saved) saved=await f.status(q);
      return saved;
    }}));
    assert.equal(calls,2);
  } finally {f.registry.close();}
});

// Give the synthetic registries time to complete Windows disk writes before
// the first background poll. The production consent deadlines are unchanged.
const slowRegistry=process.platform==='win32';
const monitorTimeout=slowRegistry?60000:6000;
for (const mode of ['lost','offline','replay']) {
  test('active status monitoring stops unanswered message consent on '+mode,{timeout:monitorTimeout},async t=>{
    const a=await linkedWriter(t),b=await linkedWriter(t,a);
    const keep=setTimeout(()=>{},monitorTimeout);
    try {
      let failure=false,previous,waiting=false,rechecks=0;
      const current=await b.grant('open',{statusIntervalMs:slowRegistry?3000:200,requestStatus:async query=>{
        if (failure) {
          rechecks++;
          if (mode==='offline') throw Error('disconnected');
          if (mode==='replay') return previous;
        }
        previous=await a.status(query);
        return previous;
      }});
      const watch=b.make({current}).watch(b.config,{dialog:{...b.dialog,showMessageBox:async(_,prompt)=>{
        if (mode==='lost') a.registry.revokeCollectionApprover(a.config.project.realmId,a.expectedFingerprint);
        waiting=prompt.signal;
        failure=true;
        return new Promise(()=>{});
      }}});
      assert.equal((await watch.next()).done,true);
      assert.equal(waiting.aborted,true);
      assert.equal(rechecks,1);
      assert.equal(b.db().prepare('SELECT count(*) n FROM vault_events').get().n,0);
      if (mode==='lost') await assert.rejects(b.grant('open'));
      else assert.equal(typeof await b.grant('open'),'function');
    } finally {clearTimeout(keep);a.registry.close();b.registry.close();}
  });
}

test('closing the writer cancels the outstanding status request without overlapping polls',{timeout:monitorTimeout},async t=>{
  const f=await linkedWriter(t);
  const pending=Promise.withResolvers(),keep=setTimeout(()=>{},monitorTimeout);
  try {
    let stored=false,calls=0;
    const polled=Promise.withResolvers();
    let waiting=false;
    const current=await f.grant('open',{statusIntervalMs:slowRegistry?1500:150,requestStatus:(query,signal)=>{
      // A background poll can run while the message dialog is still open.
      // Stall only the first request after the record has actually been stored.
      if (!stored) {
        if (waiting) polled.resolve();
        return f.status(query);
      }
      calls++;
      pending.resolve(signal);
      return new Promise(()=>{});
    }});
    const writer=f.make({current});
    const watcher=writer.watch(f.config,{intervalMs:60000,dialog:{...f.dialog,
      showMessageBox:async(...args)=>{
        waiting=true;
        await polled.promise;
        return f.dialog.showMessageBox(...args);
      }}});
    assert.equal((await watcher.next()).value.stored,1);
    stored=true;
    const idle=watcher.next();
    const active=await pending.promise;
    await new Promise(resolve=>setTimeout(resolve,slowRegistry?1600:230));
    assert.equal(calls,1);
    writer.close();
    assert.equal(active.aborted,true);
    assert.equal((await idle).done,true);
    await new Promise(resolve=>setTimeout(resolve,200));
    assert.equal(calls,1);
  } finally {clearTimeout(keep);f.registry.close();}
});

test('a grant cannot be held unused past its first status interval',async t=>{
  const f=await linkedWriter(t);
  try {
    for (const statusIntervalMs of [0,NaN,30001])
      await assert.rejects(f.grant('open',{statusIntervalMs}));
    const current=await f.grant('open',{statusIntervalMs:100});
    await new Promise(resolve=>setTimeout(resolve,150));
    await assert.rejects(f.make({current}).watch(f.config,{dialog:f.dialog}).next());
    assert.equal(f.picked(),0);
  } finally {f.registry.close();}
});

test('registry denies unpaired and execution-only recipients before approval and rejects key substitution',async t=>{
  const f=await linkedWriter(t);
  try {
    const {registry,id,selection,config}=f;
    const extra={deviceId:randomUUID(),generation:1,fingerprint:await recipientFingerprint(other.publicKey)};
    const next={...selection,epoch:2,recipients:[...selection.recipients,extra]};
    await registry.realmDevices(id,'register',[extra.deviceId,'execution-only','Build']);
    await assert.rejects(registry.pinCollectionRecipients(id,next));
    await registry.realmDevices(id,'pair',[extra.deviceId]);
    await assert.rejects(registry.pinCollectionRecipients(id,next));
    await assert.rejects(registry.pinCollectionRecipients(id,{...selection,
      recipients:[{...selection.recipients[0],fingerprint:extra.fingerprint}]}));
    await assert.rejects(registry.pinCollectionRecipients(id,{...selection,epoch:2,
      recoveryFingerprint:selection.recipients[0].fingerprint}));
    let prompts=0;
    for (const change of [{devices:[other.publicKey]},{devices:[device.publicKey,other.publicKey]},
        {recovery:other.publicKey},{syncSpace:randomUUID()},{epoch:2}]) {
      await assert.rejects(f.grant('open',{input:{...config,project:{...config.project,...change}},
        requestApproval:()=>{prompts++;}}));
    }
    assert.equal(prompts,0);
    assert.equal(f.picked(),0);
    assert.equal(typeof await f.grant('open'),'function');
  } finally {f.registry.close();}
});

test('retirement of a second recipient during consent invalidates all keys for that request',async t=>{
  const f=await linkedWriter(t);
  const peer=new ProjectRegistry(f.state);
  try {
    const extra={deviceId:randomUUID(),generation:1,fingerprint:await recipientFingerprint(other.publicKey)};
    await peer.realmDevices(f.id,'register',[extra.deviceId,'agent','Second']);
    await peer.realmDevices(f.id,'pair',[extra.deviceId]);
    const next={...f.selection,epoch:2,recipients:[extra,...f.selection.recipients]};
    await peer.pinCollectionRecipients(f.id,next);
    await assert.rejects(f.registry.pinCollectionRecipients(f.id,f.selection));
    await assert.rejects(f.grant('open'));
    const input={...f.config,project:{...f.config.project,epoch:2,devices:[device.publicKey,other.publicKey]}};
    assert.equal(typeof await f.grant('open',{input}),'function');
    let asked=false;
    await assert.rejects(f.grant('open',{input,requestApproval:async c=>{
      asked=true;
      await peer.realmDevices(f.id,'retire',[extra.deviceId]);
      return signChallenge(f.approval.privateKey,c);
    }}));
    assert.equal(asked,true);
    await assert.rejects(f.grant('open',{input}));
    assert.equal(f.picked(),0);
  } finally {peer.close();f.registry.close();}
});

async function siblingCheckout(f,registry) {
  const folder=join(f.folder,'..',randomUUID());
  mkdirSync(folder);
  const {id}=await registry.addProject(folder);
  const {realmId,logicalProjectId}=f.config.project;
  const {checkoutId}=await registry.bindCheckout(id,realmId,logicalProjectId);
  return {id,checkoutId,pin:change=>registry.pinCollectionRecipients(id,{...f.selection,checkoutId,...change})};
}

test('sibling checkout cannot substitute keys or reset the shared recipient epoch after unlink',async t=>{
  const f=await linkedWriter(t);
  const peer=new ProjectRegistry(f.state);
  try {
    const sibling=await siblingCheckout(f,peer);
    const fingerprint=await recipientFingerprint(other.publicKey);
    const changed={recipients:[{...f.selection.recipients[0],fingerprint}]};
    await assert.rejects(sibling.pin(changed));
    await assert.rejects(sibling.pin({recoveryFingerprint:fingerprint}));
    await sibling.pin({});
    await sibling.pin({syncSpace:randomUUID(),epoch:5});
    assert.equal(typeof await f.grant('open'),'function');
    await sibling.pin({...changed,epoch:2});
    peer.unlinkCheckout(sibling.id,sibling.checkoutId);
    let asked=false;
    await assert.rejects(f.grant('open',{requestApproval:()=>{asked=true;}}));
    assert.equal(asked,false);
    const reopened=new ProjectRegistry(f.state);
    try {
      const another=await siblingCheckout(f,reopened);
      await assert.rejects(another.pin({}));
      await assert.rejects(another.pin({epoch:2}));
      await another.pin({...changed,epoch:2});
    } finally {reopened.close();}
  } finally {peer.close();f.registry.close();}
});

test('sibling checkout rotation during message approval blocks the pending write',async t=>{
  const f=await linkedWriter(t);
  const peer=new ProjectRegistry(f.state);
  try {
    const sibling=await siblingCheckout(f,peer);
    const current=await f.grant('open');
    let rotated=false;
    const watcher=f.make({current}).watch(f.config,{dialog:{...f.dialog,showMessageBox:async()=>{
      await sibling.pin({epoch:2});
      rotated=true;
      return {response:2};
    }}});
    await watcher.next().then(result=>assert.equal(result.done,true),error=>assert.match(error.message,/unavailable/));
    assert.equal(rotated,true);
    assert.equal(f.db().prepare('SELECT count(*) n FROM vault_events').get().n,0);
  } finally {peer.close();f.registry.close();}
});

test('legacy sibling recipient disagreements require a newer reviewed epoch',async t=>{
  const f=await linkedWriter(t);
  const db=new DatabaseSync(join(f.state,'projects.sqlite'));
  try {
    const sibling=await siblingCheckout(f,f.registry);
    await sibling.pin({});
    const fingerprint=await recipientFingerprint(other.publicKey);
    // Simulate a pre-upgrade database where each checkout pinned independently.
    const patch=db.prepare('UPDATE collection_recipients SET recovery=?,members=? WHERE checkout=?');
    const {recoveryFingerprint,recipients}=f.selection;
    for (const [recovery,rows] of [
      [fingerprint,recipients],
      [recoveryFingerprint,[{...recipients[0],fingerprint}]],
      [recoveryFingerprint,[{...recipients[0],deviceId:randomUUID()}]],
      [recoveryFingerprint,[]]
    ]) {
      assert.equal(patch.run(recovery,JSON.stringify(rows),sibling.checkoutId).changes,1);
      await assert.rejects(f.grant('open'));
      await assert.rejects(f.registry.pinCollectionRecipients(f.id,f.selection));
    }
    await f.registry.pinCollectionRecipients(f.id,{...f.selection,epoch:2});
    const input={...f.config,project:{...f.config.project,epoch:2}};
    assert.equal(typeof await f.grant('open',{input}),'function');
    await assert.rejects(sibling.pin({}));
    await sibling.pin({epoch:2});
    assert.equal(typeof await f.grant('open',{input}),'function');
  } finally {db.close();f.registry.close();}
});

test('independent controllers refuse an outdated recipient set after message consent over loopback',async t=>{
  const a=await linkedWriter(t),b=await linkedWriter(t,a);
  const queries=[];
  const server=createServer(async(req,res)=>{
    try {
      let text='';
      for await (const chunk of req) text+=chunk;
      queries.push(text);
      res.end(await a.status(text));
    } catch {res.writeHead(403).end();}
  });
  try {
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
    const requestStatus=async(query,signal)=>{
      const response=await fetch('http://127.0.0.1:'+server.address().port,{method:'POST',
        redirect:'error',body:query,signal});
      if (!response.ok) throw Error('stale');
      return response.text();
    };
    const current=await b.grant('open',{requestStatus});
    let rotated=false;
    const watcher=b.make({current}).watch(b.config,{dialog:{...b.dialog,showMessageBox:async()=>{
      await a.registry.pinCollectionRecipients(a.id,{...a.selection,epoch:2});
      rotated=true;
      return {response:2};
    }}});
    assert.equal((await watcher.next()).done,true);
    assert.equal(rotated,true);
    assert.equal(current.signal.aborted,true);
    assert.equal(b.db().prepare('SELECT count(*) n FROM vault_events').get().n,0);
    assert.equal(queries.length,3);
    assert.equal(new Set(queries.map(q=>JSON.parse(q)[4])).size,3);
    for (const query of queries) {
      for (const value of [a.config.deviceId,b.config.deviceId,a.selection.syncSpace,
        a.config.project.logicalProjectId,a.selection.recoveryFingerprint,a.selection.recipients[0].fingerprint])
        assert.equal(query.includes(value),false);
    }
    let asked=false;
    await assert.rejects(b.grant('open',{requestStatus,requestApproval:()=>{asked=true;}}));
    assert.equal(asked,false);
    await b.registry.pinCollectionRecipients(b.id,{...b.selection,epoch:2});
    const input={...b.config,project:{...b.config.project,epoch:2}};
    assert.equal(typeof await b.grant('open',{requestStatus,input}),'function');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
    a.registry.close();b.registry.close();
  }
});

test('status authority rejects obsolete queries and different recipients at the same epoch',async t=>{
  const a=await linkedWriter(t),b=await linkedWriter(t,a);
  try {
    let observed;
    await b.grant('open',{requestStatus:query=>{observed=query;return a.status(query);}});
    const fields=JSON.parse(observed);
    assert.equal(fields[0],'organis.collection.status.v2');
    await assert.rejects(a.status(JSON.stringify(['organis.collection.status.v1',...fields.slice(1,4)])));
    await assert.rejects(a.status(JSON.stringify([...fields.slice(0,4),'0'.repeat(64)])));
    await a.registry.pinCollectionRecipients(a.id,{...a.selection,epoch:2,
      recoveryFingerprint:await recipientFingerprint(other.publicKey)});
    await b.registry.pinCollectionRecipients(b.id,{...b.selection,epoch:2});
    const input={...b.config,project:{...b.config.project,epoch:2}};
    await assert.rejects(b.grant('open',{requestStatus:a.status,input}));
    assert.equal(b.picked(),0);
  } finally {a.registry.close();b.registry.close();}
});

import {collectionStatusClient,collectionStatusServer} from '../packages/runtime/src/collection-transport.mjs';
import {statusCertificates} from './fixtures/status-certificates.mjs';

test('mutual TLS binds both peers and checks device policy again before sending a status answer',async t=>{
  const certs=statusCertificates();
  const a=await linkedWriter(t),b=await linkedWriter(t,a);
  const realmId=a.config.project.realmId;
  let permitted=true,answers=0,withdraw=false;
  const server=collectionStatusServer({credentials:certs.server,realmId,
    authorize:scope=>permitted && scope.clientFingerprint===certs.client.fingerprint &&
      scope.approverFingerprint===a.expectedFingerprint && scope.realmId===realmId,
    answer:async query=>{
      answers++;
      const answer=await a.status(query);
      if (withdraw) permitted=false;
      return answer;
    }});
  try {
    assert.equal(server.listening,false);
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
    const client=change=>collectionStatusClient({credentials:certs.client,realmId,host:'127.0.0.1',
      port:server.address().port,serverFingerprint:certs.server.fingerprint,...change});
    for (const change of [{credentials:certs.other},{serverFingerprint:'0'.repeat(64)},{realmId:randomUUID()}]) {
      await assert.rejects(b.grant('open',{requestStatus:client(change)}));
      assert.equal(answers,0);
    }
    const requestStatus=client();
    const current=await b.grant('open',{requestStatus});
    assert.equal(answers,2);
    const watcher=b.make({current}).watch(b.config,{dialog:b.dialog});
    assert.equal((await watcher.next()).value.stored,1);
    await watcher.return();
    assert.equal(answers,3);
    withdraw=true;
    await assert.rejects(b.grant('open',{requestStatus}));
    assert.equal(answers,4);
    permitted=true;
    withdraw=false;
    assert.ok(a.registry.revokeCollectionApprover(realmId,a.expectedFingerprint));
    await assert.rejects(b.grant('open',{requestStatus}));
    assert.equal(answers,5);
    // The authenticated loss notice must persist even after disconnect.
    let contacted=false;
    await assert.rejects(b.grant('open',{requestStatus:()=>{contacted=true;}}));
    assert.equal(contacted,false);
    assert.equal(b.db().prepare('SELECT count(*) n FROM vault_events').get().n,1);
  } finally {
    await new Promise(resolve=>server.close(resolve));
    a.registry.close();b.registry.close();
  }
});

test('cancelling a TLS status check closes its connection and discards the delayed answer',{timeout:8000},async t=>{
  const certs=statusCertificates();
  const f=await linkedWriter(t);
  const realmId=f.config.project.realmId;
  const pending=Promise.withResolvers(),closed=Promise.withResolvers();
  let calls=0;
  const server=collectionStatusServer({credentials:certs.server,realmId,
    authorize:scope=>scope.clientFingerprint===certs.client.fingerprint && scope.approverFingerprint===f.expectedFingerprint,
    answer:async(query,signal)=>{
      if (++calls===1) {
        signal.addEventListener('abort',()=>closed.resolve(),{once:true});
        pending.resolve();
        await closed.promise;
        return 'late';
      }
      return f.status(query);
    }});
  try {
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
    const requestStatus=collectionStatusClient({host:'127.0.0.1',port:server.address().port,
      credentials:certs.client,realmId,serverFingerprint:certs.server.fingerprint});
    const stop=new AbortController();
    let asked=false;
    const rejected=assert.rejects(f.grant('open',{requestStatus,signal:stop.signal,requestApproval:()=>{asked=true;}}));
    await pending.promise;
    stop.abort();
    await Promise.all([rejected,closed.promise]);
    assert.equal(asked,false);
    assert.equal(f.picked(),0);
    assert.equal(typeof await f.grant('open',{requestStatus}),'function');
    assert.equal(calls,3);
  } finally {
    await new Promise(resolve=>server.close(resolve));
    f.registry.close();
  }
});
