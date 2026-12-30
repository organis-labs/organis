import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {localClaims,claimControl} from '../packages/runtime/src/local-claim.mjs';

const job={command:'first',requester:'owner',task:'test',target:'fixture',controller:'a',
  artifact:'v1',args:['sample'],expires:100};
const options={generation:1,verifyExit:()=>true,target:'fixture',controller:'a',now:()=>10,elapsed:()=>0,permitted:()=>true};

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
    const raceRequest={...job,expires:60000};
    try {
      claimControl(db,job.target).enroll(job.controller);
      const api=localClaims(db,{...options,elapsed:undefined});
      api.submit(raceRequest);
      api.approve(raceRequest);
    } finally { db.close(); }
    const ready=[0,1].map(()=>{
      const child=fork(new URL('./fixtures/claim-racer.mjs',import.meta.url),[file],{execArgv:[]});
      children.push(child);
      return once(child,'message');
    });
    assert.deepEqual((await Promise.all(ready)).map(([value])=>value),['ready','ready']);
    const replies=children.map(child=>once(child,'message'));
    const exits=children.map(child=>once(child,'exit'));
    for (const child of children) child.send(raceRequest);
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

test('expired submissions and clock rollback between decisions stay closed across restart',t=>{
  const dir=mkdtempSync(join(tmpdir(),'claim-clock-'));
  const file=join(dir,'claims.sqlite');
  let time=100,db;
  t.after(()=>{if(db?.isOpen) db.close();rmSync(dir,{recursive:true,force:true});});
  function reopen() {
    if (db?.isOpen) db.close();
    db=new DatabaseSync(file);
    const control=claimControl(db,job.target);
    if (!control.current()) control.enroll(job.controller);
    return localClaims(db,{...options,now:()=>time});
  }
  let api=reopen();
  assert.equal(api.submit(job).state,'expired');
  time=20;
  api=reopen();
  assert.equal(api.approve(job).state,'expired');
  const pending={...job,command:'pending'};
  const approved={...job,command:'approved'};
  api.submit(pending);
  api.submit(approved);
  time=40;
  api.approve(approved);
  time=19;
  api=reopen();
  assert.equal(api.approve(pending).state,'expired');
  assert.equal(api.claim(approved).state,'expired');
  time=50;
  api=reopen();
  for (const request of [job,pending,approved]) {
    assert.equal(api.submit(request).state,'expired');
    assert.equal(api.claim(request).acquired,false);
  }
});

test('clock rollback after reservation cannot launch or prematurely release the task',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  claimControl(db,job.target).enroll(job.controller);
  let time=10,started=false;
  const claims=localClaims(db,{...options,now:()=>time});
  claims.submit(job);
  claims.approve(job);
  time=30;
  const {attempt}=claims.claim(job);
  time=29;
  assert.throws(()=>claims.launch(job,attempt,()=>{started=true;}),/conflicting/);
  time=40;
  assert.throws(()=>claims.launch(job,attempt,()=>{started=true;}),/conflicting/);
  assert.equal(started,false);
  assert.equal(claims.cancel(job).state,'cancelling');
  assert.equal(claims.stopped(job,'other').state,'cancelling');
  assert.equal(claims.stopped(job,attempt).state,'cancelled');
});

test('legacy approvals need a fresh command while active ownership survives the clock upgrade',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  claimControl(db,job.target).enroll(job.controller);
  const old=localClaims(db,options);
  const approved={...job,command:'approved'};
  const pending={...job,command:'pending'};
  for (const req of [job,approved,pending]) old.submit(req);
  old.approve(job);
  old.approve(approved);
  const {attempt}=old.claim(job);
  // The old schema stored no per-command time observation.
  db.exec('DROP TABLE local_claim_time');
  const next=localClaims(db,options);
  assert.equal(next.claim(approved).state,'expired');
  assert.equal(next.approve(pending).state,'expired');
  assert.throws(()=>next.launch(job,attempt,()=>true),/conflicting/);
  const fresh={...job,command:'fresh'};
  next.submit(fresh);
  next.approve(fresh);
  assert.throws(()=>next.claim(fresh),/UNIQUE/);
  assert.equal(next.cancel(job).state,'cancelling');
  assert.equal(next.stopped(job,attempt).state,'cancelled');
  assert.equal(next.claim(fresh).acquired,true);
});

test('a backwards permission check retires the approval without blocking a new command',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  claimControl(db,job.target).enroll(job.controller);
  let time=20;
  const api=localClaims(db,{...options,now:()=>time,permitted:()=>{time=15;return true;}});
  api.submit(job);
  api.approve(job);
  assert.equal(api.claim(job).state,'expired');
  time=21;
  assert.equal(api.claim(job).acquired,false);
  const other={...job,command:'new'};
  const next=localClaims(db,options);
  next.submit(other);
  next.approve(other);
  assert.equal(next.claim(other).acquired,true);
});

