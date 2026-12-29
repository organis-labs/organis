import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {localClaims,claimControl} from '../packages/runtime/src/local-claim.mjs';

const job={command:'first',requester:'owner',task:'test',target:'fixture',controller:'a',
  artifact:'v1',args:['sample'],expires:100};
const options={generation:1,verifyExit:()=>true,target:'fixture',controller:'a',now:()=>10,permitted:()=>true};

test('approval binds all fields and checks current permissions and expiry',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  claimControl(db,job.target).enroll(job.controller);
  const api=localClaims(db,options);
  api.submit(job);
  assert.equal(api.claim(job).acquired,false);
  api.approve(job);
  for (const key of Object.keys(job)) {
    const value=key==='args'?['other']:key==='expires'?101:'other';
    assert.throws(()=>api.claim({...job,[key]:value}));
  }
  assert.throws(()=>localClaims(db,{...options,permitted:()=>false}).claim(job));
  let time=99;
  const late=localClaims(db,{...options,now:()=>time,permitted:()=>{ time++; return true; }});
  assert.equal(late.claim(job).state,'expired');
  assert.equal(api.claim(job).acquired,false);
  for (const action of ['reject','revoke','cancel']) {
    const r={...job,command:action};
    api.submit(r);
    api.approve(r);
    api[action](r);
    api.approve(r);
    assert.equal(api.claim(r).acquired,false);
  }
});

test('restart cannot replay a claim and cancellation reserves work until matching exit',t=>{
  const dir=mkdtempSync(join(tmpdir(),'claim-'));
  const file=join(dir,'claims.sqlite');
  const connections=[];
  t.after(()=>{
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(dir,{recursive:true,force:true});
  });
  const open=(controller)=>{
    const db=new DatabaseSync(file);
    connections.push(db);
    const control=claimControl(db,job.target);
    if (!control.current()) control.enroll(job.controller);
    return localClaims(db,{...options,controller});
  };
  const a=open('a'),b=open('a');
  const rival={...job,controller:'a',command:'second'};
  a.submit(job);
  a.approve(job);
  b.submit(rival);
  b.approve(rival);
  const result=a.claim(job);
  assert.equal(result.acquired,true);
  assert.throws(()=>b.claim(rival),/UNIQUE/);
  connections.forEach(db=>db.close());
  const resumed=open('a'),other=open('a');
  assert.deepEqual(resumed.claim(job),{...result,acquired:false});
  assert.equal(resumed.cancel(job).state,'cancelling');
  assert.equal(resumed.stopped(job,'stale').state,'cancelling');
  assert.throws(()=>other.claim(rival),/UNIQUE/);
  assert.equal(resumed.stopped(job,result.attempt).state,'cancelled');
  assert.equal(other.claim(rival).acquired,true);
  assert.equal(resumed.stopped(job,result.attempt).state,'cancelled');
  assert.equal(other.claim(rival).state,'claimed');
});

test('two independent local processes racing one approval acquire the same attempt only once',
  {timeout:20000},async t=>{
    const {fork}=await import('node:child_process');
    const {once}=await import('node:events');
    const dir=mkdtempSync(join(tmpdir(),'claim-race-'));
    const file=join(dir,'claims.sqlite');
    const children=[];
    t.after(async()=>{
      await Promise.all(children.map(async child=>{
        if (child.exitCode!==null || child.signalCode!==null) return;
        const exit=once(child,'exit');
        child.kill();
        await exit;
      }));
      rmSync(dir,{recursive:true,force:true});
    });
    const db=new DatabaseSync(file);
    try {
      claimControl(db,job.target).enroll(job.controller);
      const api=localClaims(db,options);
      api.submit(job);
      api.approve(job);
    } finally { db.close(); }
    const ready=[0,1].map(()=>{
      const child=fork(new URL('./fixtures/claim-racer.mjs',import.meta.url),[file],{execArgv:[]});
      children.push(child);
      return once(child,'message');
    });
    assert.deepEqual((await Promise.all(ready)).map(([value])=>value),['ready','ready']);
    const replies=children.map(child=>once(child,'message'));
    const exits=children.map(child=>once(child,'exit'));
    for (const child of children) child.send(job);
    const [[a],[b]]=await Promise.all(replies);
    assert.deepEqual(await Promise.all(exits),[[0,null],[0,null]]);
    assert.equal(a.attempt,b.attempt);
    assert.equal(Number(a.acquired)+Number(b.acquired),1);
  });

