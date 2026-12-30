import {vaultOperations,cancelledApproval} from '../packages/vault/src/operations.mjs';
// Local synthetic drill only. No production paths, keys, endpoints or input.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {decodeProtectedHeader,generateKeyPair,exportSPKI,importSPKI} from 'jose';
import {localSearch} from '../packages/vault/src/search.mjs';
import {createVault} from '../packages/vault/src/index.mjs';
import {collectionPolicy} from '../packages/vault/src/collection-policy.mjs';
import {collector} from '../packages/vault/src/collector.mjs';
import {syncStore,backupReader} from '../packages/vault/src/sync.mjs';
import {recoveryAuthority,recoveryClient,witnessedRecoveryClient} from '../packages/vault/src/recovery-authority.mjs';

const rsa='RSA-OAEP-256';
const digest=value=>createHash('sha256').update(value).digest('hex');
const scope={realmId:'test',logicalProjectId:'drill'};
const note=i=>'Synthetic recovery note '+i;
const attachment=Buffer.from('Synthetic attachment.\n'.repeat(4096));
const records=100;
const clock=()=>Math.ceil(performance.now());
const hour=3600000;

export function objectives(lossWindowMs,recoveryMs,verified) {
  for (const n of [lossWindowMs,recoveryMs]) assert.ok(Number.isSafeInteger(n) && n>=0);
  assert.equal(typeof verified,'boolean');
  return {lossWindowMs,recoveryMs,verified,within24h:verified && lossWindowMs<=24*hour,
    within48h:verified && recoveryMs<=48*hour};
}

// Only the public recovery recipient crosses into the disposable source.
async function source() {
  const recovery=await importSPKI(readFileSync(0,'utf8'),rsa);
  const [device,writer,signer]=await Promise.all([rsa,'EdDSA','EdDSA'].map(a=>generateKeyPair(a)));
  const db=new DatabaseSync(':memory:');
  const space={...scope,syncSpace:randomUUID()};
  const vault=await createVault({...space,epoch:1,writer:writer.publicKey,recovery,devices:[device.publicKey]});
  const policy=collectionPolicy({...space,deviceId:'source',
    grants:{record:['read','send'],attachment:['read','send']}});
  const reader=collector({db,vault,policy,trackQueueTime:true,epoch:1,stream:randomUUID(),provider:'codex',
    signingKey:writer.privateKey,approve:()=>true});
  const objects=new Map(),receipts=[];
  const operations=vaultOperations({...scope,space:space.syncSpace});
  const store=syncStore({db,vault,policy,operations,privateKey:device.privateKey,request:async(path,body)=>{
    if (path==='append') {
      const id=digest(body);
      objects.set(id,body);
      receipts.push({seq:receipts.length+1,digest:id});
      return Response.json(receipts.at(-1));
    }
    if (path.startsWith('after/')) return Response.json(receipts.slice(Number(path.slice(6))).slice(0,100));
    assert.ok(path.startsWith('object/'));
    return new Response(objects.get(path.slice(7)));
  }});
  for (let i=1;i<=records;i++) {
    assert.equal(await reader.ingest(i,{type:'event_msg',payload:{type:'user_message',message:note(i)}}),'stored');
  }
  const coveredAt=Date.now();
  assert.equal(await reader.ingest(records+1,{type:'attachment',mime:'text/plain',bytes:attachment}),'stored');
  assert.equal(await store.flush(),records+1);
  const uploadedAt=Date.now();
  assert.equal(await store.pullPage(),records);
  assert.equal(await store.pullPage(),1);
  const index=await store.signedRecoveryIndex(signer.privateKey);
  db.close();
  console.log(JSON.stringify({upload:operations.snapshot().upload,index,coveredAt,uploadedAt,objects:[...objects.values()],
    device:await exportSPKI(device.publicKey),writer:await exportSPKI(writer.publicKey),
    signer:await exportSPKI(signer.publicKey)}));
}

