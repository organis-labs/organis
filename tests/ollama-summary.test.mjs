import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {once} from 'node:events';
import {syntheticTrials} from '../scripts/smoke-ollama-summary.mjs';
import {samples} from '../scripts/summary-samples.mjs';
import {compareSummaries,reviewedSummaryCases,summaryReviewId} from '../packages/runtime/src/local-summary.mjs';

const model='fixture:v1';
const reply={model,done:true,done_reason:'stop',response:'Test answer',prompt_eval_count:25,
  eval_count:4,total_duration:11000000,context:[123],thinking:'omit-this'};
async function setup(t,respond) {
  const calls=[];
  const server=createServer(async(req,res)=>{
    let body='';
    for await (const chunk of req) body+=chunk;
    calls.push({path:req.url,method:req.method,headers:req.headers,body:JSON.parse(body)});
    res.setHeader('Content-Type','application/json');
    respond(res,calls.length);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  return {port:server.address().port,calls};
}

test('only the six fixed prompts reach loopback and independent ratings stay comparable',async t=>{
  const {port,calls}=await setup(t,res=>res.end(JSON.stringify(reply)));
  const rows=await syntheticTrials(model,{port});
  assert.equal(rows.length,6);
  assert.equal(calls.length,6);
  assert.equal(JSON.stringify(rows).includes('omit-this'),false);
  const swift=readFileSync(new URL('../scripts/local-summary.swift',import.meta.url),'utf8');
  const candidates=[],reviews=[];
  for (const [i,{style,...candidate}] of rows.entries()) {
    const {path,method,body,headers}=calls[i];
    assert.equal(path,'/api/generate');
    assert.equal(method,'POST');
    assert.equal(headers.authorization,undefined);
    assert.equal(headers.cookie,undefined);
    assert.deepEqual(Object.keys(body).sort(),['model','options','prompt','stream']);
    assert.equal(body.model,model);
    const instruction=body.prompt.split('\n')[0];
    assert.ok(swift.includes(JSON.stringify(instruction)));
    if (style==='structured') assert.match(instruction,/restriction/);
    assert.equal(body.stream,false);
    assert.equal(body.prompt.split('\n').at(-1),samples[Math.floor(i/2)]);
    assert.equal(candidate.durationMs,11);
    candidates.push({label:style,candidate});
    reviews.push({id:summaryReviewId(style,candidate),ratings:['omitted'],unsupported:0,costMicros:null});
  }
  const report=compareSummaries(reviewedSummaryCases(candidates,reviews));
  assert.equal(report.cases,3);
  for (const row of report.results) {
    assert.equal(row.costMicros,null);
    assert.equal(row.inputTokens,75);
    assert.equal(row.outputTokens,12);
    assert.equal(row.omitted,3);
  }
});

test('refuse redirects, wrong models, tool requests, partial answers and invalid metrics without fallback',async t=>{
  const responses=[
    res=>{res.writeHead(307,{location:'/private'});res.end();},
    res=>res.end('x'.repeat(131073)),
    res=>res.end('not-json'),
    ...[{model:'other'},{done:false},{done_reason:'length'},{error:'private'},
      {tool_calls:[]},{eval_count:-1},{total_duration:null}].map(patch=>res=>res.end(JSON.stringify({...reply,...patch})))
  ];
  const {port,calls}=await setup(t,(res,n)=>responses[n-1](res));
  for (const name of ['model','host/model:tag','fixture:cloud','http://other']) {
    await assert.rejects(syntheticTrials(name,{port}),/trial unavailable/);
  }
  assert.equal(calls.length,0);
  for (const _ of responses) await assert.rejects(syntheticTrials(model,{port}),/^Error: Local summary trial unavailable\.$/);
  assert.equal(calls.length,responses.length);
});

test('timeout and abort close stalled responses without publishing partial batches',async t=>{
  for (const timeout of [false,true]) {
    const abort=new AbortController();
    const closed=Promise.withResolvers();
    const {port,calls}=await setup(t,(res,n)=>{
      if (n===1) return res.end(JSON.stringify(reply));
      res.once('close',closed.resolve);
      res.write('{');
      if (!timeout) abort.abort();
    });
    await assert.rejects(syntheticTrials(model,{port,timeoutMs:timeout?500:5000,signal:abort.signal}),/trial unavailable/);
    await closed.promise;
    assert.equal(calls.length,2);
  }
});

test('shuffled handoffs distinguish copied words from correctly assigned roles',async t=>{
  const {holdout}=await import('../scripts/summary-holdout.mjs');
  const labels=['Completed check','Remaining blocker','Next action','Restriction'];
  for (const variant of ['correct','position','extra','duplicate']) {
    const {port,calls}=await setup(t,(res,n)=>{
      const {facts,text}=holdout[n-1];
      const source=variant==='position'?text.split(/(?<=\.) /):facts;
      const lines=labels.map((label,i)=>'- **'+label+'**: "'+source[i]+'"').reverse();
      if (variant==='extra') lines.push('extra statement');
      if (variant==='duplicate') lines.push(lines[0]);
      res.end(JSON.stringify({...reply,response:lines.join('\n')}));
    });
    const report=await syntheticTrials(model,{port,holdout:true});
    assert.equal(report.reviewRequired,true);
    assert.equal(report.hold,variant!=='correct');
    assert.equal(calls.length,6);
    assert.equal(report.cases.length,6);
    for (const [i,row] of report.cases.entries()) {
      assert.equal(calls[i].body.prompt.split('\n').at(-1),holdout[i].text);
      assert.equal(row.verbatim,4);
      assert.equal(row.hold,variant!=='correct');
      assert.equal(row.matched===4,variant!=='position');
      assert.ok(!JSON.stringify(report).includes(holdout[i].facts[0]));
    }
  }
});

test('paired shuffled trials report measurements without guessing brief roles or costs',async t=>{
  const {holdout}=await import('../scripts/summary-holdout.mjs');
  const {port,calls}=await setup(t,(res,n)=>{
    const {facts,text}=holdout[Math.floor((n-1)/2)];
    res.end(JSON.stringify({...reply,response:n%2?text:facts[0],eval_count:n}));
  });
  const report=await syntheticTrials(model,{port,paired:true});
  assert.equal(calls.length,12);
  for (let i=0;i<6;i++) {
    const [a,b]=calls.slice(i*2,i*2+2);
    assert.ok(a.body.prompt.startsWith('Extract'));
    assert.ok(b.body.prompt.startsWith('Summarize'));
    for (const call of [a,b]) assert.equal(call.body.prompt.split('\n').at(-1),holdout[i].text);
    assert.ok(!JSON.stringify(report).includes(holdout[i].facts[0]));
  }
  assert.equal(report.hold,true);
  assert.equal(report.reviewRequired,true);
  assert.deepEqual(report.totals.brief,{verbatim:6,matched:null,inputTokens:150,outputTokens:42,durationMs:66,costMicros:null});
  assert.deepEqual(report.totals.structured,{verbatim:24,matched:0,inputTokens:150,outputTokens:36,durationMs:66,costMicros:null});
  await assert.rejects(syntheticTrials(model,{port,paired:true,holdout:true}));
  assert.equal(calls.length,12);
});

test('paired scoring binds both styles to each case and rejects unsafe totals',async ()=>{
  const {createHash}=await import('node:crypto');
  const {holdout,compareHoldout}=await import('../scripts/summary-holdout.mjs');
  const rows=holdout.flatMap(({text},i)=>['brief','structured'].map(style=>({
    style,summary:text,evidence:createHash('sha256').update(JSON.stringify([text])).digest('hex'),
    reviewRequired:true,inputTokens:1,outputTokens:2,durationMs:i+1
  })));
  const report=compareHoldout(rows);
  assert.deepEqual(report,compareHoldout(rows.slice().reverse()));
  assert.equal(report.cases[5].brief.durationMs,6);
  assert.throws(()=>compareHoldout(rows.slice(1)));
  assert.throws(()=>compareHoldout([rows[2],...rows.slice(1)]));
  assert.throws(()=>compareHoldout([{...rows[0],durationMs:Number.MAX_SAFE_INTEGER},...rows.slice(1)]));
});

test('follow-up scoring keeps both cohorts separate and flags a swapped restriction', async () => {
  const {createHash}=await import('node:crypto');
  const {followup,holdout,compareFollowup,compareHoldout}=await import('../scripts/summary-holdout.mjs');
  const labels=['Completed check','Remaining blocker','Next action','Restriction'];
  const trials=cases=>cases.flatMap(({text,facts})=>['brief','structured'].map(style=>({
    style,summary:style==='brief' ? text : labels.map((label,i)=>'- '+label+': '+facts[i]).join('\n'),
    evidence:createHash('sha256').update(JSON.stringify([text])).digest('hex'),
    reviewRequired:true,inputTokens:1,outputTokens:2,durationMs:10
  })));
  const rows=trials(followup);
  const matched=compareFollowup(rows);
  assert.equal(matched.totals.structured.matched,24);
  assert.equal(matched.hold,false);
  assert.equal(matched.reviewRequired,true);
  assert.throws(()=>compareHoldout(rows));
  assert.throws(()=>compareFollowup([trials(holdout)[0],...rows.slice(1)]));
  assert.throws(()=>compareFollowup(rows.slice(1)));
  rows[1].summary=rows[1].summary.replace(/Next action|Restriction/g,
    name=>name==='Restriction' ? 'Next action' : 'Restriction');
  const swapped=compareFollowup(rows);
  assert.equal(swapped.totals.structured.verbatim,24);
  assert.equal(swapped.totals.structured.matched,22);
  assert.equal(swapped.hold,true);
  assert.deepEqual(swapped.cases[0].structured.mismatches,['next','restriction']);
});
