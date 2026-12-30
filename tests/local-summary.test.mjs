import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {compareSummaries,localSummary,prepareLocalSummary,summaryReviewId,reviewedSummaryCases} from '../packages/runtime/src/local-summary.mjs';

const grant={tool:'local-ai',stage:'review',reads:['private/file'],writes:[],digest:'a'.repeat(64)};
const selection=[{source:'private/file',text:'Reviewed fixture'}];
const reply={summary:'Candidate only',inputTokens:8,outputTokens:3,durationMs:9};
const opts=()=>({style:'brief',signal:new AbortController().signal,approve:()=>true,infer:()=>reply});

test('only explicitly approved excerpts cross the model boundary',async()=>{
  const summary=await localSummary(grant,selection,{...opts(),infer:bytes=>{
    assert.deepEqual(JSON.parse(bytes),{excerpts:['Reviewed fixture'],style:'brief'});
    return reply;
  }});
  assert.equal(summary.reviewRequired,true);
  const other=await localSummary(grant,selection,{...opts(),style:'structured'});
  assert.equal(summary.evidence,other.evidence);
  for (const patch of [{stage:'execute'},{tool:'other'},{writes:['src']},{reads:['other']}]) {
    await assert.rejects(localSummary({...grant,...patch},selection,{...opts(),infer:()=>assert.fail()}),/summary review/);
  }
  await assert.rejects(localSummary(grant,[{...selection[0],token:'PRIVATE'}],opts()));
  await assert.rejects(localSummary(grant,[{...selection[0],text:'a'.repeat(65536)}],opts()));
  await assert.rejects(localSummary(grant,selection,{...opts(),infer:()=>({...reply,tools:['write']})}));
});

test('revoked approval or cancellation discards late summaries',async()=>{
  let active=true;
  await assert.rejects(localSummary(grant,selection,{...opts(),approve:()=>active,
    infer:()=>{active=false;return reply;}}),/summary review/);
  const abort=new AbortController();
  await assert.rejects(localSummary(grant,selection,{...opts(),signal:abort.signal,
    infer:()=>{abort.abort();return reply;}}),{name:'AbortError'});
});

const trial=label=>({label,ratings:['correct','omitted'],unsupported:0,
  inputTokens:10,outputTokens:4,durationMs:50,costMicros:3});
const sample=evidence=>({evidence:evidence.repeat(64),trials:[trial('first'),trial('second')]});
test('matched cases aggregate reviewed facts, unsupported claims and missing cost separately',()=>{
  const cases=[sample('a'),sample('b')];
  Object.assign(cases[1].trials[0],{ratings:['incorrect','correct'],unsupported:2,costMicros:null});
  cases[1].trials.reverse();
  const result=compareSummaries({cases});
  assert.deepEqual(result.results[0],{label:'first',correct:2,omitted:1,incorrect:1,unsupported:2,
    inputTokens:20,outputTokens:8,durationMs:100,costMicros:null});
  assert.equal(result.results[1].costMicros,6);
  assert.equal(result.reviewRequired,true);
  for (const change of [{label:'second'},{label:'third'},{ratings:['correct']},{inputTokens:-1},
    {inputTokens:Number.MAX_SAFE_INTEGER},{summary:'PRIVATE'}]) {
    const copy=structuredClone(cases);
    Object.assign(copy[0].trials[0],change);
    assert.throws(()=>compareSummaries({cases:copy}));
  }
  assert.throws(()=>compareSummaries({cases:[sample('a'),sample('a')]}));
});
test('comparison CLI requires no workspace or provider and rejects raw evidence',()=>{
  const cli=fileURLToPath(new URL('../apps/cli/src/main.mjs',import.meta.url));
  const run=input=>spawnSync(process.execPath,[cli,'project','compare-summaries','--json'],
    {input:JSON.stringify(input),encoding:'utf8',timeout:10000});
  const cases=[sample('a')];
  const ok=run({cases});
  assert.equal(ok.status,0,ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout),compareSummaries({cases}));
  const refused=run({cases,notes:'PRIVATE'});
  assert.equal(refused.status,2);
  assert.ok(!(refused.stdout+refused.stderr).includes('PRIVATE'));
});

test('independent ratings stay bound to the exact candidate, evidence, alias and measurements',async()=>{
  const candidates=[],reviews=[];
  for (const text of ['first excerpt','second excerpt']) {
    for (const label of ['brief','structured']) {
      const candidate=await localSummary(grant,[{source:'private/file',text}],{
        ...opts(),style:label,infer:()=>({...reply,outputTokens:label==='brief'?3:6})
      });
      candidates.push({label,candidate});
      reviews.unshift({id:summaryReviewId(label,candidate),ratings:[label==='brief'?'correct':'omitted'],
        unsupported:0,costMicros:label==='brief'?null:4});
    }
  }
  const input=reviewedSummaryCases(candidates,reviews);
  const report=compareSummaries(input);
  assert.equal(report.cases,2);
  assert.deepEqual(report.results.map(r=>[r.correct,r.outputTokens,r.costMicros]),[[2,6,null],[0,12,8]]);
  for (const raw of ['private/file','excerpt',reply.summary,reviews[0].id]) {
    assert.ok(!JSON.stringify(input).includes(raw));
  }
  for (const change of [{summary:'Changed'},{inputTokens:5},{outputTokens:1},{durationMs:4},
    {evidence:'c'.repeat(64)},{reviewRequired:false}]) {
    const copy=structuredClone(candidates);
    Object.assign(copy[0].candidate,change);
    assert.throws(()=>reviewedSummaryCases(copy,reviews));
  }
  const renamed=structuredClone(candidates);
  renamed[0].label='different';
  assert.throws(()=>reviewedSummaryCases(renamed,reviews));
  assert.throws(()=>reviewedSummaryCases(candidates,reviews.slice(1)));
  assert.throws(()=>reviewedSummaryCases(candidates,[reviews[1],...reviews.slice(1)]));
  assert.throws(()=>reviewedSummaryCases(candidates,[{...reviews[0],inputTokens:0},...reviews.slice(1)]));
  assert.throws(()=>reviewedSummaryCases(candidates.slice(1),reviews.slice(0,-1)));
});

