import test from 'node:test';
import {LocalRuntime} from '../packages/runtime/src/execution.mjs';
import assert from 'node:assert/strict';
import {randomUUID,createPublicKey,verify,generateKeyPairSync,createHash} from 'node:crypto';
import {fixture,redeem,approvalLab,recoveredRoom} from './fixtures/room-supervisor.mjs';
import {DatabaseSync} from 'node:sqlite';
import {existsSync,readFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

test('lab restart recovers committed messages, rotates credentials and refuses a different checkout',
  {timeout:30000},async t=>{
    const {root,launch,send,close,exited}=fixture(t,'complete','exit');
    const initial=await launch();
    const message={action:'send',commandId:randomUUID(),messageId:randomUUID(),body:'fixture'};
    await assert.rejects(send(initial,message));
    assert.equal((await exited())[0],51);
    const current=await launch(true);
    assert.equal(current.room,initial.room);
    assert.ok(current.token!==initial.token);
    const query={action:'refresh',commandId:message.commandId};
    assert.equal((await send({...current,token:initial.token},query)).status,403);
    const snapshot=await (await send(current,query)).json();
    assert.equal(snapshot.receipt.state,'acknowledged');
    assert.equal(snapshot.items.length,1);
    assert.equal(snapshot.items[0].messageId,message.messageId);
    assert.equal(snapshot.items[0].runId,undefined);
    assert.equal((await (await send(current,message)).json()).items.length,1);
    assert.equal((await send(current,{...message,body:'changed'})).status,409);
    const withdrawn={action:'withdraw',commandId:randomUUID(),messageId:randomUUID()};
    assert.equal((await (await send(current,withdrawn)).json()).receipt.state,'rejected');
    const fresh=await launch(true);
    assert.equal((await send(fresh,{...withdrawn,action:'send',body:'late'})).status,409);
    await close();
    const db=new DatabaseSync(join(root,'room.sqlite'));
    try {
      db.prepare("UPDATE lab_identity SET identity=json_set(identity,'$.checkoutId',?)").run(randomUUID());
    } finally { db.close(); }
    assert.equal(await launch(true),null);
    assert.equal((await exited())[0],1);
  });

test('lost execution owner invalidates approval and retains the checkout across restarts',
  {timeout:30000},async t=>{
    const {root,launch,send,crash}=fixture(t,'approval','');
    const connection=await launch();
    const message={action:'send',commandId:randomUUID(),messageId:randomUUID(),body:'fixture'};
    assert.equal((await send(connection,message)).status,200);
    const start={action:'start',commandId:message.commandId};
    const [first]=(await (await send(connection,start)).json()).items;
    const observer=new LocalRuntime({stateDir:join(root,'state')});
    try {
      while (!observer.pendingApproval(first.runId)) {
        assert.equal(observer.getRun(first.runId).ownershipRetained,false);
        await delay(40,null,{signal:t.signal});
      }
      assert.equal(observer.reconcile().length,0);
      assert.equal(observer.getRun(first.runId).state,'awaiting_approval');
      const [pending]=(await (await send(connection,{action:'refresh'})).json()).items;
      assert.equal(pending.notice.state,'awaiting_approval');
      assert.equal(pending.notice.unread,true);
      await crash();
      const restored=await launch(true);
      const [result]=(await (await send(restored,{action:'refresh'})).json()).items;
      assert.equal(result.runId,first.runId);
      assert.equal(result.attemptId,first.attemptId);
      assert.equal(result.state,'interrupted');
      assert.deepEqual(result.progress,['queued','running','awaiting_approval','interrupted']
        .map((state,i)=>({sequence:i+1,state})));
      assert.equal(result.through,4);
      assert.equal(result.ownershipRetained,true);
      assert.equal(observer.pendingApproval(first.runId),null);
      assert.equal(observer.getRun(first.runId).approvalState,'not_required');
      assert.equal(observer.getRun(first.runId).errorCode,'OWNER_LOST');
      const [duplicate]=(await (await send(restored,start)).json()).items;
      assert.deepEqual(duplicate,result);
      const old={action:'openNotice',ticket:pending.notice.ticket};
      assert.equal((await send({...restored,token:connection.token},old)).status,403);
      assert.deepEqual(await (await send(restored,old)).json(),{opened:null});
      assert.equal((await send(restored,{...old,action:'openNotice',approve:true})).status,409);
      const [fresh]=(await (await send(restored,{action:'refresh'})).json()).items;
      assert.equal(fresh.notice.unread,true);
      assert.equal(fresh.notice.state,'interrupted');
      assert.notEqual(fresh.notice.ticket,pending.notice.ticket);
      const open={action:'openNotice',ticket:fresh.notice.ticket};
      const a=await (await send(restored,open)).json();
      assert.deepEqual(await (await send(restored,open)).json(),a);
      assert.equal(a.opened.state,'interrupted');
      assert.doesNotMatch(JSON.stringify(a),/fixture|preview|body|approvalId/);
      const next={...message,commandId:randomUUID(),messageId:randomUUID()};
      assert.equal((await send(restored,next)).status,200);
      assert.equal((await send(restored,{...start,commandId:next.commandId})).status,409);
      const again=await launch(true);
      const [back]=(await (await send(again,{action:'refresh'})).json()).items;
      assert.deepEqual(back.notice,{...fresh.notice,unread:false});
      assert.equal((await send(again,{...start,commandId:next.commandId})).status,409);
      assert.equal(observer.listRuns().length,1);
      const events=observer.events(first.runId);
      for (const type of ['run_created','interrupted','ownership_retained']) {
        assert.equal(events.filter(event=>event.type===type).length,1);
      }
    } finally { await observer.close(); }
  });

test('room timeline pages recheck identity and recover a disconnected middle page without restarting',
  {timeout:30000},async t=>{
    const {launch,send}=fixture(t,'wait','pages');
    const connection=await launch();
    const commandId=randomUUID();
    const request=body=>send(connection,{commandId,...body});
    assert.equal((await request({action:'send',messageId:randomUUID(),body:'fixture'})).status,200);
    assert.equal((await request({action:'start'})).status,200);
    let entry;
    do {
      await delay(40,null,{signal:t.signal});
      [entry]= (await (await request({action:'refresh'})).json()).items;
    } while (entry.state==='queued');
    const {runId,attemptId}=entry;
    assert.equal(entry.through,302);
    assert.equal(entry.progress.length,100);
    const query={action:'progress',runId,attemptId,after:100};
    for (const patch of [{runId:randomUUID()},{attemptId:randomUUID()},{commandId:randomUUID()},
      ...[0,-1,1.5,'100',302,Number.MAX_SAFE_INTEGER+1].map(after=>({after}))]) {
      assert.equal((await request({...query,...patch})).status,409);
    }
    const history=[...entry.progress];
    for (const after of [100,200,300]) {
      if (after===200) await assert.rejects(request({...query,after}));
      const page=await (await request({...query,after})).json();
      assert.equal(page.runId,runId);
      assert.equal(page.attemptId,attemptId);
      assert.equal(page.through,302);
      assert.equal(page.progress.length,Math.min(100,302-after));
      history.push(...page.progress);
    }
    assert.deepEqual(history,Array.from({length:302},(_,i)=>({
      sequence:i+1,state:i===0?'queued':i%2?'running':'awaiting_approval'
    })));
    assert.equal((await request({action:'stop',runId,attemptId,cancelId:randomUUID()})).status,200);
  });

test('lab accepts only samples, verifies after restart and refuses damaged media', {timeout:30000},async t=>{
  const {root,launch,send,close}=fixture(t,'complete','');
  const initial=await launch();
  const packet={action:'send',commandId:randomUUID(),messageId:randomUUID(),body:'sample',
    sample:'application/octet-stream',data:'AAECA/8='};
  assert.equal((await send(initial,{...packet,data:'AAAA'})).status,409);
  assert.equal((await send(initial,packet)).status,200);
  const current=await launch(true);
  assert.equal((await (await send(current,packet)).json()).items.length,1);
  const request={action:'download',commandId:packet.commandId,messageId:packet.messageId};
  assert.equal((await send(current,{...request,messageId:randomUUID()})).status,409);
  assert.equal((await send(current,{action:'start',commandId:packet.commandId})).status,409);
  assert.equal((await (await send(current,request)).json()).data,packet.data);
  await close();
  const db=new DatabaseSync(join(root,'room.sqlite'));
  try { db.exec("UPDATE room_media SET envelope='broken'"); } finally { db.close(); }
  assert.equal((await send(await launch(true),request)).status,409);
});

test('exit after staging never publishes or runs a sample on restart', {timeout:30000},async t=>{
  const {launch,send,exited}=fixture(t,'complete','staged');
  const packet={action:'send',commandId:randomUUID(),messageId:randomUUID(),body:'sample',
    sample:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='};
  const first=await launch();
  await assert.rejects(send(first,packet));
  assert.equal((await exited())[0],54);
  const current=await launch(true);
  const call=action=>send(current,{action,commandId:packet.commandId,messageId:packet.messageId});
  assert.equal((await (await call('refresh')).json()).items.length,0);
  assert.equal((await call('download')).status,409);
  assert.equal((await (await call('withdraw')).json()).receipt.state,'rejected');
  assert.equal((await send(current,packet)).status,409);
});

test('only explicit resume publishes the original staged sample once, without a second upload',
  {timeout:30000},async t=>{
    const {launch,send,exited}=fixture(t,'complete','staged');
    const ids={commandId:randomUUID(),messageId:randomUUID()};
    const body='original caption';
    const initial=await launch();
    await assert.rejects(send(initial,{...ids,body,action:'send',sample:'application/octet-stream',data:'AAECA/8='}));
    assert.equal((await exited())[0],54);
    const connection=await launch(true);
    const refresh=async()=> (await send(connection,{...ids,action:'refresh'})).json();
    const {staged,items}=await refresh();
    assert.equal(items.length,0);
    assert.equal(staged.roomId,connection.room);
    assert.deepEqual((await refresh()).staged,staged);
    const request={...ids,action:'resume',body,packetDigest:staged.packetDigest};
    for (const change of [{messageId:randomUUID()},{commandId:randomUUID()},{body:'changed'},
        {packetDigest:'bad'},{data:'AAECA/8='}]) {
      assert.equal((await send(connection,{...request,...change})).status,409);
    }
    assert.equal((await refresh()).items.length,0);
    const pair=await Promise.all([send(connection,request),send(connection,request)]);
    assert.deepEqual(pair.map(r=>r.status).sort(),[200,409]);
    const accepted=await refresh();
    assert.equal(accepted.staged,null);
    assert.equal(accepted.items.length,1);
    assert.equal(accepted.items[0].body,body);
    assert.equal(accepted.items[0].runId,undefined);
    const again=await launch(true);
    assert.equal((await send(again,request)).status,409);
    assert.equal((await (await send(again,{...ids,action:'download'})).json()).data,'AAECA/8=');
  });

test('simulator resumes only the prepared fixture after losing the first chunk response',
  {timeout:30000},async t=>{
    const {launch,send,exited}=fixture(t,'complete','part');
    const initial=await launch();
    const ids={commandId:randomUUID(),messageId:randomUUID()};
    const body='fixture split';
    const prep={...ids,action:'prepare',sample:'fixture-large',body};
    assert.equal((await send(initial,{...prep,data:'unexpected'})).status,409);
    const {envelope,packetDigest}=await (await send(initial,prep)).json();
    const chunk=n=>({...ids,action:'part',packetDigest,offset:String(n),data:envelope.slice(n,n+65536)});
    assert.equal((await send(initial,{...chunk(0),data:'bad'})).status,409);
    await assert.rejects(send(initial,chunk(0)));
    assert.equal((await exited())[0],55);
    const current=await launch(true);
    const status=async()=> (await send(current,{...ids,action:'refresh'})).json();
    const snapshot=await status();
    assert.equal(snapshot.upload.offset,65536);
    assert.equal(snapshot.upload.total,envelope.length);
    assert.equal(snapshot.items.length,0);
    assert.equal(snapshot.staged,null);
    assert.equal((await send(current,{...ids,action:'resume',packetDigest,body})).status,409);
    assert.equal((await send(current,{...chunk(65536),packetDigest:'wrong'})).status,409);
    assert.equal((await send(current,{...chunk(65536),messageId:randomUUID()})).status,409);
    for (let offset=65536;offset<envelope.length;offset+=65536) {
      assert.equal((await send(current,chunk(offset))).status,200);
    }
    const ready=await status();
    assert.equal(ready.staged.packetDigest,packetDigest);
    assert.equal(ready.items.length,0);
    assert.equal((await send(current,{...ids,action:'resume',packetDigest,body})).status,200);
    const opened=await (await send(current,{...ids,action:'download'})).json();
    assert.equal(opened.sample,'fixture-large');
    assert.deepEqual(Buffer.from(opened.data,'base64'),Buffer.alloc(128*1024,42));
    assert.equal(opened.items.length,1);
    assert.equal(opened.items[0].runId,undefined);
  });

test('role changes only target the fixture peer and survive lost responses and stale updates',
  {timeout:30000},async t=>{
    const {launch,send}=fixture(t,'complete','role');
    const initial=await launch();
    const {member}=await (await send(initial,{action:'refresh'})).json();
    const {participantId}=member;
    assert.deepEqual(member,{participantId,role:'reader',revision:1});
    const update={action:'role',participantId,role:'writer',revision:'1'};
    for(const change of [{participantId:randomUUID()},{role:'owner'},{role:'removed'},
      {revision:'01'},{revision:1},{revision:'2'},{deviceId:randomUUID()},{role:'reader'}]) {
      assert.equal((await send(initial,{...update,...change})).status,409);
    }
    await assert.rejects(send(initial,update));
    const resumed=await launch(true);
    const state=async()=> (await (await send(resumed,{action:'refresh'})).json()).member;
    assert.deepEqual(await state(),{participantId,role:'writer',revision:2});
    const demote={...update,revision:'2',role:'reader'};
    const pair=await Promise.all([send(resumed,demote),send(resumed,demote)]);
    assert.deepEqual(pair.map(r=>r.status).sort(),[200,409]);
    assert.equal((await send(resumed,update)).status,409);
    assert.deepEqual(await state(),{participantId,role:'reader',revision:3});
  });

test('QR invitation only opens the selected lab once and cannot read messages',
  {timeout:30000},async t=>{
    const {launch,send,root}=fixture(t,'complete','',true);
    const ticket=await launch();
    assert.equal(existsSync(join(root,'lab.json')),false);
    assert.equal(ticket.token,undefined);
    assert.equal(ticket.kind,'organis-simulator-v1');
    assert.equal((await send({...ticket,token:ticket.invite},{action:'refresh'})).status,403);
    for (const invalid of [{room:randomUUID()},{host:randomUUID()},{invite:'0'.repeat(64)}]) {
      assert.equal((await redeem({...ticket,...invalid})).status,403);
    }
    const attempts=await Promise.all([redeem(ticket),redeem(ticket)]);
    assert.deepEqual(attempts.map(r=>r.status).sort(),[200,403]);
    const session=await attempts.find(r=>r.ok).json();
    assert.ok(session.token!==ticket.invite);
    assert.equal(session.room,ticket.room);
    assert.equal((await send(session,{action:'refresh'})).status,200);
    assert.equal((await redeem(ticket)).status,403);
    const fresh=await launch(true);
    assert.equal((await redeem({...ticket,port:fresh.port})).status,403);
    assert.equal((await send({...session,port:fresh.port},{action:'refresh'})).status,403);
    assert.equal((await redeem(fresh)).status,200);
  });
test('expired QR invitations never yield a session',{timeout:15000},async t=>{
  const expired=await fixture(t,'complete','expired',true).launch();
  assert.equal((await redeem(expired)).status,403);
});

function disconnect({port,host,room,unlink}) {
  return fetch('http://127.0.0.1:'+port+'/unlink',{method:'POST',redirect:'error',
    headers:{authorization:'Bearer '+unlink,'content-type':'application/json'},
    body:JSON.stringify({host,room}),signal:AbortSignal.timeout(5000)});
}
test('lost unlink response leaves only revocation retry and never restores access after restart',
  {timeout:30000},async t=>{
    const {launch,send,exited}=fixture(t,'complete','unlink',true);
    const invite=await launch();
    const session=await (await redeem(invite)).json();
    const {token,unlink,room,host}=session;
    assert.ok(token!==unlink && unlink!==invite.invite);
    for (const wrong of [{host:randomUUID()},{room:randomUUID()},{unlink:token},{unlink:invite.invite}]) {
      assert.equal((await disconnect({...session,...wrong})).status,403);
    }
    assert.equal((await send({...session,token:unlink},{action:'refresh'})).status,403);
    const commandId=randomUUID();
    const input={action:'send',commandId,messageId:randomUUID(),body:'fixture'};
    assert.equal((await send(session,input)).status,200);
    await assert.rejects(disconnect(session));
    for (const request of [{action:'refresh'},input,{action:'start',commandId},{action:'role'}]) {
      assert.equal((await send(session,request)).status,403);
    }
    assert.equal((await send({...session,token:'null'},{action:'refresh'})).status,403);
    assert.equal((await redeem(invite)).status,403);
    for (let i=0;i<2;i++) {
      checkProof(session,await (await disconnect(session)).json());
    }
    assert.equal(await launch(true),null);
    assert.equal((await exited())[0],56);
  });

function checkProof(session,proof) {
  const {host,room,verifyKey}=session;
  const {signature,...payload}=proof;
  assert.deepEqual(payload,{host,room,revoked:true});
  const key=createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',
    x:Buffer.from(verifyKey,'base64').toString('base64url')}});
  assert.ok(verify(null,Buffer.from('organis-lab-unlink-v1/'+host+'/'+room),key,Buffer.from(signature,'base64')));
}

