// Offline protocol for two complete synthetic trials. No model or workspace access.
import {createHash} from 'node:crypto';
import {samples} from './summary-samples.mjs';
import {compareSummaries,reviewedSummaryCases,summaryReviewId} from '../packages/runtime/src/local-summary.mjs';

const criteria=['completed','blocker','next','restriction'];
const evidence=new Map(samples.map(text=>[
  createHash('sha256').update(JSON.stringify([text])).digest('hex'),text
]));
function check(ok) {
  if (!ok) throw Error('Invalid trial or review.');
}
function fields(row,keys) {
  check(row && typeof row==='object' && !Array.isArray(row) &&
    Object.keys(row).length===keys.length && keys.every(k=>Object.hasOwn(row,k)));
}

export function reviewTrials(mode,input) {
  check(mode==='prepare' || mode==='score');
  fields(input,mode==='prepare'?['a','b']:['a','b','reviews']);
  const entries=new Map();
  for (const alias of ['a','b']) {
    const batch=input[alias];
    check(Array.isArray(batch) && batch.length===2*samples.length);
    const seen=new Set();
    for (const {style,...candidate} of batch) {
      check(['brief','structured'].includes(style) && evidence.has(candidate.evidence));
      const pair=style+candidate.evidence;
      check(!seen.has(pair));
      seen.add(pair);
      const label=alias+'-'+style;
      const id=summaryReviewId(label,candidate);
      check(!entries.has(id));
      entries.set(id,{label,candidate,source:evidence.get(candidate.evidence),style});
    }
  }
  if (mode==='prepare') {
    // Order by opaque review ID, not by adapter. Do not reveal measurements.
    return [...entries.keys()].sort().map(id=>{
      const {candidate,source,style}=entries.get(id);
      return {id,source,style,answer:candidate.summary,
        ratings:Object.fromEntries(criteria.map(k=>[k,null])),unsupported:null,costMicros:null};
    });
  }
  check(Array.isArray(input.reviews) && input.reviews.length===entries.size);
  const candidates=[],reviews=[];
  for (const row of input.reviews) {
    fields(row,['id','source','style','answer','ratings','unsupported','costMicros']);
    const {id,ratings,unsupported,costMicros}=row;
    fields(ratings,criteria);
    const entry=entries.get(id);
    check(entry && entries.delete(id) && entry.source===row.source && entry.style===row.style &&
      entry.candidate.summary===row.answer);
    candidates.push({label:entry.label,candidate:entry.candidate});
    reviews.push({id,ratings:criteria.map(k=>ratings[k]),unsupported,costMicros});
  }
  const cases=reviewedSummaryCases(candidates,reviews);
  const report=compareSummaries(cases);
  report.results.sort((a,b)=>a.label.localeCompare(b.label));
  for (const result of report.results) {
    const rows=cases.cases.map(c=>c.trials.find(r=>r.label===result.label));
    result.gaps=Object.fromEntries(criteria.map((key,i)=>[key,rows.filter(r=>r.ratings[i]!=='correct').length]));
    result.hold=rows.some(r=>r.unsupported>0 || r.ratings.some(v=>v!=='correct'));
  }
  return report;
}

if (import.meta.main) {
  try {
    check(process.argv.length===3 && !process.stdin.isTTY);
    const chunks=[];
    let size=0;
    for await (const chunk of process.stdin) {
      size+=chunk.length;
      check(size<=1048576);
      chunks.push(chunk);
    }
    const input=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    const result=reviewTrials(process.argv[2],input);
    console.log(JSON.stringify(result,null,2));
  } catch {
    console.error('Supply two complete synthetic batches and matching reviews for scoring.');
    process.exitCode=1;
  }
}
