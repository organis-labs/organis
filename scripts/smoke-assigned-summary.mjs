// macOS-only integration fixture. The reviewed Swift helper has no child processes.
// Every run uses synthetic capacity and a disposable ledger. No provider login.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,readdirSync,rmdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,isAbsolute} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {localClaims,claimControl} from '../packages/runtime/src/local-claim.mjs';
import {workerBudget} from '../packages/runtime/src/worker-budget.mjs';
import {compareHoldout,shuffledSamples,compareFollowup,followup} from './summary-holdout.mjs';

const hash=data=>createHash('sha256').update(data).digest('hex');
const executable=process.argv[2];
const alternate=process.argv.length===4 && process.argv[3]==='--followup';
assert.ok(process.platform==='darwin' && (process.argv.length===3 || alternate) && isAbsolute(executable));
const samples=alternate ? followup.map(row=>row.text) : shuffledSamples;
const compare=alternate ? compareFollowup : compareHoldout;
const artifact=hash(readFileSync(executable));

async function trial(text,style,cancel=false) {
  const db=new DatabaseSync(':memory:');
  const cwd=mkdtempSync(join(tmpdir(),'summary-'));
  try {
    const task='summary', account='fixture', model='apple', target='mac', controller='test';
    // Pin both graphs independently. This fixture has exactly one root.
    const root=[[task,[],null,null]];
    const scope=hash(JSON.stringify([null,task,'review','local-ai',artifact,account,model,['fixture'],[],0,[root,root]]));
    const expected=JSON.stringify({excerpts:[text],style});
    const specs=new Map([[task,{tool:'local-ai',stage:'review',artifact,account,model,
      state:'pending',attempts:0,reads:['fixture'],writes:[]}]]);
    const budget=workerBudget(db,{
      readPlan:()=>({current:true,snapshot:{tasks:[{taskId:task}],edges:[]},specs}),
      authorize:row=>({allowed:row.device===target && row.grant?.digest===scope,scope})
    });
    const job={task,account,model,kind:'summary',cpu:1,gpu:0,units:1,
      inputBytes:Buffer.byteLength(expected),contextTokens:512,micros:0};
    for (let i=0;i<20;i++) budget.record(job,{parentMiB:100,childrenMiB:0});
    const empty={ram:0,cpu:0,gpu:0,slots:0};
    const at=Date.now(), resetAt=at+60000;
    const host={id:target,at,paused:false,total:{ram:4096,cpu:10,gpu:0,slots:1},used:empty,safety:empty};
    const quota={account,model,at,limit:1,used:0,limitMicros:0,usedMicros:0,resetAt};
    const {lease}=budget.assign(job,[host],quota);
    assert.ok(lease);
    const request={task,target,artifact,command:'review',controller,requester:'fixture',args:[],expires:resetAt};
    claimControl(db,target).enroll(controller);
    let exited=false,closed=false;
    const stop=new AbortController();
    const started=Promise.withResolvers(),finished=Promise.withResolvers();
    const claims=localClaims(db,{target,controller,generation:1,now:Date.now,
      permitted:req=>req.artifact===artifact && req.task===task,
      verifyExit:(req,id)=>id===attempt && req.artifact===artifact && exited && closed});
    claims.submit(request);
    claims.approve(request);
    const {attempt}=claims.claim(request);
    assert.ok(budget.start(lease,job,host,quota,attempt));
    const {candidate}=budget.launchSummaryAssigned(lease,claims,request,attempt,[{source:'fixture',text}],{
      style,signal:AbortSignal.any([stop.signal,AbortSignal.timeout(25000)]),approve:proof=>proof.scope===scope && proof.bytes===expected,
      infer:(bytes,signal)=>new Promise((resolve,reject)=>{
        assert.equal(hash(readFileSync(executable)),artifact);
        const child=spawn(executable,[],{cwd,env:{LANG:'en_US.UTF-8'},signal,
          killSignal:'SIGKILL',stdio:['pipe','pipe','ignore']});
        const chunks=[];
        let failed=false,size=0;
        const fail=()=>{failed=true;child.kill('SIGKILL');};
        child.once('spawn',()=>started.resolve(true));
        child.on('error',()=>{failed=true;started.resolve(false);});
        child.stdin.on('error',fail);
        child.stdout.on('error',fail);
        child.stdout.on('data',chunk=>{
          size+=chunk.length;
          if (size>65536) fail();
          else chunks.push(chunk);
        });
        child.once('exit',(code,reason)=>{exited=cancel ? code===null && reason==='SIGKILL' : code===0 && reason===null;});
        child.once('close',()=>{
          closed=true;
          finished.resolve();
          try {
            assert.ok(exited && !failed && !signal.aborted);
            resolve(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))));
          } catch { reject(Error('Local summary unavailable.')); }
        });
        child.stdin.end(bytes);
      })
    });
    assert.throws(()=>claims.stopped(request,attempt));
    let result;
    if (cancel) {
      const rejected=assert.rejects(candidate,{name:'AbortError'});
      assert.ok(await started.promise);
      assert.equal(claims.cancel(request).state,'cancelling');
      stop.abort();
      assert.throws(()=>claims.stopped(request,attempt));
      await rejected;
      await finished.promise;
    } else result=await candidate;
    assert.equal(claims.stopped(request,attempt).state,cancel?'cancelled':'finished');
    assert.ok(budget.release(lease,{attempt,resetAt,stopped:true,units:1,micros:0,parentMiB:100,childrenMiB:0}));
    assert.equal(budget.audit(task).at(-1).reason,'settled');
    assert.deepEqual(readdirSync(cwd),[]);
    return {style,...result};
  } finally {
    db.close();
    rmdirSync(cwd);
  }
}

await trial(samples[0],'structured',true);
const rows=[];
for (const text of samples) {
  for (const style of ['structured','brief']) rows.push(await trial(text,style));
}
console.log(JSON.stringify({cancelledAndSettled:1,settled:rows.length,...compare(rows)}));
