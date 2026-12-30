import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {reviewTrials} from '../scripts/review-summaries.mjs';
import {samples} from '../scripts/summary-samples.mjs';
import {localSummary} from '../packages/runtime/src/local-summary.mjs';

async function batches() {
  const grant={tool:'local-ai',stage:'review',reads:['fixture'],writes:[],digest:'a'.repeat(64)};
  const batches={a:[],b:[]};
  for (const [alias,rows] of Object.entries(batches)) {
    for (const text of samples) for (const style of ['brief','structured']) {
      const candidate=await localSummary(grant,[{source:'fixture',text}],{
        style,signal:new AbortController().signal,approve:()=>true,
        infer:()=>({summary:alias==='a'?'First candidate':'Second candidate',inputTokens:21,outputTokens:7,durationMs:55})
      });
      rows.push({style,...candidate});
    }
  }
  return batches;
}
function rate(sheet) {
  for (const row of sheet) {
    for (const key of Object.keys(row.ratings)) row.ratings[key]='correct';
    row.unsupported=0;
    row.costMicros=21;
  }
  return sheet;
}
function cli(mode,value) {
  return spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/review-summaries.mjs',import.meta.url)),mode],
    {encoding:'utf8',input:JSON.stringify(value),timeout:5000});
}

test('offline review pairs each sample and style and distinguishes missing restrictions from unsupported claims',async()=>{
  const input=await batches();
  const prepared=cli('prepare',input);
  assert.equal(prepared.status,0);
  const reviews=JSON.parse(prepared.stdout);
  assert.equal(reviews.length,12);
  assert.deepEqual(reviews,reviewTrials('prepare',{a:input.a.toReversed(),b:input.b}));
  for (const row of reviews) {
    assert.deepEqual(Object.values(row.ratings),[null,null,null,null]);
    for (const key of ['label','inputTokens','durationMs','evidence']) assert.ok(!(key in row));
  }
  rate(reviews);
  const first=reviews.find(r=>r.answer==='First candidate' && r.style==='brief');
  first.ratings.restriction='omitted';
  first.ratings.blocker='incorrect';
  first.costMicros=null;
  reviews.find(r=>r.answer==='Second candidate' && r.style==='structured').unsupported=2;
  const scored=cli('score',{...input,reviews:reviews.toReversed()});
  assert.equal(scored.status,0);
  const {cases,results,reviewRequired}=JSON.parse(scored.stdout);
  assert.equal(cases,3);
  assert.equal(reviewRequired,true);
  assert.deepEqual(results.map(r=>[r.label,r.hold,r.costMicros,r.durationMs]),[
    ['a-brief',true,null,165],['a-structured',false,63,165],
    ['b-brief',false,63,165],['b-structured',true,63,165]
  ]);
  assert.deepEqual(results[0].gaps,{completed:0,blocker:1,next:0,restriction:1});
  assert.equal(results[0].omitted,1);
  assert.equal(results[0].incorrect,1);
  assert.equal(results[3].unsupported,2);
  for (const literal of [first.id,first.answer,first.source,input.a[0].evidence]) assert.ok(!scored.stdout.includes(literal));
});

test('missing, duplicate, edited and unscored reviews cannot silently enter the report',async()=>{
  const input=await batches();
  const reviews=reviewTrials('prepare',input);
  assert.throws(()=>reviewTrials('score',{...input,reviews}));
  rate(reviews);
  for (const mutate of [
    v=>v.a.pop(),v=>v.b[1]=v.b[0],v=>v.a[0].evidence='0'.repeat(64),
    v=>v.b[0].durationMs++,v=>v.reviews.pop(),v=>v.reviews[1]=v.reviews[0],
    v=>v.reviews[0].answer+='!',v=>v.reviews[0].source+='!',v=>v.reviews[0].style='other',
    v=>delete v.reviews[0].ratings.next,v=>v.reviews[0].ratings.fake='correct',
    v=>v.reviews[0].unsupported=null,v=>v.reviews[0].costMicros=-1
  ]) {
    const value=structuredClone({...input,reviews});
    mutate(value);
    assert.throws(()=>reviewTrials('score',value));
  }
  const failed=cli('score',{...input,reviews,secret:'private-marker'});
  assert.equal(failed.status,1);
  assert.equal(failed.stdout,'');
  assert.ok(!failed.stderr.includes('private-marker'));
});
