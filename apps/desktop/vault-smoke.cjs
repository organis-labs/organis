// Only invoked by --smoke-test in a temporary app profile. No persistent keys,
// native dialogs, renderer APIs, provider files or relay connections.
const assert = require('node:assert/strict');
const {webcrypto:{subtle},randomUUID}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {EventEmitter}=require('node:events');
const {realpathSync,writeFileSync,appendFileSync}=require('node:fs');
const {join}=require('node:path');
const {loadLocalCollection}=require('./vault-source.cjs');
const {desktopWriter}=require('./vault-writer.cjs');

module.exports=async function checkCollection(window,root,collection) {
  const create=await loadLocalCollection();
  const pair=()=>subtle.generateKey({name:'RSA-OAEP',modulusLength:2048,
    publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},false,['encrypt','decrypt']);
  const [device,recovery]=await Promise.all([pair(),pair()]);
  const {pathToFileURL}=require('node:url');
  const runtimeRoot=require('electron').app.isPackaged ? process.resourcesPath : join(__dirname,'../../packages');
  const runtime=name=>import(pathToFileURL(join(runtimeRoot,'runtime','src',name)).href);
  const {ProjectRegistry}=await runtime('projects.mjs');
  const registry=new ProjectRegistry(join(root,'vault-registry'));
  const writerDb=new DatabaseSync(':memory:');
  const db=new DatabaseSync(':memory:');
  const source=join(realpathSync.native(root),'fixture.jsonl');
  const line=JSON.stringify({type:'event_msg',payload:{type:'user_message',message:'synthetic vault marker'}})+'\n';
  writeFileSync(source,line,{flag:'wx'});
  let watcher;
  try {
    const project={realmId:randomUUID(),logicalProjectId:randomUUID(),syncSpace:randomUUID(),
      epoch:1,devices:[device.publicKey],recovery:recovery.publicKey};
    const input={project,deviceId:randomUUID(),stream:randomUUID(),provider:'codex'};
    const powerMonitor=new EventEmitter();
    const records=new Map();
    const storage={
      isAsyncEncryptionAvailable:async()=>true,
      getSelectedStorageBackend:()=> 'gnome_libsecret',
      encryptStringAsync:async text=>{
        const token=randomUUID();
        records.set(token,text);
        return Buffer.from(token);
      },
      decryptStringAsync:async bytes=>({result:records.get(bytes.toString()),shouldReEncrypt:false})
    };
    let count=0,binding;
    const actions=[];
    const {id}=await registry.addProject(join(root,'workspace'));
    const {checkoutId}=await registry.bindCheckout(id,project.realmId,project.logicalProjectId);
    await registry.realmDevices(id,'register',[input.deviceId,'agent','Fixture']);
    await registry.realmDevices(id,'pair',[input.deviceId]);
    const digest=async key=>Buffer.from(await subtle.digest('SHA-256',
      await subtle.exportKey('spki',key))).toString('hex');
    await registry.pinCollectionRecipients(id,{checkoutId,syncSpace:project.syncSpace,epoch:1,
      recoveryFingerprint:await digest(recovery.publicKey),
      recipients:[{deviceId:input.deviceId,generation:1,fingerprint:await digest(device.publicKey)}]});
    const approval=await subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},false,['sign','verify']);
    const expectedFingerprint=Buffer.from(await subtle.digest('SHA-256',
      await subtle.exportKey('spki',approval.publicKey))).toString('hex');
    await registry.pairCollectionApprover(id,{checkoutId,deviceId:input.deviceId,generation:1,
      approverKey:approval.publicKey,expectedFingerprint});
    const authority=await subtle.generateKey('Ed25519',false,['sign','verify']);
    await registry.pinCollectionRevoker(project.realmId,authority.publicKey,Buffer.from(
      await subtle.digest('SHA-256',await subtle.exportKey('spki',authority.publicKey))).toString('hex'));
    const grant=(action,signal=new AbortController().signal,monitor={})=>registry.authorizeCollection(id,{
      requestStatus:query=>registry.answerCollectionStatus(project.realmId,query,authority.privateKey),
      ...monitor,approverKey:approval.publicKey,requestApproval:async challenge=>new Uint8Array(
        await subtle.sign({name:'ECDSA',hash:'SHA-256'},approval.privateKey,Buffer.from(JSON.stringify(challenge)))),
      checkoutId,input,generation:1,action,signal,expiresAt:Date.now()+60000,
      authorize:scope=>scope.checkoutId===checkoutId && scope.deviceId===input.deviceId &&
        scope.operation===(action==='open'?'read-record':'enroll-writer')});
    const session=current=>desktopWriter({window,db,writerDb,powerMonitor,storage,current,
      approvalDialog:{showMessageBox:async(parent,prompt)=>{
        assert.equal(parent,window);
        assert.equal(prompt.defaultId,0);
        assert.equal(prompt.cancelId,0);
        assert.ok(prompt.detail.includes(project.logicalProjectId));
        assert.ok(!prompt.detail.includes(source));
        actions.push(prompt.buttons[1]);
        return {response:1};
      }},
      load:async()=>async params=>(binding=await create(params))});
    project.writer=await session(await grant('enroll')).enroll(input);
    assert.equal(records.size,1);
    let dismissed=false;
    const logout=new AbortController();
    const cancelled=session(await grant('open',logout.signal)).watch(input,{dialog:{
      showOpenDialog:async()=>({canceled:false,filePaths:[source]}),
      showMessageBox:async(_,request)=>{
        logout.abort();
        dismissed=request.signal.aborted;
        return new Promise(()=>{});
      }
    }});
    assert.equal((await cancelled.next()).done,true);
    assert.equal(logout.signal.aborted,true);
    assert.equal(dismissed,true);
    assert.equal(db.prepare('SELECT count(*) AS n FROM vault_events').get().n,0);
    const read=await grant('open');
    watcher=session(read).watch(input,{intervalMs:100,dialog:{
      showOpenDialog:async()=>({canceled:false,filePaths:[source]}),
      showMessageBox:async(parent,request)=>{
        assert.equal(parent,window);
        assert.doesNotMatch(request.detail,/synthetic vault marker/);
        if (++count===2) powerMonitor.emit('lock-screen');
        return {response:2};
      }
    }});
    assert.equal((await watcher.next()).value.stored,1);
    const {vault,policy,signingKey}=binding.options;
    assert.equal(signingKey.extractable,false);
    assert.equal(policy.allows('record','send'),false);
    assert.equal(policy.allows('record','execute'),false);
    const row=db.prepare('SELECT recordId,kind,epoch,envelope FROM vault_events').get();
    assert.doesNotMatch(row.envelope,/synthetic vault marker/);
    for (const key of [device.privateKey,recovery.privateKey]) {
      const bytes=await vault.open(row,row.envelope,key);
      try { assert.equal(JSON.parse(new TextDecoder().decode(bytes)).text,'synthetic vault marker'); }
      finally { bytes.fill(0); }
    }
    appendFileSync(source,line);
    assert.equal((await watcher.next()).done,true);
    assert.equal(count,2);
    const ready=Promise.withResolvers();
    const pending=collection.run(window,session(await grant('open')),input,{dialog:{
      showOpenDialog:async()=>({canceled:false,filePaths:[source]}),
      showMessageBox:async()=>{ready.resolve();return new Promise(()=>{});}
    }});
    await Promise.race([ready.promise,pending.then(()=>assert.fail('Collection ended early'))]);
    await window.webContents.executeJavaScript(`(async()=>{
      const button=document.getElementById('stop-collection');
      const label=document.getElementById('collection-status');
      async function waitFor(check) {
        for(let i=0;i<100;i++) {
          if (check()) return;
          await new Promise(resolve=>setTimeout(resolve,20));
        }
        throw new Error('Collection controls unavailable');
      }
      if(Object.keys(window.organisCollection).sort().join(',')!=='onChange,status,stop')
        throw new Error('Unexpected collection API');
      await waitFor(()=>!button.hidden && label.textContent==='Local collection active');
      button.click();
      await waitFor(()=>button.hidden && label.textContent==='Collection off');
    })()`);
    await pending;
    assert.equal(collection.status(),'off');
    let offline=false,withdrawn,checks=0;
    const monitored=await grant('open',undefined,{statusIntervalMs:500,requestStatus:query=>{
      if (offline) {checks++;throw new Error('Fixture offline');}
      return registry.answerCollectionStatus(project.realmId,query,authority.privateKey);
    }});
    const interrupted=session(monitored).watch(input,{dialog:{
      showOpenDialog:async()=>({canceled:false,filePaths:[source]}),
      showMessageBox:async(_,prompt)=>{
        withdrawn=prompt.signal;
        offline=true;
        return new Promise(()=>{});
      }
    }});
    assert.equal((await interrupted.next()).done,true);
    assert.equal(checks,1);
    assert.equal(withdrawn.aborted,true);
    assert.equal(await session(request=>request.action==='revoke').revoke(input),true);
    await assert.rejects(session(await grant('open')).watch(input).next(),/unavailable/);
    assert.equal(registry.revokeCollectionApprover(project.realmId,expectedFingerprint),true);
    await assert.rejects(grant('open'));
    assert.deepEqual(actions,['Register','Unlock','Unlock','Unlock','Unlock','Revoke']);
    assert.equal(policy.allows('record','read'),false);
    assert.equal(db.prepare('SELECT count(*) AS n FROM vault_events').get().n,1);
  } finally {
    try { await watcher?.return(); } finally { registry.close();writerDb.close();db.close(); }
  }
};
