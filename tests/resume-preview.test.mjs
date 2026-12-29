import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {resumePreview} from '../packages/runtime/src/resume-preview.mjs';

test('only the original host, provider and checkout can propose local session reuse',()=>{
  const hostId=randomUUID(), checkoutId=randomUUID(), taskId=randomUUID();
  const session={originHostId:hostId,provider:'codex',sessionId:'PRIVATE_FIXTURE'};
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
