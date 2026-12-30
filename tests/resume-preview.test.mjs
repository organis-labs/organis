import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {resumePreview,withGuidance} from '../packages/runtime/src/resume-preview.mjs';

test('only the original host, provider and checkout can propose local session reuse',()=>{
  const hostId=randomUUID(), checkoutId=randomUUID(), taskId=randomUUID();
  const session={originHostId:hostId,provider:'codex',sessionId:'PRIVATE_FIXTURE',resumable:true};
  const history={binding:{hostId,checkoutId},tasks:[{taskId}],
    runs:[{taskId,checkoutId,state:'completed',session}],
    memory:[{taskId,comparison:'same-commit',latest:{verification:{result:'pass'}}}]};
  const local=resumePreview(history,taskId,hostId,'codex');
  assert.equal(local.route,'original-session');
  assert.equal(local.writeAllowed,false);
  assert.ok(!JSON.stringify(local).includes(session.sessionId));
  assert.equal(resumePreview(history,taskId,randomUUID(),'codex').route,'new-session');
  assert.equal(resumePreview(history,taskId,hostId,'claude').route,'new-session');
  history.binding.checkoutId=randomUUID();
  history.runs[0].state='running';
  const other=resumePreview(history,taskId,hostId,'codex');
  assert.equal(other.route,'new-session');
  assert.ok(other.blockers.includes('reconcile-ownership'));
  assert.throws(()=>resumePreview(history,randomUUID(),hostId,'codex'));
});

test('missing resume evidence or a newer ephemeral attempt cannot select an older session',()=>{
  const hostId=randomUUID(),checkoutId=randomUUID(),taskId=randomUUID();
  const session={originHostId:hostId,provider:'codex',sessionId:'PRIVATE_LOCAL'};
  const last={taskId,checkoutId,state:'completed',session};
  const older={...last,session:{...session,resumable:true}};
  const history={binding:{hostId,checkoutId},tasks:[{taskId}],runs:[last,older],memory:[]};
  for (const change of [{},{resumable:false},{resumable:'true'},{resumable:true,sessionId:' '}]) {
    last.session={...session,...change};
    const local=resumePreview(history,taskId,hostId,'codex');
    assert.equal(local.route,'new-session');
    assert.equal(local.routeReason,'session-reuse-unavailable');
    assert.equal(local.writeAllowed,false);
    assert.ok(!JSON.stringify(local).includes(session.sessionId));
    assert.equal(resumePreview(history,taskId,randomUUID(),'codex').routeReason,undefined);
  }
});

test('resume guidance separates saved checks from local revision evidence without exposing paths',()=>{
  const taskId=randomUUID(),hostId=randomUUID(),checkoutId=randomUUID();
  const history={binding:{hostId,checkoutId},tasks:[{taskId}],runs:[],memory:[]};
  const remote=randomUUID();
  const local={path:'PRIVATE_PATH',commit:'a'.repeat(40),dirty:false};
  const latest={verification:{command:'PRIVATE_COMMAND',result:'pass'},changes:'sha256:'+'b'.repeat(64)};
  for (const [issue,comparison,record,checkout] of [
    ['missing-record','unknown',null,local],
    ['missing-head','unknown',latest,{...local,commit:null}],
    ['incomplete-index','unknown',latest,{...local,incompleteIndex:true}],
    ['different-commit','different-commit',latest,local],
    ['missing-patch','transfer-required',latest,local],
    ['local-edits','transfer-required',{...latest,changes:'clean'},{...local,dirty:true}]
  ]) {
    history.memory=record?[{taskId,comparison,latest:record}]:[];
    const report=withGuidance(resumePreview(history,taskId,remote,'claude',checkout));
    assert.equal(report.codeIssue,issue);
    assert.equal(report.recordedCheck,record?'pass':'unknown');
    assert.equal(report.writeAllowed,false);
    assert.ok(report.blockers.includes('compare-target-checkout'));
    assert.ok(report.resolutions.find(r=>r.code==='reconcile-code-and-patch')?.action);
    assert.doesNotMatch(JSON.stringify(report),/PRIVATE_|sha256:|a{40}/);
  }
});