test('a crash after unlink commit allows only the same signed receipt on repeated restarts',
  {timeout:30000},async t=>{
    const {root,launch,exited}=fixture(t,'complete','unlink-exit',true);
    const session=await (await redeem(await launch())).json();
    const receipt=join(root,'revoked.json');
    assert.equal(existsSync(receipt),false);
    await assert.rejects(disconnect(session));
    assert.equal((await exited())[0],57);
    let first;
    for (let i=0;i<2;i++) {
      assert.equal(await launch(true),null);
      assert.equal((await exited())[0],56);
      assert.equal(existsSync(join(root,'lab.json')),false);
      assert.equal(existsSync(join(root,'invite.json')),false);
      const evidence=JSON.parse(readFileSync(receipt,'utf8'));
      checkProof(session,evidence);
      if (first) assert.deepEqual(evidence,first);
      first=evidence;
      renameSync(receipt,join(root,randomUUID()));
    }
  });

test('a failed receipt write rolls back revocation and a later request can commit',
  {timeout:30000},async t=>{
    const {root,launch,send}=fixture(t,'complete','',true);
    const session=await (await redeem(await launch())).json();
    const db=new DatabaseSync(join(root,'room.sqlite'));
    try {
      db.exec("CREATE TRIGGER fail_proof BEFORE INSERT ON lab_receipts BEGIN SELECT RAISE(ABORT,'fixture'); END");
      assert.equal((await disconnect(session)).status,409);
      assert.equal(db.prepare('SELECT count(*) n FROM room_revocations').get().n,0);
      assert.equal((await send(session,{action:'refresh'})).status,200);
      db.exec('DROP TRIGGER fail_proof');
      checkProof(session,await (await disconnect(session)).json());
      assert.equal((await send(session,{action:'refresh'})).status,403);
    } finally { db.close(); }
  });