export async function drill() {
  const [recovery,witness,second]=await Promise.all([
    generateKeyPair(rsa),generateKeyPair('EdDSA'),generateKeyPair('EdDSA')]);
  const child=spawnSync(process.execPath,[fileURLToPath(import.meta.url),'--fixture-source'],{
    input:await exportSPKI(recovery.publicKey),encoding:'utf8',timeout:60000,maxBuffer:4*1024*1024});
  if (child.status!==0) throw Error('Fixture source failed');
  const {upload,objects,index,device,writer,signer,coveredAt,uploadedAt}=JSON.parse(child.stdout);
  const space={...scope,syncSpace:index.space};
  const publicKey=await importSPKI(signer,'EdDSA');
  const authority=(db,key=witness)=>recoveryAuthority({db,space:index.space,publicKey,signingKey:key.privateKey,allow:()=>true});
  const dir=mkdtempSync(join(tmpdir(),'organis-drill-'));
  const dbs=new Set();
  function open(name) {
    const db=new DatabaseSync(join(dir,name));
    dbs.add(db);
    return db;
  }
  function close(db) { db.close(); dbs.delete(db); }
  try {
    const archive=open('backup.db');
    archive.exec('CREATE TABLE backup(id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT; BEGIN');
    for (const body of objects) archive.prepare('INSERT INTO backup VALUES (?,?)').run(digest(body),body);
    archive.exec('COMMIT');
    close(archive);
    objects.length=0;
    child.stdout=null;
    const disk=open('backup.db');
    const get=id=>disk.prepare('SELECT body FROM backup WHERE id=?').get(id)?.body;
    for (const id of index.digests) assert.equal(digest(get(id)),id);
    writeFileSync(join(dir,'checkpoint.json'),JSON.stringify(index),{flag:'wx',flush:true,mode:0o600});
    const publication=open('witness.db');
    assert.equal(await authority(publication).publish(index),records+1);
    close(publication);
    const independent=open('second.db');
    assert.equal(await authority(independent,second).publish(index),records+1);
    close(independent);

    const started=clock(),incident=Date.now();
    assert.ok(coveredAt<=uploadedAt && uploadedAt<=incident);
    const pin=JSON.parse(readFileSync(join(dir,'checkpoint.json'),'utf8'));
    const service=authority(open('witness.db'));
    const peer=authority(open('second.db'),second);
    const connect=exchange=>witnessedRecoveryClient({space:space.syncSpace,publicKey,
      signal:new AbortController().signal,
      primary:{authorityKey:witness.publicKey,exchange:request=>service.respond(request)},
      witness:{authorityKey:second.publicKey,exchange}});
    const single=recoveryClient({space:space.syncSpace,publicKey,authorityKey:witness.publicKey,
      exchange:request=>service.respond(request),signal:new AbortController().signal});
    const vault=await createVault({...space,epoch:1,recovery:recovery.publicKey,
      writer:await importSPKI(writer,'EdDSA'),devices:[await importSPKI(device,rsa)]});
    const policy=collectionPolicy({...space,deviceId:'recovery',grants:{record:['read'],attachment:['read']}});
    const operations=vaultOperations({...scope,space:index.space});
    const receive=(db,read,recoveryTrust)=>syncStore({db,vault,policy,privateKey:recovery.privateKey,
      operations,recoveryTrust,request:backupReader(pin,read)});

    let view;
    const searchView=(db,approve)=>localSearch({db,operations,projects:[{...scope,space:index.space}],
      authenticate:async action=>{
        assert.equal(action,'unlock');
        return approve?true:cancelledApproval;
      },
      acquire:async()=>({vault,privateKey:recovery.privateKey,policy}),
      render:value=>{ view=value; }});
    const first=open('target.db');
    let missed=false;
    const partial=receive(first,id=>{
      if (id===pin.digests.at(-1)) { missed=true; return undefined; }
      return get(id);
    },await connect(request=>peer.respond(request)));
    await assert.rejects(partial.restore(pin),/Vault sync rejected/);
    assert.ok(missed);
    const missing=operations.snapshot().recovery;
    assert.equal(missing.status,'missing');
    assert.equal(partial.cursor(),records);
    await assert.rejects(partial.pullPage(),/recovery incomplete/);
    async function assertLocked(db) {
      const blocked=searchView(db,true);
      try {
        await assert.rejects(blocked.unlock(index.space),/incomplete/);
        assert.ok(view.locked && view.results.length===0);
      } finally { blocked.dispose(); }
    }
    await assertLocked(first);
    const lossWindowMs=incident-coveredAt;
    const failed=objectives(lossWindowMs,clock()-started,false);
    close(first);
    // Reopen after each failed attempt. Neither outage nor downgrade may
    // trigger another archive read, expose the partial view or reset progress.
    let reads=0,outages=0;
    const counted=id=>{ reads++; return get(id); };
    const offline=await connect(async()=>{ outages++; throw Error('offline witness'); });
    for (const trust of [offline,single]) {
      const retry=open('target.db');
      const stopped=receive(retry,counted,trust);
      await assert.rejects(stopped.restore(pin),trust===single?/Vault sync rejected/:/offline witness/);
      assert.equal(reads,0);
      assert.equal(stopped.cursor(),records);
      await assert.rejects(stopped.pullPage(),/recovery incomplete/);
      await assertLocked(retry);
      close(retry);
    }
    assert.ok(outages>0);
    const target=open('target.db');
    const store=receive(target,get,await connect(request=>peer.respond(request)));
    assert.equal(store.cursor(),records);
    const counts=await store.restore(pin);
    assert.deepEqual(counts,{record:records,attachment:1,positions:records+1});
    close(target);
    const restored=open('target.db');
    const rows=restored.prepare('SELECT envelope FROM vault_inbox ORDER BY seq').all();
    assert.equal(rows.length,records+1);
    for (const [i,{envelope}] of rows.entries()) {
      const header=decodeProtectedHeader(envelope);
      const bytes=await vault.readRecord(header,envelope,recovery.privateKey,'pull');
      if (i===records) assert.equal(digest(bytes),digest(attachment));
      else assert.equal(JSON.parse(new TextDecoder().decode(bytes)).text,note(i+1));
    }
    const cancelledView=searchView(restored,false);
    try {
      await assert.rejects(cancelledView.unlock(index.space));
      assert.ok(view.locked);
    } finally { cancelledView.dispose(); }
    const search=searchView(restored,true);
    let status;
    try {
      await search.unlock(index.space);
      await search.search(note(records));
      status=view.operations;
      assert.equal(status.recovery.status,'succeeded');
      assert.equal(status.missingRestores,1);
      assert.equal(status.upload,null);
      assert.equal(upload.status,'succeeded');
      assert.ok(Number.isSafeInteger(upload.queueMs) && upload.queueMs>=0 && upload.queueMs<=uploadedAt-coveredAt);
      assert.deepEqual(status.approvals,{approved:4,cancelled:1,denied:0,unavailable:0});
      assert.deepEqual(view.results.map(row=>row.title),[note(records)]);
    } finally { search.dispose(); }
    assert.ok(view.locked && view.results.length===0);
    const {approved,cancelled}=status.approvals;
    return {synthetic:true,counts,interrupted:{outages,reads,retained:records,downgradeBlocked:true},unlocks:{approved,cancelled},searchMs:status.searchMs,
      sourceUpload:upload,firstRecovery:missing,target:status,attachmentBytes:attachment.length,uploadDelayMs:uploadedAt-coveredAt,
      missingAttachment:failed,afterRetry:objectives(lossWindowMs,clock()-started,true)};
  } finally {
    for (const db of dbs) close(db);
    rmSync(dir,{recursive:true,force:true});
  }
}

if (import.meta.main) {
  if (process.argv.length===3 && process.argv[2]==='--fixture-source') await source();
  else if (process.argv.length===2) console.log(JSON.stringify(await drill()));
  else throw Error('Run the synthetic drill without arguments.');
}
