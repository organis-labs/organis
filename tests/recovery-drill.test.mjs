import test from 'node:test';
import assert from 'node:assert/strict';
import {objectives,drill} from '../scripts/recovery-drill.mjs';

test('recovery targets require a verified result even inside the time limits',()=>{
  const day=86400000;
  assert.deepEqual(objectives(day,2*day,true),{lossWindowMs:day,recoveryMs:2*day,
    verified:true,within24h:true,within48h:true});
  assert.equal(objectives(day+1,0,true).within24h,false);
  assert.equal(objectives(0,2*day+1,true).within48h,false);
  assert.equal(objectives(0,0,false).within24h,false);
  assert.equal(objectives(0,0,false).within48h,false);
  for (const bad of [-1,0.1,NaN,null,Infinity]) {
    assert.throws(()=>objectives(bad,0,true));
    assert.throws(()=>objectives(0,bad,true));
  }
  assert.throws(()=>objectives(0,0,'yes'));
});

test('a fresh target blocks partial recovery and can search after the missing attachment returns',async()=>{
  const report=await drill();
  assert.equal(report.synthetic,true);
  assert.deepEqual(report.counts,{record:100,attachment:1,positions:101});
  assert.ok(report.interrupted.outages>0);
  assert.equal(report.interrupted.reads,0);
  assert.equal(report.interrupted.retained,100);
  assert.equal(report.interrupted.downgradeBlocked,true);
  assert.equal(report.attachmentBytes,90112);
  assert.deepEqual(report.unlocks,{approved:4,cancelled:1});
  assert.equal(report.missingAttachment.verified,false);
  assert.equal(report.afterRetry.verified,true);
  assert.ok(report.afterRetry.recoveryMs>=report.missingAttachment.recoveryMs+report.searchMs);
  assert.ok(report.afterRetry.lossWindowMs>=report.uploadDelayMs);
  assert.ok(!JSON.stringify(report).includes('Synthetic recovery'));
});