test('QR reader cannot start without an enrolled key even with a valid room token',{timeout:15000},async t=>{
  const {request,input,review}=await approvalLab(t,'',false);
  assert.equal((await review()).status,409);
  assert.equal((await request({action:'start',commandId:input.commandId})).status,409);
});
test('one signed QR launch binds the exact message and checkout, refusing replacements and replay',
  {timeout:30000},async t=>{
    const {request,review,signed}=await approvalLab(t);
    const prior=await (await review()).json();
    const grant=await (await review()).json();
    assert.equal((await request(signed(prior))).status,409);
    for (const field of ['host','room','commandId','messageId','body','projectId','checkoutId','taskId','nonce','expires']) {
      assert.equal((await request(signed(grant,{[field]:randomUUID()}))).status,409);
    }
    assert.equal((await request(signed(grant,{},generateKeyPairSync('ed25519').privateKey))).status,409);
    assert.equal((await request({...signed(grant),mode:'alternate'})).status,409);
    const attempt=signed(grant);
    const outcomes=await Promise.all([request(attempt),request(attempt)]);
    assert.deepEqual(outcomes.map(r=>r.status).sort(),[200,409]);
    assert.equal((await request(attempt)).status,409);
    assert.equal((await review()).status,409);
    const snapshot=await (await request({action:'refresh'})).json();
    assert.equal(snapshot.items.length,1);
    assert.ok(snapshot.items[0].runId);
  });