test('the adapter sees cancellation but not the host reason, properties or original signal',async()=>{
  const controller=new AbortController();
  controller.signal.context='private fixture';
  const reason=new Error('private fixture');
  let observed;
  const candidate=localSummary(grant,selection,{...opts(),signal:controller.signal,
    infer:(_bytes,signal)=>{
      observed=signal;
      controller.abort(reason);
      return reply;
    }});
  await assert.rejects(candidate);
  assert.notEqual(observed,controller.signal);
  assert.equal(observed.context,undefined);
  assert.equal(observed.aborted,true);
  assert.equal(observed.reason.name,'AbortError');
  assert.equal(observed.reason.message.includes('private fixture'),false);
});

test('a stalled adapter cannot hold a cancelled review open or return a late result',{timeout:3000},async()=>{
  const controller=new AbortController();
  const pending=Promise.withResolvers();
  let observed;
  const candidate=localSummary(grant,selection,{...opts(),signal:controller.signal,
    infer:(_bytes,signal)=>{observed=signal;return pending.promise;}});
  controller.abort();
  try {
    assert.equal(observed.aborted,true);
    const stopped=await Promise.race([candidate.then(()=>false,e=>e.name==='AbortError'),
      new Promise(resolve=>setImmediate(()=>resolve(false)))]);
    assert.equal(stopped,true);
  } finally {pending.resolve(reply);}
});

test('measurement gaps cannot be silently converted to zero usage',async()=>{
  for (const field of ['inputTokens','outputTokens','durationMs']) {
    const partial={...reply};
    delete partial[field];
    await assert.rejects(localSummary(grant,selection,{...opts(),infer:()=>partial}));
    const row=sample('a');
    row.trials[0][field]=null;
    assert.throws(()=>compareSummaries({cases:[row]}));
  }
});

test('prepared excerpts cannot be sent after approval is withdrawn and restored',async()=>{
  let active=true,sends=0;
  const send=prepareLocalSummary(grant,selection,{...opts(),approve:()=>active,
    infer:()=>{sends++;return reply;}});
  active=false;
  await assert.rejects(send(),/summary review/);
  active=true;
  await assert.rejects(send(),/summary review/);
  assert.equal(sends,0);
});

test('offline CLI compares the full review matrix without raising other stdin limits', () => {
  const cli = fileURLToPath(new URL('../apps/cli/src/main.mjs', import.meta.url));
  const run = (input, command = 'compare-summaries') =>
    spawnSync(process.execPath, [cli, 'project', command, '--json'],
      {input, encoding:'utf8', timeout:30000});
  const cases = Array.from({length:100}, (_, index) => ({
    evidence:index.toString(16).padStart(64, '0'),
    trials:Array.from({length:16}, (_, n) => ({
      ...trial('model-' + n), ratings:Array(128).fill('incorrect'),
      costMicros:index === 99 && n === 15 ? null : 3
    }))
  }));
  const limit = 4 * 1024 * 1024;
  const input = JSON.stringify({cases}).padEnd(limit);
  const result = run(input);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report, compareSummaries({cases}));
  assert.equal(report.results[15].incorrect, 12800);
  assert.equal(report.results[15].costMicros, null);
  assert.equal(report.results[0].costMicros, 300);
  assert.ok(!result.stdout.includes(cases[0].evidence));
  for (const [text, command, message] of [
    [input + ' ', 'compare-summaries', /4 MiB/],
    [JSON.stringify({cases:[sample('a')]}).padEnd(65537), 'plan', /64 KiB/]
  ]) {
    const denied = run(text, command);
    assert.equal(denied.status, 2, denied.stderr);
    assert.equal(denied.stdout, '');
    assert.match(denied.stderr, message);
  }
});

test('the offline review allowance never expands model input, including UTF-8 overhead', async () => {
  const envelope = JSON.stringify({excerpts:[''], style:'brief'});
  const prefix = '검토'.repeat(10000);
  const text = prefix + 'x'.repeat(65536 - Buffer.byteLength(envelope + prefix));
  let sent = 0;
  const send = value => localSummary(grant, [{source:grant.reads[0], text:value}], {
    ...opts(),
    infer(bytes) {
      sent++;
      assert.equal(Buffer.byteLength(bytes), 65536);
      return reply;
    }
  });
  await send(text);
  await assert.rejects(send(text + 'x'), {code:'INVALID_ARGUMENT'});
  assert.equal(sent, 1);
});
