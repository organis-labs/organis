import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {recallProject} from '../apps/cli/src/project-recall.mjs';

test('CLI recall is opt-in, bounded and scoped to reviewed project evidence',t=>{
  const dir=mkdtempSync(join(tmpdir(),'organis-recall-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const run=(args,input)=>JSON.parse(execFileSync(process.execPath,
    ['apps/cli/src/main.mjs','project',...args,'--state-dir',join(dir,'state'),'--json'],
    {input:JSON.stringify(input),encoding:'utf8',stdio:['pipe','pipe','pipe']}));
  const realm=randomUUID();
  function setup(name) {
    const folder=join(dir,name);
    mkdirSync(folder);
    const id=run(['add',folder]).project.id;
    run(['new-project',id,realm]);
    const task=run(['new-task',id,'First']).taskId;
    return {id,task};
  }
  const local=setup('home'),foreign=setup('separate');
  function record({id,task},decision,result,unresolved=['retry']) {
    const eventId=randomUUID();
    run(['record-memory',id,task],{eventId,status:'interrupted',files:['private-path'],
      verification:{command:'private-command',result},unresolved,next:['private-step'],
      decision,rationale:'review',goal:'cache',commit:'a'.repeat(40),changes:'clean'});
    return eventId;
  }
  const previous=record(local,'obsolete','pass');
  const current=record(local,'캐시 처리','fail');
  const second=run(['new-task',local.id,'Other']).taskId;
  run(['link-task',local.id,local.task,second,'parent']);
  const related=record({...local,task:second},'linked','pass');
  const hidden=record(foreign,'private-data','pass');
  const preview=(input={})=>run(['recall',local.id,local.task],{query:'cache',byteBudget:4096,...input});
  assert.deepEqual(preview(),[]);
  const hits=preview({automatic:true});
  assert.deepEqual(hits.map(hit=>hit.eventId),[related,current]);
  assert.equal(hits[0].reason.linked,true);
  assert.equal(hits[1].reason.verified,false);
  assert.equal(hits[1].reason.unresolvedCount,1);
  assert.equal(hits[1].reason.omittedUnresolved,0);
  assert.ok(!JSON.stringify(hits).includes('private-'));
  assert.deepEqual(preview({selected:[hidden]}),[]);
  assert.deepEqual(preview({selected:[previous]}).map(hit=>hit.eventId),[previous]);
  const past=preview({selected:[previous]})[0];
  assert.equal(past.reason.superseded,true);
  assert.equal(past.reason.previousVerification,'pass');
  assert.equal(past.reason.verified,false);
  assert.ok(!JSON.stringify(past).includes(current));
  assert.ok(!JSON.stringify(past).includes('캐시 처리'));
  assert.deepEqual(preview({automatic:true,dismissed:[current,related]}),[]);
  const size=Buffer.byteLength(JSON.stringify(hits));
  assert.deepEqual(preview({automatic:true,byteBudget:size}),hits);
  assert.ok(Buffer.byteLength(JSON.stringify(preview({automatic:true,byteBudget:size-1})))<size);
  assert.throws(()=>preview({automatic:true,selected:[current]}));
  assert.throws(()=>preview({automatic:'true'}));
  assert.throws(()=>preview({automatic:true,endpoint:'remote'}));
  const separate=run(['new-task',local.id,'Unlinked']).taskId;
  const extra=record({...local,task:separate},'build delayed','pass');
  const strict={automatic:true,query:'build error',matchAll:true};
  assert.ok(!preview(strict).some(hit=>hit.eventId===extra));
  const multilingual={...strict,query:'빌드 지연',alternatives:['build delayed']};
  const translated=preview(multilingual).find(hit=>hit.eventId===extra);
  assert.deepEqual(translated.reason.alternative,['build','delayed']);
  assert.ok(!preview({...multilingual,byteBudget:2}).length);
  assert.throws(()=>preview({selected:[extra],alternatives:['build']}));
  const omitted=record({...local,task:separate},'notice','pass',
    ['x'.repeat(321)+' private-marker','승인 대기 Ｒ７']);
  const find=(options={})=>preview({automatic:true,query:'notice 승인 r7',matchAll:true,...options})
    .find(hit=>hit.eventId===omitted);
  const found=find();
  assert.ok(found);
  assert.equal(found.reason.omittedUnresolved,2);
  assert.equal(found.reason.matchedOmitted,true);
  assert.deepEqual(found.reason.matches,['notice','승인','r7']);
  assert.ok(!JSON.stringify(found).includes('private-marker'));
  assert.ok(!found.text.includes('대기'));
  assert.equal(find({query:'승인 missing'}),undefined);
  assert.equal(find({query:'missing',alternatives:['승인']}),undefined);
  assert.equal(find({dismissed:[omitted]}),undefined);
  assert.equal(find({byteBudget:2}),undefined);
  assert.equal(find({query:'notice'}).reason.matchedOmitted,undefined);
  const long=record({...local,task:separate},'Deploy'.padEnd(640,' ')+'금지 until private-marker','pass',[]);
  const seek=opts=>preview({automatic:true,query:'deploy 금지',matchAll:true,...opts})
    .find(hit=>hit.eventId===long);
  const match=seek({});
  assert.deepEqual(match.reason.omittedFields,['decision']);
  assert.equal(match.reason.matchedOmitted,true);
  assert.deepEqual(match.reason.matches,['deploy','금지']);
  assert.doesNotMatch(match.text,/Deploy|private-marker|금지/);
  assert.equal(seek({query:'absent',alternatives:['금지']}),undefined);
  assert.equal(seek({dismissed:[long]}),undefined);
  assert.equal(seek({byteBudget:2}),undefined);
  assert.throws(()=>preview({automatic:true,matchAll:'true'}));
  const failure=record(local,'retry failed','fail');
  const recovered=record(local,'recovered','pass');
  record(foreign,'private failure','fail');
  const failures=opts=>preview({automatic:true,latestFailure:true,...opts});
  assert.equal(preview({automatic:true}).find(hit=>hit.taskId===local.task).eventId,recovered);
  const [hit]=failures();
  assert.deepEqual(failures().map(row=>row.eventId),[failure]);
  assert.equal(hit.reason.latestFailure,true);
  assert.equal(hit.reason.superseded,true);
  assert.equal(hit.reason.previousVerification,'fail');
  assert.equal(hit.reason.verified,false);
  assert.doesNotMatch(JSON.stringify(hit),/private|recovered/);
  assert.deepEqual(failures({dismissed:[failure]}),[]);
  assert.deepEqual(failures({byteBudget:2}),[]);
  assert.throws(()=>preview({latestFailure:true,selected:[current]}));
  assert.throws(()=>failures({latestFailure:'true'}));
});

test('a link lost before publication discards the entire preview',async()=>{
  const registry={projectTasks:async()=>({binding:{realmId:'a',logicalProjectId:'b'},relatedTasks:[],
    candidates:[{realmId:'a',logicalProjectId:'b',taskId:'t',eventId:'e',text:'fixture'}]}),
    directoryIdentity(){ throw new Error('Revoked'); }};
  await assert.rejects(recallProject(registry,'p','t',{query:'fixture',byteBudget:500,automatic:true}),/Revoked/);
});