test('revoked or expired pending QR approvals cannot enqueue',{timeout:30000},async t=>{
  for (const drop of ['expired-start','']) {
    const {request,review,signed,session}=await approvalLab(t,drop);
    const start=signed(await (await review()).json());
    if (!drop) assert.equal((await disconnect(session)).status,200);
    assert.equal((await request(start)).status,drop?409:403);
  }
});

test('QR steering requires its own signature and survives a lost receipt without replay',{timeout:25000},async t=>{
  const {session,request,input,review,signed,signReview}=await approvalLab(t,'lost-steer',true,'wait');
  const start=signed(await (await review()).json());
  const {items:[{commandId,runId,attemptId}]}=await (await request(start)).json();
  const target={commandId,runId,attemptId,steerId:randomUUID()};
  const text='합성 추가 지시';
  const status=async()=> (await request({...target,action:'steerStatus'})).json();
  assert.equal((await status()).status,'unseen');
  const until=Date.now()+10000;
  const approve=async()=>{
    let response;
    do {
      assert.ok(Date.now()<until);
      response=await request({...target,action:'reviewSteer',text});
      if (response.status===409) await delay(30);
    } while (response.status===409);
    assert.equal(response.status,200);
    const {projectId,checkoutId,taskId,nonce,expires}=await response.json();
    const hash=createHash('sha256').update(text).digest('hex');
    const signature=signReview(Buffer.from(['organis-lab-codex-steer-v1',session.host,session.room,
      commandId,runId,attemptId,target.steerId,hash,projectId,checkoutId,taskId,nonce,expires].join('/')));
    return {...target,action:'steer',text,nonce,signature};
  };
  while ((await (await request({action:'refresh'})).json()).items[0].state!=='running') {
    assert.ok(Date.now()<until); await delay(30);
  }
  const first=await approve();
  assert.equal((await request({...first,signature:start.signature})).status,409);
  assert.equal((await request({...first,text:'different'})).status,409);
  assert.equal((await status()).status,'unseen');
  const attempt=await approve();
  await assert.rejects(request(attempt),/fetch failed/);
  while ((await status()).status!=='accepted') {
    assert.ok(Date.now()<until); await delay(30);
  }
  assert.equal((await request(attempt)).status,409);
  assert.equal((await request({...target,action:'reviewSteer',text})).status,409);
  const stop=await signedStop({session,request,signReview},{commandId,runId,attemptId});
  assert.equal((await request(stop)).status,200);
});

