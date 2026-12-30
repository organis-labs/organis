// Preload the synthetic app server only in the isolated coordinator process.
async function rehearse() {
  const {default:assert}=await import('node:assert/strict');
  const {randomUUID}=await import('node:crypto');
  const {DatabaseSync}=await import('node:sqlite');
  const {execFileSync}=await import('node:child_process');
  const {join}=await import('node:path');
  const {setTimeout:delay}=await import('node:timers/promises');
  const {LocalRuntime}=await import('../../packages/runtime/src/execution.mjs');
  const {ProjectRegistry}=await import('../../packages/runtime/src/projects.mjs');
  const {mobileRoom}=await import('../../packages/runtime/src/mobile-room.mjs');
  const {mobileOutbox}=await import('../../packages/runtime/src/mobile-outbox.mjs');
  const root=process.env.HOME, scenario=process.env.ORGANIS_TEST_CODEX_SCENARIO;
  const stateDir=join(root,'state'),workspace=join(root,'project');
  execFileSync('git',['init','-q','-b','main',workspace]);
  const registry=new ProjectRegistry(stateDir);
  const runtime=new LocalRuntime({stateDir});
  const host=new DatabaseSync(join(root,'room.sqlite')),phone=new DatabaseSync(':memory:');
  try {
    const {id}=await registry.addProject(workspace);
    const link=await registry.bindCheckout(id,randomUUID());
    const {taskId}=await registry.projectTasks(id,'create',['Synthetic']);
    const scope={realmId:link.realmId,logicalProjectId:link.logicalProjectId,
      ownerHostId:link.hostId,deviceId:randomUUID(),pairingId:randomUUID(),
      roomId:randomUUID(),participantId:randomUUID()};
    const client=mobileOutbox(phone,scope,()=>true);
    const commandId=randomUUID();
    client.draft(commandId,'synthetic');
    const packet=client.take(commandId);
    let role='owner',granted=false,readResult=false;
    const control={runtime,launch:{projectId:id,checkoutId:link.checkoutId,taskId,executable:process.execPath},
      authorize:(_scope,action,target)=>granted &&
      (['read-run','stop-run','start-run','read-notice','steer-run','read-steer'].includes(action) || (action==='read-result' && readResult)) && target.taskId===taskId &&
      target.checkoutId===link.checkoutId && target.digest===packet.digest};
    const connect=()=>mobileRoom(host,scope,()=>role,control);
    const room=connect();
    room.create();
    client.reconcile(room.accept(packet));
    await assert.rejects(room.startRun(commandId));
    granted=true;
    role='reader';
    await assert.rejects(room.startRun(commandId));
    role='writer';
    const startOnly=mobileRoom(host,scope,()=>role,{...control,authorize:(_,action)=>action==='start-run'});
    await assert.rejects(startOnly.startRun(commandId));
    const edit=host.prepare('UPDATE room_entries SET body=? WHERE command=?');
    edit.run('changed',commandId);
    await assert.rejects(room.startRun(commandId));
    edit.run(packet.body,commandId);
    if (scenario==='revoked') {
      const started=room.startRun(commandId);
      connect().revokePairing();
      await assert.rejects(started);
      assert.equal(runtime.listRuns().length,0);
      return;
    }
    const pending=room.startRun(commandId);
    granted=false;
    await assert.rejects(pending);
    assert.equal(runtime.listRuns().length,0);
    granted=true;
    const wrong=mobileRoom(host,scope,()=>role,{...control,authorize:()=>true,
      launch:{...control.launch,checkoutId:randomUUID()}});
    await assert.rejects(wrong.startRun(commandId));
    assert.equal(runtime.listRuns().length,0);
    const [first,second]=await Promise.all([room.startRun(commandId),connect().startRun(commandId)]);
    assert.equal(first.runId,second.runId);
    assert.equal(first.attemptId,second.attemptId);
    assert.equal(runtime.listRuns().length,1);
    const run=runtime.getRun(first.runId);
    assert.equal(run.scope,'read-only');
    assert.equal(runtime.events(run.id)[0].messageDigest,packet.digest);
    assert.equal(runtime.boundRoomRun(commandId,scope,'0'.repeat(64)),null);
    const resultRequest={commandId,runId:run.id,attemptId:run.attemptId};
    if (scenario==='complete') {
      assert.equal((await runtime.wait(run.id,{timeoutMs:10000})).state,'completed');
      const after=await connect().startRun(commandId);
      assert.equal(after.state,'completed');
      const timeline=room.runProgress(resultRequest);
      assert.deepEqual(timeline,{...after,through:3,progress:[
        {sequence:1,state:'queued'},{sequence:2,state:'running'},{sequence:3,state:'completed'}]});
      assert.throws(()=>room.runProgress({...resultRequest,runId:randomUUID()}));
      assert.throws(()=>room.runProgress({...resultRequest,attemptId:randomUUID()}));
      assert.throws(()=>room.runResult(resultRequest));
      assert.ok(!JSON.stringify(after).includes('SYNTHETIC_ANSWER'));
      readResult=true;
      assert.throws(()=>room.runResult({...resultRequest,attemptId:randomUUID()}));
      assert.deepEqual(connect().runResult(resultRequest),{...resultRequest,answer:'SYNTHETIC_ANSWER'});
      const child=await registry.projectTasks(id,'create',['Direct child']);
      const indirect=await registry.projectTasks(id,'create',['Another task']);
      await registry.projectTasks(id,'link',[taskId,child.taskId,'parent']);
      await registry.projectTasks(id,'link',[child.taskId,indirect.taskId,'parent']);
      let permitted=true, selected={children:[child]};
      const detailRoom=mobileRoom(host,scope,()=>role,{...control,registry,reviewDetails:()=>selected,
        authorize:(s,action,target)=>action==='read-details'?permitted:control.authorize(s,action,target)});
      await assert.rejects(room.runDetails(resultRequest));
      assert.deepEqual(await detailRoom.runDetails(resultRequest),{...resultRequest,children:[child],range:null});
      const inflight=detailRoom.runDetails(resultRequest);
      permitted=false;
      await assert.rejects(inflight);
      permitted=true;
      const stale=detailRoom.runDetails(resultRequest);
      selected={children:[]};
      await assert.rejects(stale);
      for (const children of [[indirect],[child,child],[{...child,title:'Unreviewed'}]]) {
        selected={children};
        await assert.rejects(detailRoom.runDetails(resultRequest));
      }
      selected={children:[child]};
      const revoked=detailRoom.runDetails(resultRequest);
      room.revokePairing();
      await assert.rejects(revoked);
      assert.throws(()=>room.runProgress(resultRequest));
      assert.throws(()=>room.runResult(resultRequest));
      assert.equal(after.attemptId,first.attemptId);
      assert.equal(runtime.listRuns().length,1);
      return;
    }
    const ready=scenario==='approval'?'approval_requested':'codex_turn_started';
    const until=Date.now()+12000;
    while (!runtime.events(run.id).some(e=>e.type===ready)) {
      assert.ok(Date.now()<until,'runtime did not start');
      await delay(30);
    }
    for (const name of ['realmId','logicalProjectId','ownerHostId','roomId','participantId']) {
      assert.equal(runtime.boundRoomRun(commandId,{...scope,[name]:randomUUID()},packet.digest),null);
    }
    readResult=true;
    assert.throws(()=>room.runResult(resultRequest));
    const original=room.runNotice(commandId);
    if (scenario==='approval') {
      assert.equal(original.state,'awaiting_approval');
      assert.equal(original.unread,true);
      assert.deepEqual(connect().runNotice(commandId),original);
      granted=false;
      assert.throws(()=>room.openRunNotice(original.ticket));
      granted=true;
      assert.equal(room.runNotice(commandId).unread,true);
    } else assert.equal(original,null);
    const steer={...resultRequest,steerId:randomUUID(),text:'합성 추가 지시'};
    const request={...resultRequest,cancelId:randomUUID()};
    granted=false;
    await assert.rejects(room.stopRun(request));
    assert.throws(()=>room.runProgress(resultRequest));
    granted=true;
    role='reader';
    await assert.rejects(room.stopRun(request));
    role='writer';
    const viewOnly=mobileRoom(host,scope,()=>role,{runtime,authorize:(_,action)=>action==='read-run'});
    assert.equal(viewOnly.runStatus(commandId).runId,run.id);
    await assert.rejects(viewOnly.stopRun(request));
    await assert.rejects(room.stopRun({...request,attemptId:randomUUID()}));
    await assert.rejects(room.stopRun({...request,runId:randomUUID()}));
    const stranger=mobileRoom(host,{...scope,pairingId:randomUUID()},()=>role,control);
    await assert.rejects(stranger.stopRun(request));
    const lookup={...resultRequest,steerId:steer.steerId};
    assert.throws(()=>viewOnly.steerStatus(lookup));
    assert.throws(()=>room.steerStatus({...lookup,attemptId:randomUUID()}));
    assert.equal(room.steerStatus(lookup).status,'unseen');
    assert.throws(()=>viewOnly.steerRun(steer));
    assert.throws(()=>stranger.steerRun(steer));
    assert.throws(()=>room.steerRun({...steer,attemptId:randomUUID()}));
    assert.throws(()=>room.steerRun({...steer,text:' '}));
    assert.throws(()=>room.steerRun({...steer,steerId:commandId}));
    role='reader';
    assert.throws(()=>room.steerRun(steer));
    role='writer';
    if (scenario==='approval') assert.throws(()=>room.steerRun(steer));
    if (scenario==='steer-complete') {
      room.steerRun(steer);
      assert.equal((await runtime.wait(run.id,{timeoutMs:8000})).state,'completed');
      const observer=new LocalRuntime({stateDir});
      try {
        const fresh=mobileRoom(host,scope,()=>role,{...control,runtime:observer});
        assert.equal(fresh.steerStatus(lookup).status,'accepted');
        assert.equal(fresh.runResult(resultRequest).answer,'SYNTHETIC_STEER_RESULT');
        assert.equal(fresh.steerRun(steer).status,'accepted');
        assert.throws(()=>fresh.steerRun({...steer,steerId:randomUUID()}));
        assert.equal(observer.listRuns().length,1);
        fresh.revokePairing();
        assert.throws(()=>fresh.steerStatus(lookup));
      } finally { await observer.close(); }
      return;
    }
    if (scenario==='wait' || scenario==='steer-mismatch') {
      assert.equal(room.steerRun(steer).status,'unknown');
      assert.equal(connect().steerRun(steer).status,'unknown');
      assert.throws(()=>room.steerRun({...steer,text:'different'}));
      assert.throws(()=>room.steerRun({...steer,steerId:randomUUID()}));
      if (scenario==='wait') {
        while (connect().steerStatus(lookup).status!=='accepted') {
          assert.ok(Date.now()<until,'steer acknowledgement missing');
          await delay(30);
        }
      } else {
        await delay(250);
        assert.equal(connect().steerStatus(lookup).status,'unknown');
      }
      const events=runtime.events(run.id);
      assert.equal(events.filter(e=>e.type==='steer_requested').length,1);
      assert.equal(JSON.stringify(events).includes(steer.text),false);
    }
    assert.equal(runtime.getRun(run.id).cancelRequestedAt,null);
    assert.equal(room.runStatus(commandId).state,scenario==='approval'?'awaiting_approval':'running');
    await Promise.all([room.stopRun(request),connect().stopRun(request)]);
    const stopped=await runtime.wait(run.id,{timeoutMs:8000});
    const result=connect().runStatus(commandId);
    assert.equal(result.state,scenario==='unconfirmed'?'interrupted':'cancelled');
    assert.equal(result.state,stopped.state);
    const latest=connect().runNotice(commandId);
    assert.equal(latest.state,result.state);
    assert.throws(()=>viewOnly.openRunNotice(latest.ticket));
    if (original) {
      assert.equal(room.openRunNotice(original.ticket),null);
      assert.notEqual(latest.ticket,original.ticket);
    }
    assert.equal(room.runNotice(commandId).unread,true);
    assert.equal(stranger.openRunNotice(latest.ticket),null);
    assert.equal(room.openRunNotice(latest.ticket).state,result.state);
    assert.equal(connect().runNotice(commandId).unread,false);
    const timeline=viewOnly.runProgress(resultRequest);
    const expected=['queued','running',...(scenario==='approval'?['awaiting_approval']:[]),'cancelling',result.state];
    assert.deepEqual(timeline.progress,expected.map((state,i)=>({sequence:i+1,state})));
    assert.equal(timeline.through,expected.length);
    assert.throws(()=>room.runResult(resultRequest));
    assert.equal(runtime.pendingApproval(run.id),null);
    assert.equal(runtime.events(run.id).filter(e=>e.type==='cancel_requested').length,1);
    assert.deepEqual(Object.keys(result).sort(),['attemptId','commandId','ownershipRetained','runId','state','taskId']);
    assert.equal(room.history().length,1);
    assert.throws(()=>room.steerRun({...steer,steerId:randomUUID()}));
    room.revokePairing();
    assert.throws(()=>room.openRunNotice(latest.ticket));
    assert.throws(()=>room.steerRun(steer));
    assert.throws(()=>room.runStatus(commandId));
    await assert.rejects(room.stopRun(request));
  } finally {
    await runtime.close();
    registry.close();
    host.close();
    phone.close();
  }
}

await rehearse();