test('controller replacement fences stale connections, requires verified recovery and preserves active claims',t=>{
  const dir=mkdtempSync(join(tmpdir(),'controller-'));
  const file=join(dir,'control.sqlite');
  const db=new DatabaseSync(file);
  const other=new DatabaseSync(file);
  t.after(()=>{ db.close();other.close();rmSync(dir,{recursive:true,force:true}); });
  const control=claimControl(db,job.target);
  const first=control.enroll('a');
  const old=localClaims(db,options);
  const pending={...job,command:'queued',task:'two'};
  const rival={...job,command:'new',controller:'b'};
  const fresh=localClaims(other,{...options,controller:'b',generation:2});
  assert.throws(()=>fresh.submit(rival));
  for(const cmd of [job,pending]) {
    old.submit(cmd);
    old.approve(cmd);
  }
  const run=old.claim(job);
  const next=control.replace(first,'b');
  assert.equal(next.ready,0);
  assert.equal(db.prepare('SELECT state FROM local_claim WHERE command=?').get(pending.command).state,'revoked');
  assert.throws(()=>old.claim(pending));
  assert.throws(()=>old.cancel(job));
  assert.throws(()=>fresh.submit(rival));
  const restarted=claimControl(other,job.target);
  assert.throws(()=>restarted.replace(first,'c'));
  assert.throws(()=>restarted.recover(next,()=>true));
  const unverifiable=localClaims(db,{...options,verifyExit:()=>false});
  assert.throws(()=>unverifiable.stopped(job,run.attempt));
  assert.equal(old.stopped(job,'late').state,'claimed');
  assert.throws(()=>restarted.recover(next,()=>true));
  assert.equal(old.stopped(job,run.attempt).state,'finished');
  assert.throws(()=>restarted.recover(next,()=>Promise.resolve(true)));
  restarted.recover(next,({controller,generation})=>controller==='b' && generation===2);
  fresh.submit(rival);
  fresh.approve(rival);
  const competing=fresh.claim(rival);
  assert.ok(competing.acquired);
  assert.equal(old.stopped(job,run.attempt).state,'finished');
  assert.equal(fresh.claim(rival).state,'claimed');
  const again=restarted.replace(next,'a');
  fresh.stopped(rival,competing.attempt);
  control.recover(again,()=>true);
  assert.throws(()=>old.submit({...job,command:'reused'}));
  assert.throws(()=>localClaims(db,{...options,generation:3}).claim(pending));
});

test('the claim-to-launch gap is fenced and an ambiguous spawn can never be retried',t=>{
  for(const failure of ['replacement','cancel','expired','denied','ambiguous','lost']) {
    const db=new DatabaseSync(':memory:');
    t.after(()=>db.close());
    const control=claimControl(db,job.target);
    const current=control.enroll('a');
    let time=1,allowed=true,starts=0;
    const config={...options,now:()=>time,permitted:()=>allowed};
    const claims=localClaims(db,config);
    claims.submit(job);
    claims.approve(job);
    const {attempt}=claims.claim(job);
    if(failure==='replacement') control.replace(current,'b');
    if(failure==='cancel') claims.cancel(job);
    if(failure==='expired') time=job.expires;
    if(failure==='denied') allowed=false;
    const launch=()=>{starts++;throw Error('process may have started');};
    const actor=failure==='lost'?localClaims(db,config):claims;
    assert.throws(()=>actor.launch(job,attempt,launch),failure==='ambiguous'?/may have started/:/conflicting/);
    assert.throws(()=>actor.launch(job,attempt,launch),/conflicting/);
    assert.equal(starts,Number(failure==='ambiguous'));
    assert.equal(db.prepare('SELECT state FROM local_claim').get().state,
      failure==='cancel'?'cancelling':'claimed');
  }
});