test('completed run exposes only approved children and committed paths after restart',{timeout:30000},async t=>{
  const {launch,send,close}=fixture(t,'complete');
  const session=await launch();
  const commandId=randomUUID();
  await send(session,{action:'send',commandId,messageId:randomUUID(),body:'fixture'});
  const {items:[{runId,attemptId}]}=await (await send(session,{action:'start',commandId})).json();
  const request={commandId,runId,attemptId,action:'details'};
  const until=Date.now()+12000;
  while ((await (await send(session,{action:'refresh'})).json()).items[0].state!=='completed') {
    assert.ok(Date.now()<until); await delay(50);
  }
  const response=await send(session,request);
  assert.equal(response.status,200);
  const {details}=await response.json();
  assert.deepEqual(details.children.map(child=>child.title),['모바일 결과 확인']);
  assert.deepEqual(details.range.files,[{kind:'A',path:'Sample.swift'}]);
  assert.doesNotMatch(JSON.stringify(details),/hidden|fixture|workspace|session|answer/i);
  for (const changes of [{runId:randomUUID()},{attemptId:randomUUID()},{paths:['hidden.txt']}])
    assert.equal((await send(session,{...request,...changes})).status,409);
  await close();
  const resumed=await launch(true);
  assert.deepEqual((await (await send(resumed,request)).json()).details,details);
});

