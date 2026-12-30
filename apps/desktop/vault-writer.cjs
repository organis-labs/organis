// Main process only. The caller authenticates the device and current recipient
// policy independently of the queue DB. Never register these methods as IPC.
const {createHash,webcrypto:{subtle}}=require('node:crypto');
const {untilCancelled,loadLocalCollection,watchApprovedTranscript}=require('./vault-source.cjs');
const denied=()=>new Error('Local vault writer unavailable. Check the approved project and device.');
const check=value=>{if (!value) throw denied();};
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const valid=value=>typeof value==='string' && value.length>0 && value.length<=256 &&
  value.trim()===value && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
const publicId=async key=>{
  check(key?.type==='public');
  return Buffer.from(await subtle.exportKey('spki',key)).toString('base64');
};

function approveWriter(window,dialog,signal,request) {
  const {action,realmId,logicalProjectId,deviceId,syncSpace,epoch,recipients,provider,stream}=request;
  const enroll=action==='enroll',revoke=action==='revoke';
  const detail=[
    revoke ? 'Disable this writer on this device. Existing encrypted records are retained. Re-enrollment requires a new key generation.'
      : enroll ? 'Create a signing key protected by this OS account. No messages will be read.'
      : 'Choose one transcript next. Each message needs separate approval. No messages will be sent.',
    'Realm: '+realmId,'Project: '+logicalProjectId,'Device: '+deviceId,
    'Space: '+syncSpace,'Key generation: '+epoch,'Recipients (SHA-256): '+recipients
  ];
  if (action==='open') detail.push('Provider: '+provider,'Stream: '+stream);
  return dialog.showMessageBox(window,{
    type:'question',title:'Organis',signal,noLink:true,
    message:revoke?'Revoke this local writer?':enroll?'Register a local vault writer?':'Unlock this local vault writer?',
    detail:detail.join('\n'),buttons:['Cancel',revoke?'Revoke':enroll?'Register':'Unlock'],
    cancelId:0,defaultId:0
  }).then(result=>result.response===1 && !signal.aborted);
}