test('elapsed time consumes a frozen grant across reopening and a delayed launch',t=>{
  const dir=mkdtempSync(join(tmpdir(),'claim-elapsed-'));
  const file=join(dir,'local.sqlite');
  let tick=1000,db;
  t.after(()=>{if(db?.isOpen) db.close();rmSync(dir,{recursive:true,force:true});});
  const reopen=()=>{
    if(db?.isOpen) db.close();
    db=new DatabaseSync(file);
    const control=claimControl(db,job.target);
    if(!control.current()) control.enroll(job.controller);
    return localClaims(db,{...options,elapsed:()=>tick});
  };
  let api=reopen();
  api.submit(job);
  tick+=40;
  api.approve(job);
  api=reopen();
  tick+=50;
  assert.equal(api.claim(job).state,'expired');
  const other={...job,command:'reserved'};
  api.submit(other);
  api.approve(other);
  tick+=89;
  const claim=api.claim(other);
  assert.equal(claim.acquired,true);
  tick++;
  let starts=0;
  assert.throws(()=>api.launch(other,claim.attempt,()=>{starts++;return {};}),/conflicting/);
  assert.equal(starts,0);
  assert.equal(api.cancel(other).state,'cancelling');
  assert.equal(api.stopped(other,claim.attempt).state,'cancelled');
});

test('clock reset and elapsed permission checks cannot extend the remaining grant',t=>{
  for (const mode of ['reset','slow','wall-advance']) {
    const db=new DatabaseSync(':memory:');
    t.after(()=>db.close());
    claimControl(db,job.target).enroll(job.controller);
    let tick=500,time=10;
    const api=localClaims(db,{...options,elapsed:()=>tick,now:()=>time,
      permitted:()=>{if(mode==='slow') tick+=90;return true;}});
    api.submit(job);
    if(mode==='wall-advance') time=99;
    api.approve(job);
    if(mode==='reset') tick=1;
    if(mode==='wall-advance') tick++;
    assert.equal(api.claim(job).state,'expired',mode);
    tick=501;
    assert.equal(api.claim(job).acquired,false);
  }
});

test('boot change fences stale handles and preserves active writers until verified recovery',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const control=claimControl(db,job.target);
  control.enroll(job.controller);
  const old=localClaims(db,options);
  const queued={...job,command:'queued',task:'later'};
  const live={...job,checkout:'checkout'};
  const actor=localClaims(db,{...options,resolveDirectory:()=> '1:2'});
  old.submit(queued);
  old.approve(queued);
  actor.submit(live);
  actor.approve(live);
  const {attempt}=actor.claim(live);
  const boot=db.prepare('SELECT digest FROM local_control_boot WHERE target=?').get(job.target);
  assert.match(boot.digest,/^[a-f0-9]{64}$/);
  // Substitute the previous boot marker in this isolated ledger.
  db.prepare('UPDATE local_control_boot SET digest=? WHERE target=?').run('0'.repeat(64),job.target);
  let starts=0;
  assert.throws(()=>actor.launch(live,attempt,()=>{starts++;return {};}));
  assert.equal(starts,0);
  assert.throws(()=>old.claim(queued));
  const next=claimControl(db,job.target);
  const row=next.current();
  assert.equal(row.generation,2);
  assert.equal(row.ready,0);
  assert.equal(claimControl(db,job.target).current().generation,2);
  assert.equal(db.prepare('SELECT state FROM local_claim WHERE command=?').get(queued.command).state,'revoked');
  assert.equal(db.prepare('SELECT count(*) AS n FROM local_directory_writer').get().n,1);
  assert.throws(()=>next.recover(row,()=>true));
  assert.throws(()=>old.submit({...job,command:'stale'}));
  assert.equal(actor.stopped(live,'stale').state,'claimed');
  assert.equal(actor.stopped(live,attempt).state,'finished');
  assert.throws(()=>next.recover(row,()=>false));
  assert.equal(next.recover(row,()=>true).ready,1);
  const fresh=localClaims(db,{...options,generation:2});
  assert.equal(fresh.submit({...job,command:'new'}).state,'pending');
});

test('legacy control without a boot marker requires recovery exactly once and only for its target',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  claimControl(db,job.target).enroll(job.controller);
  claimControl(db,'other').enroll('b');
  db.prepare('DELETE FROM local_control_boot WHERE target=?').run(job.target);
  const migrated=claimControl(db,job.target);
  assert.equal(migrated.current().ready,0);
  assert.equal(migrated.current().generation,2);
  const other=claimControl(db,'other').current();
  assert.equal(other.generation,1);
  assert.equal(other.ready,1);
  migrated.recover(migrated.current(),()=>true);
  assert.equal(claimControl(db,job.target).current().generation,2);
});