test('QR room requires explicit selection and reopens after a lost create response', {timeout:30000},async t=>{
  const {launch,send}=fixture(t,'complete','create-lost',true);
  const first=await (await redeem(await launch())).json();
  const {host,room}=first;
  const create={action:'createRoom',host,room};
  const preview={items:[],reserved:{host,room}};
  const read=async session=>(await send(session,{action:'refresh'})).json();
  assert.deepEqual(await read(first),preview);
  const current=await (await redeem(await launch(true))).json();
  assert.equal((await send({...current,token:first.token},create)).status,403);
  for (const invalid of [{...create,host:randomUUID()},{...create,room:randomUUID()},
    {...create,role:'writer'},{action:'send',commandId:randomUUID(),messageId:randomUUID(),body:'fixture'}]) {
    assert.equal((await send(current,invalid)).status,409);
  }
  assert.deepEqual(await read(current),preview);
  await assert.rejects(send(current,create));
  const {member}=await read(current);
  assert.equal(member.role,'reader');
  assert.equal(member.revision,1);
  const role={action:'role',participantId:member.participantId,role:'writer',revision:'1'};
  const changed=await (await send(current,role)).json();
  assert.equal(changed.member.role,'writer');
  assert.equal(changed.member.revision,2);
  assert.deepEqual((await (await send(current,create)).json()).member,changed.member);
  const next=await (await redeem(await launch(true))).json();
  assert.deepEqual((await read(next)).member,changed.member);
});