function separateStores(queue,authority) {
  check(queue && authority && queue!==authority);
  const main=handle=>{
    const rows=handle.prepare('PRAGMA database_list').all();
    check(rows.every(row=>row.name==='main' || row.name==='temp'));
    return rows.find(row=>row.name==='main').file;
  };
  const a=main(queue),b=main(authority);
  if (a && b) {
    const {statSync}=require('node:fs');
    const left=statSync(a,{bigint:true}),right=statSync(b,{bigint:true});
    check(left.dev!==right.dev || left.ino!==right.ino);
  }
  check(!queue.prepare("SELECT 1 FROM main.sqlite_schema WHERE name GLOB 'desktop_writer*'").get());
  check(!authority.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='vault_events'").get());
}

function desktopWriter({db:queue,writerDb:db,storage=require('electron').safeStorage,platform=process.platform,
  powerMonitor=require('electron').powerMonitor,window,current,approve,approvalDialog,load=loadLocalCollection}) {
  const stop=new AbortController();
  const withdrawal=current?.signal;
  const events=['lock-screen','suspend','user-did-resign-active','shutdown'];
  const close=()=>{
    withdrawal?.removeEventListener('abort',close);
    stop.abort();
    window.removeListener('closed',close);
    for (const event of events) powerMonitor.removeListener(event,close);
  };
  window.once('closed',close);
  for (const event of events) powerMonitor.on(event,close);
  let started=false;
  async function prepare(action,{project,deviceId,stream,provider}) {
    check(!started);
    started=true;
    check(!stop.signal.aborted && !withdrawal?.aborted);
    current?.claim?.(stop.signal);
    withdrawal?.addEventListener('abort',close,{once:true});
    const {realmId,logicalProjectId,syncSpace,epoch,recovery}=project;
    const selectedWriter=project.writer;
    const devices=Object.freeze([...project.devices]);
    check([realmId,logicalProjectId,syncSpace,deviceId].every(valid) &&
      Number.isSafeInteger(epoch) && epoch>0 && devices.length>0 && devices.length<=32);
    if (action==='open') check(['codex','claude'].includes(provider) && valid(stream));
    const identity={realmId,logicalProjectId,syncSpace,deviceId,epoch};
    const slot=hash(['desktop-writer-v1',realmId,logicalProjectId,syncSpace,deviceId,epoch]);
    const recipients=hash([await publicId(recovery),(await Promise.all(devices.map(publicId))).sort()]);
    check(action!=='enroll' || selectedWriter===undefined);
    separateStores(queue,db);
    check(!db.isTransaction);
    const scope=hash(['writer-scope-v1',realmId,logicalProjectId,syncSpace,deviceId]);
    db.exec(`CREATE TABLE IF NOT EXISTS desktop_writer_epoch(
      scope TEXT PRIMARY KEY, epoch INTEGER NOT NULL CHECK(epoch>0)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS desktop_writer(
      slot TEXT PRIMARY KEY, protectedKey BLOB NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS desktop_writer_pin(
      slot TEXT PRIMARY KEY REFERENCES desktop_writer(slot), recipients TEXT NOT NULL,
      publicKey TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1))
    ) STRICT`);
    const read=db.prepare('SELECT protectedKey FROM desktop_writer WHERE slot=?');
    const pin=db.prepare('SELECT * FROM desktop_writer_pin WHERE slot=?');
    const generation=db.prepare('SELECT epoch FROM desktop_writer_epoch WHERE scope=?');
    const previous=generation.get(scope)?.epoch ?? 0;
    check(action==='enroll' ? epoch>previous : epoch===previous);
    const saved=pin.get(slot);
    if (action!=='enroll') check(saved?.revoked===0 && saved.recipients===recipients);
    else check(!saved && !read.get(slot));
    const expected=saved?.publicKey ?? null;
    if (selectedWriter!==undefined) check(await publicId(selectedWriter)===expected);
    const writer=expected ? await subtle.importKey('spki',Buffer.from(expected,'base64'),
      'Ed25519',true,['verify']) : undefined;
    const matchesPin=()=>{
      if ((generation.get(scope)?.epoch ?? 0)!==previous) return false;
      const latest=pin.get(slot);
      return action==='enroll' ? !latest && !read.get(slot) :
        latest?.revoked===0 && latest.publicKey===expected && latest.recipients===recipients;
    };
    const request=Object.freeze({...identity,action,recipients,writer:expected,provider,stream});
    const guard=(ownTransaction=false)=>{
      check(db.isTransaction===ownTransaction);
      check(!stop.signal.aborted && !window.isDestroyed() && current(request)===true && matchesPin() && !stop.signal.aborted);
      if (action!=='revoke' && platform==='linux') check(['gnome_libsecret','kwallet','kwallet5','kwallet6']
        .includes(storage.getSelectedStorageBackend()));
    };
    if (action!=='revoke') check(!stop.signal.aborted && await storage.isAsyncEncryptionAvailable()===true);
    guard();
    const accepted=await untilCancelled(stop.signal,()=>approve===undefined
      ? approveWriter(window,approvalDialog ?? require('electron').dialog,stop.signal,request)
      : approve(request));
    check(accepted===true);
    guard();
    if (action==='revoke') {
      check(!db.isTransaction);
      check(db.prepare(`UPDATE desktop_writer_pin SET revoked=1
        WHERE slot=? AND recipients=? AND publicKey=? AND revoked=0`).run(slot,recipients,expected).changes===1);
      return true;
    }
    const create=await load();
    guard();
    const row=read.get(slot);
    const policy={realmId,logicalProjectId,syncSpace,epoch,recovery,devices};
    if (action==='enroll') {
      check(!row);
      const pair=await subtle.generateKey('Ed25519',true,['sign','verify']);
      const publicKey=await publicId(pair.publicKey);
      const raw=Buffer.from(await subtle.exportKey('pkcs8',pair.privateKey));
      try {
        const signingKey=await subtle.importKey('pkcs8',raw,'Ed25519',false,['sign']);
        const checked=await create({db:queue,project:{...policy,writer:pair.publicKey},deviceId,signingKey});
        checked.options.policy.revoke();
        guard();
        const sealed=await storage.encryptStringAsync(JSON.stringify([slot,recipients,publicKey,raw.toString('base64')]));
        guard();
        check(Buffer.isBuffer(sealed) && sealed.length>0 && !db.isTransaction);
        db.exec('BEGIN IMMEDIATE');
        try {
          guard(true);
          db.prepare(`INSERT INTO desktop_writer_epoch(scope,epoch) VALUES(?,?)
            ON CONFLICT(scope) DO UPDATE SET epoch=excluded.epoch`).run(scope,epoch);
          db.prepare('INSERT INTO desktop_writer VALUES(?,?)').run(slot,sealed);
          db.prepare('INSERT INTO desktop_writer_pin(slot,recipients,publicKey) VALUES(?,?,?)')
            .run(slot,recipients,publicKey);
          db.exec('COMMIT');
        } catch (error) {
          if (db.isTransaction) db.exec('ROLLBACK');
          throw error;
        }
        return pair.publicKey;
      } finally {raw.fill(0);}
    }
    check(row);
    const ciphertext=Buffer.from(row.protectedKey);
    const {result,shouldReEncrypt}=await storage.decryptStringAsync(ciphertext);
    guard();
    const fields=JSON.parse(result);
    check(Array.isArray(fields) && fields.length===4 && fields[0]===slot &&
      fields[1]===recipients && fields[2]===expected && valid(fields[3]));
    const raw=Buffer.from(fields[3],'base64');
    try {
      const signingKey=await subtle.importKey('pkcs8',raw,'Ed25519',false,['sign']);
      guard();
      let active=ciphertext;
      if (shouldReEncrypt===true) {
        const next=await storage.encryptStringAsync(result);
        guard();
        check(Buffer.isBuffer(next) && next.length>0 && !db.isTransaction &&
          db.prepare('UPDATE desktop_writer SET protectedKey=? WHERE slot=? AND protectedKey=?')
            .run(next,slot,ciphertext).changes===1);
        active=next;
      }
      const authorized=()=>{
        guard();
        return active.equals(read.get(slot)?.protectedKey);
      };
      const binding=await create({db:queue,project:{...policy,writer},deviceId,signingKey,stream,provider,current:authorized});
      try {
        guard();
        check(active.equals(read.get(slot)?.protectedKey));
        return binding;
      } catch (error) {binding.options.policy.revoke();throw error;}
    } finally {raw.fill(0);}
  }
  return Object.freeze({
    close,
    async revoke(input) {
      try { return await prepare('revoke',input); }
      catch {throw denied();}
      finally {close();}
    },
    async enroll(input) {
      try { return await prepare('enroll',input); }
      catch {throw denied();}
      finally {close();}
    },
    async *watch(input,{dialog,intervalMs}={}) {
      let binding;
      try {
        binding=await prepare('open',input);
        yield* watchApprovedTranscript({...binding,recheck:current.recheck,window,powerMonitor,dialog,intervalMs,signal:stop.signal});
      } catch {if (!stop.signal.aborted) throw denied();}
      finally {binding?.options.policy.revoke();close();}
    }
  });
}
module.exports={desktopWriter};
