import assert from 'node:assert/strict';
import {randomUUID,generateKeySync,generateKeyPairSync,createHash,sign} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {once} from 'node:events';
import {existsSync,mkdtempSync,readFileSync,renameSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

export function fixture(t,scenario,drop,qr=false) {
  const root=mkdtempSync(join(tmpdir(),'room-restart-'));
  const config=join(root,qr?'invite.json':'lab.json');
  const script=fileURLToPath(new URL('./mobile-lab-host.mjs',import.meta.url));
  let child,exit;
  async function close() {
    if (child?.exitCode===null && !child.signalCode) child.kill();
    if (exit) await exit;
  }
  t.after(async()=>{
    await close();
    rmSync(root,{recursive:true,force:true,maxRetries:5});
  });
  async function launch(resume=false,resumeDrop='') {
    await close();
    if (existsSync(config)) renameSync(config,join(root,randomUUID()));
    child=spawn(process.execPath,[script,...(resume?['--resume']:[])],{
      windowsHide:true,stdio:'ignore',
      env:{...process.env,HOME:root,USERPROFILE:root,ORGANIS_LAB_ROOT:root,
        ORGANIS_LAB_RESERVE:!resume && drop==='create-lost'?'1':'0',
        ORGANIS_LAB_CREATE_LOST:drop==='create-lost'?'1':'0',
        ORGANIS_LAB_QR:qr?'1':'0',ORGANIS_TEST_CODEX_SCENARIO:scenario,ORGANIS_LAB_DROP:resume?resumeDrop:drop,
        GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(root,'empty')}});
    exit=once(child,'exit');
    while (!existsSync(config)) {
      if (child.exitCode!==null || child.signalCode) return null;
      await delay(30,null,{signal:t.signal});
    }
    return JSON.parse(readFileSync(config,'utf8'));
  }
  const send=({port,token},input)=>fetch('http://127.0.0.1:'+port+'/room',{
    method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    redirect:'error',body:JSON.stringify(input),signal:AbortSignal.timeout(5000)});
  return {root,launch,send,close,exited:()=>exit,crash:async()=>{
    assert.equal(child.kill('SIGKILL'),true);
    await exit;
  }};
}

export function redeem({port,invite,room,host},approval) {
  return fetch('http://127.0.0.1:'+port+'/pair',{method:'POST',redirect:'error',
    headers:{authorization:'Bearer '+invite,'content-type':'application/json'},
    body:JSON.stringify({room,host,approval}),signal:AbortSignal.timeout(5000)});
}

export async function approvalLab(t,drop='',enroll=true,scenario='complete',prepare) {
  const {launch,send,root}=fixture(t,scenario,drop,true);
  const keys=generateKeyPairSync('ed25519');
  const approval=Buffer.from(keys.publicKey.export({format:'jwk'}).x,'base64url').toString('base64');
  const session=await (await redeem(await launch(),enroll?approval:undefined)).json();
  const body=prepare?await prepare(root):'Check only · 합성';
  const input={action:'send',commandId:randomUUID(),messageId:randomUUID(),body};
  const request=payload=>send(session,payload);
  assert.equal((await request(input)).status,200);
  const review=()=>request({action:'reviewStart',commandId:input.commandId});
  const signed=(grant,change={},key=keys.privateKey)=>{
    const {host,room,commandId,messageId,body,projectId,checkoutId,taskId,nonce,expires}=
      {...session,...input,...grant,...change};
    const hash=createHash('sha256').update(body).digest('hex');
    const data=Buffer.from(['organis-lab-codex-read-only-v1',host,room,commandId,messageId,
      hash,projectId,checkoutId,taskId,nonce,String(expires)].join('/'));
    return {action:'start',commandId,nonce,signature:sign(null,data,key).toString('base64')};
  };
  return {session,request,input,review,signed,launch,send,signReview:bytes=>sign(null,bytes,keys.privateKey).toString('base64')};
}

// Restart the host and issue a new invitation without sharing the first client's key.
export async function recoveredRoom(t,resumeDrop='') {
  let link;
  const lab=await approvalLab(t,'',true,'continuity',async root=>{
    const db=new DatabaseSync(join(root,'room.sqlite'),{readOnly:true});
    try {
      const {id,scope,taskId,checkoutId,details}=JSON.parse(db.prepare('SELECT identity FROM lab_identity').get().identity);
      link={id,taskId,checkoutId,eventId:randomUUID(),realmId:scope.realmId,logicalProjectId:scope.logicalProjectId,
        state:join(root,'state'),commit:details.range.head};
    } finally { db.close(); }
    const script=fileURLToPath(new URL('./checkpoint-restart.mjs',import.meta.url));
    const key=generateKeySync('aes',{length:256}).export().toString('base64');
    const run=(mode,exited,binding=link)=>{
      const result=spawnSync(process.execPath,[script,join(root,'controller.sqlite'),mode],{
        input:JSON.stringify({key,exited,link:binding}),encoding:'utf8',timeout:process.platform==='win32'?25000:10000,windowsHide:true,
        env:{...process.env,HOME:root,USERPROFILE:root,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:join(root,'empty')}});
      if (result.error) throw result.error;
      assert.equal(result.signal,null);
      return result;
    };
    const source=run('source');
    assert.equal(source.status,51,source.stderr);
    const attempt=source.stdout;
    assert.match(attempt,/^[0-9a-f-]{36}$/);
    assert.equal(run('resume',randomUUID()).status,52);
    assert.equal(run('resume',attempt,{...link,logicalProjectId:randomUUID()}).stdout,'no pending handoff');
    assert.equal(run('resume',attempt,{...link,eventId:randomUUID()}).status,53);
    const resumed=run('resume',attempt);
    assert.equal(resumed.status,0,resumed.stderr);
    assert.deepEqual(JSON.parse(resumed.stdout),{start:5,cursor:10,total:55});
    assert.equal(run('resume',attempt).stdout,'no pending handoff');
    return resumed.stdout;
  });
  const {request,review,signed}=lab;
  const grant=await (await review()).json();
  for (const field of ['taskId','checkoutId','projectId']) assert.equal(grant[field],field==='projectId'?link.id:link[field]);
  const start=signed(grant);
  assert.equal((await request(start)).status,200);
  assert.equal((await request(start)).status,409);
  const until=Date.now()+15000;
  let current;
  do {
    assert.ok(Date.now()<until);
    await delay(50);
    const {items}=await (await request({action:'refresh'})).json();
    assert.equal(items.length,1);
    current=items[0];
  } while (current.state!=='completed');
  const {commandId,runId,attemptId}=current;
  const query={action:'result',commandId,runId,attemptId};
  assert.equal((await request({...query,attemptId:randomUUID()})).status,409);
  const result=await (await request(query)).json();
  assert.deepEqual(result.result,{commandId,runId,attemptId,answer:'Verified sum through 10: 55'});
  assert.ok(!JSON.stringify(result).includes('SOURCE_ONLY_EVIDENCE'));
  const invite=await lab.launch(true,resumeDrop);
  assert.equal(invite.host,lab.session.host);
  assert.equal(invite.room,lab.session.room);
  assert.equal((await lab.send({...lab.session,port:invite.port},query)).status,403);
  return {invite,query,send:lab.send};
}
