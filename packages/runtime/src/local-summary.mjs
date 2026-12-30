import {addAbortListener} from 'node:events';
import {createHash} from 'node:crypto';
import {RuntimeError} from './contracts.mjs';

function check(ok) {
  if (!ok) throw new RuntimeError('INVALID_ARGUMENT','Invalid or unavailable summary review.');
}
function shape(row,keys) {
  check(row && typeof row==='object' && !Array.isArray(row) &&
    Object.keys(row).length===keys.length && keys.every(k=>Object.hasOwn(row,k)));
}
function count(n) {
  check(Number.isSafeInteger(n) && n>=0);
  return n;
}
const digest=text=>createHash('sha256').update(text).digest('hex');
const hash=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const valid=text=>typeof text==='string' && text.trim() && text.isWellFormed() &&
  !/[\x00-\x08\x0b-\x1f\x7f]/.test(text);

// The trusted supervisor selects literal excerpts and approves their exact
// serialized bytes. No paths, titles, tools, permissions or task IDs go to
// the model. The injected adapter owns process isolation and cancellation.
export async function localSummary(grant,selection,options) {
  return prepareLocalSummary(grant,selection,options)();
}

export function prepareLocalSummary(grant,selection,options) {
  const confirm=summaryConsent(grant,selection,options);
  return async ()=>{
    const run=confirm();
    return run();
  };
}

// The supervisor confirms synchronously inside the launch transaction.
// Only its final plan and deadline checks may run before calling the adapter.
export function summaryConsent(grant,selection,{style,approve,infer,signal}) {
  check(typeof approve==='function' && typeof infer==='function');
  check(grant?.tool==='local-ai' && ['plan','review'].includes(grant.stage) &&
    Array.isArray(grant.writes) && grant.writes.length===0 && Array.isArray(grant.reads) &&
    hash(grant.digest) && ['brief','structured'].includes(style) && signal instanceof AbortSignal &&
    Array.isArray(selection) && selection.length>0 && selection.length<=8);
  const excerpts=Array.from(selection,row=>{
    shape(row,['source','text']);
    check(typeof row.source==='string' && grant.reads.includes(row.source) && valid(row.text));
    return row.text;
  });
  const bytes=JSON.stringify({excerpts,style});
  check(Buffer.byteLength(bytes)<=65536);
  const proof=Object.freeze({scope:grant.digest,bytes});
  const current=()=>{
    check(approve(proof)===true);
    signal.throwIfAborted();
  };
  signal.throwIfAborted();
  current();
  let confirmed=false,used=false;
  return ()=>{
    check(!confirmed);
    confirmed=true;
    signal.throwIfAborted();
    current();
    return run;
  };
  async function run() {
    check(!used);
    used=true;
    signal.throwIfAborted();
    // Keep host-only metadata and abort reasons out of the adapter.
    // A rejected candidate never certifies that an inference process exited.
    const adapter=new AbortController();
    const cancelled=Promise.withResolvers();
    const subscription=addAbortListener(signal,()=>{
      adapter.abort();
      cancelled.reject(adapter.signal.reason);
    });
    let result;
    try {
      result=await Promise.race([cancelled.promise,Promise.try(infer,bytes,adapter.signal)]);
    } finally {
      subscription[Symbol.dispose]();
    }
    current();
    shape(result,['summary','inputTokens','outputTokens','durationMs']);
    check(valid(result.summary) && Buffer.byteLength(result.summary)<=16384);
    return Object.freeze({evidence:digest(JSON.stringify(excerpts)),summary:result.summary,
      inputTokens:count(result.inputTokens),outputTokens:count(result.outputTokens),
      durationMs:count(result.durationMs),reviewRequired:true});
  }
}

// Ratings are supplied by an independent reviewer, never by the summarizer.
// Null costs stay unknown. Do not choose a winner or authorize an action.
export function compareSummaries(input) {
  shape(input,['cases']);
  check(Array.isArray(input.cases) && input.cases.length>0 && input.cases.length<=100);
  const reports=new Map(), seen=new Set();
  for (const sample of input.cases) {
    shape(sample,['evidence','trials']);
    check(hash(sample.evidence) && !seen.has(sample.evidence));
    seen.add(sample.evidence);
    check(Array.isArray(sample.trials) && sample.trials.length>=2 && sample.trials.length<=16);
    const labels=new Set();
    let size;
    for (const trial of sample.trials) {
      shape(trial,['label','ratings','unsupported','inputTokens','outputTokens','durationMs','costMicros']);
      const {label,ratings}=trial;
      check(typeof label==='string' && /^[a-zA-Z0-9._-]{1,48}$/.test(label) && !labels.has(label));
      labels.add(label);
      check(seen.size===1 || reports.has(label));
      check(Array.isArray(ratings) && ratings.length>0 && ratings.length<=128);
      size??=ratings.length;
      check(ratings.length===size);
      const totals=reports.get(label) ?? {label,correct:0,omitted:0,incorrect:0,unsupported:0,
        inputTokens:0,outputTokens:0,durationMs:0,costMicros:0};
      for (const rating of ratings) {
        check(['correct','omitted','incorrect'].includes(rating));
        totals[rating]++;
      }
      for (const key of ['unsupported','inputTokens','outputTokens','durationMs','costMicros']) {
        if (key==='costMicros' && trial[key]===null) totals[key]=null;
        else {
          const value=count(trial[key]);
          if (totals[key]!==null) totals[key]=count(totals[key]+value);
        }
      }
      reports.set(label,totals);
    }
    check(labels.size===reports.size);
  }
  return {cases:seen.size,results:[...reports.values()],reviewRequired:true};
}

// Match a separately collected review to the exact candidate and usage.
// This checksum detects mix-ups. It cannot authenticate a reviewer or model.
export function summaryReviewId(label,candidate) {
  shape(candidate,['evidence','summary','inputTokens','outputTokens','durationMs','reviewRequired']);
  const {evidence,summary,inputTokens,outputTokens,durationMs,reviewRequired}=candidate;
  check(typeof label==='string' && /^[a-zA-Z0-9._-]{1,48}$/.test(label) &&
    reviewRequired===true && hash(evidence) && valid(summary) && Buffer.byteLength(summary)<=16384);
  return digest(JSON.stringify(['summary-v1',label,evidence,summary,
    count(inputTokens),count(outputTokens),count(durationMs)]));
}

export function reviewedSummaryCases(candidates,reviews) {
  check(Array.isArray(candidates) && candidates.length>=2 && candidates.length<=1600 &&
    Array.isArray(reviews) && reviews.length===candidates.length);
  const remaining=new Map(), groups=new Map();
  for (const review of reviews) {
    shape(review,['id','ratings','unsupported','costMicros']);
    check(hash(review.id) && !remaining.has(review.id));
    remaining.set(review.id,review);
  }
  for (const row of candidates) {
    shape(row,['label','candidate']);
    const {label}=row;
    const candidate={...row.candidate};
    const id=summaryReviewId(label,candidate);
    const review=remaining.get(id);
    check(remaining.delete(id));
    const {evidence,inputTokens,outputTokens,durationMs}=candidate;
    const {ratings,unsupported,costMicros}=review;
    check(Array.isArray(ratings) && ratings.length<=128);
    if (!groups.has(evidence)) groups.set(evidence,{evidence,trials:[]});
    groups.get(evidence).trials.push({label,ratings:Array.from(ratings),unsupported,
      inputTokens,outputTokens,durationMs,costMicros});
  }
  const input={cases:[...groups.values()]};
  compareSummaries(input);
  return input;
}