async function signedStop({session,request,signReview},{commandId,runId,attemptId}) {
  const target={commandId,runId,attemptId,cancelId:randomUUID()};
  const response=await request({...target,action:'reviewStop'});
  assert.equal(response.status,200);
  const {projectId,checkoutId,taskId,nonce,expires}=await response.json();
  const signature=signReview(Buffer.from(['organis-lab-codex-stop-v1',session.host,session.room,
    commandId,runId,attemptId,target.cancelId,projectId,checkoutId,taskId,nonce,expires].join('/')));
  return {...target,action:'stop',nonce,signature};
}

test('QR stop needs a separate current signature and a lost receipt never permits replay',{timeout:30000},async t=>{
  const lab=await approvalLab(t,'lost-stop',true,'wait');
  const {request,review,signed}=lab;
  const start=signed(await (await review()).json());
  const {items:[item]}=await (await request(start)).json();
  const stale=await signedStop(lab,item);
  const stop=await signedStop(lab,item);
  for (const invalid of [stale,{...stop,signature:undefined},{...stop,signature:start.signature},
    ...['runId','attemptId','commandId','cancelId','nonce'].map(k=>({...stop,[k]:randomUUID()}))]) {
    assert.equal((await request(invalid)).status,409);
  }
  await assert.rejects(request(stop),/fetch failed/);
  assert.equal((await request(stop)).status,409);
  const until=Date.now()+10000;
  while ((await (await request({action:'refresh'})).json()).items[0].state!=='cancelled') {
    assert.ok(Date.now()<until);
    await delay(50);
  }
  const {commandId,runId,attemptId,cancelId}=stop;
  assert.equal((await request({action:'reviewStop',commandId,runId,attemptId,cancelId})).status,409);
});

test('QR stop cannot use expired or revoked approvals',{timeout:30000},async t=>{
  for (const drop of ['expired-stop','']) {
    const lab=await approvalLab(t,drop,true,'wait');
    const {request,review,signed,session}=lab;
    const {items:[item]}=await (await request(signed(await (await review()).json()))).json();
    const stop=await signedStop(lab,item);
    if (!drop) assert.equal((await disconnect(session)).status,200);
    assert.equal((await request(stop)).status,drop?409:403);
  }
});

test('one task from evidence through pressure, controller loss and signed mobile result',{timeout:60000},async t=>{
  const {invite,query,send}=await recoveredRoom(t);
  const session=await (await redeem(invite)).json();
  const result=await (await send(session,query)).json();
  assert.equal(result.items.length,1);
  assert.equal(result.items[0].runId,query.runId);
  assert.equal(result.result.answer,'Verified sum through 10: 55');
  assert.equal(result.result.attemptId,query.attemptId);
});
