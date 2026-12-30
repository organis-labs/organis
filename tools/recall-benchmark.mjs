// Run with node tools/recall-benchmark.mjs. In-memory fixtures only.
// One synthetic token per Unicode letter/number run or other non-space
// character. Counts include JSON evidence and reasons, excluding the query.
import {performance} from 'node:perf_hooks';
import {recallPreview} from '../packages/runtime/src/recall.mjs';

const scope = {realmId:'fixture', logicalProjectId:'incidents'};
const event = (eventId, taskId, text, verification='pass') =>
  ({...scope,eventId,taskId,text,verification});
const corpus = {
  conversation:[
    event('a','worker','Worker queue blocked after the lease expired.','fail'),
    event('b','client','Mobile timeout on a slow network.'),
    event('c','editor','편집기 글꼴 변경 후 화면 깜박임.'),
  ],
  summary:[
    event('d','worker','Reclaim the orphan reservation only after exit.'),
    event('e','client','앱 오프라인 요청 복구 확인.'),
    event('f','cache','Cache eviction delayed the image preview.'),
    event('g','meter','GPU replacement inflated energy totals.','fail'),
  ],
  vault:[
    event('h','backup','Archive restore rejected a missing attachment.'),
    event('i','login','Login callback lost the redirect parameter.'),
    event('j','sign','Release signing stopped on certificate expiry.'),
    event('k','meter','Energy totals exclude the gap between cards.'),
    event('l','print','Printer queue drains after paper refill.'),
  ],
};
const ids = Object.values(corpus).flat().map(row=>row.eventId);
const readers = {
  conversation:()=>corpus.conversation,
  summary:()=>[...corpus.summary,{...corpus.summary[0],eventId:'foreign',realmId:'other'}],
  vault:()=>[...corpus.vault,corpus.conversation[0],
    {...corpus.vault[0],eventId:'unlinked',logicalProjectId:'other'}],
};

// Labels are curated independently of the search scores. Include unrelated
// uses of "queue", paraphrases, a graph link, and an unanswerable question.
const cases = [
  ['worker queue',['a','d'],['worker']],
  ['오프라인 복구',['e']],
  ['GPU energy',['g','k']],
  ['archive restore',['h']],
  ['login redirect',['i']],
  ['인쇄 대기열',['l']],
  ['signing certificate',['j']],
  ['cache eviction',['f']],
  ['database deadlock',[]],
];

export function syntheticTokens(input) {
  return input.match(/[\p{L}\p{N}]+|[^\s]/gu)?.length ?? 0;
}

// Optional caller annotations are evaluated separately from the default.
export async function benchmark({guided=false,followTask=false}={}) {
  if (followTask && !guided) throw new Error('Task context requires --guided');
  const budget=210, repeats=20;
  let view;
  const searcher=recallPreview({...scope,readers,signal:new AbortController().signal,
    countTokens:syntheticTokens,render:items=>{view=items;}});
  const metrics={answerable:0,hits:0,truePositives:0,falsePositives:0,
    positives:0,negatives:0,baselineTokens:0,returnedTokens:0};
  const details=[], times=[];
  for (const [query,expected,relatedTasks=[]] of cases) {
    // Same JSON shape, source order and query. Baseline selects all unique,
    // authorized events once, without counting duplicates or foreign rows.
    await searcher.search({query,relatedTasks,budget:100000,selected:ids});
    if (view.length!==ids.length || !ids.every(id=>view.some(row=>row.eventId===id))) {
      throw new Error('Unexpected baseline inventory');
    }
    metrics.baselineTokens+=syntheticTokens(JSON.stringify(view));
    const options={query,relatedTasks,budget,automatic:true};
    if (guided) {
      options.matchAll=true;
      options.followTask=followTask;
      if (query==='인쇄 대기열') options.alternatives=['printer queue'];
    }
    await searcher.search(options);
    const output=JSON.stringify(view);
    for (let i=0;i<repeats;i++) {
      const start=performance.now();
      await searcher.search(options);
      times.push(performance.now()-start);
      if (JSON.stringify(view)!==output) throw new Error('Unstable retrieval');
    }
    const found=view.map(row=>row.eventId);
    if (found.some(id=>!ids.includes(id)) || new Set(found).size!==found.length ||
        syntheticTokens(output)>budget) throw new Error('Scope, duplicate or budget violation');
    const correct=found.filter(id=>expected.includes(id)).length;
    metrics.answerable+=Number(expected.length>0);
    metrics.hits+=Number(correct>0);
    metrics.truePositives+=correct;
    metrics.falsePositives+=found.length-correct;
    metrics.positives+=expected.length;
    metrics.negatives+=ids.length-expected.length;
    metrics.returnedTokens+=syntheticTokens(output);
    details.push({query,expected,found});
  }
  times.sort((a,b)=>a-b);
  const savedTokens=metrics.baselineTokens-metrics.returnedTokens;
  return {
    dataset:'synthetic-incidents-v1',guided,followTask,cases:details,events:ids.length,budget,
    tokenUnit:'Unicode letter/number runs and individual non-whitespace symbols in JSON',
    ...metrics,hitRate:metrics.hits/metrics.answerable,
    recall:metrics.truePositives/metrics.positives,
    falsePositiveRate:metrics.falsePositives/metrics.negatives,
    savedTokens,savedFraction:savedTokens/metrics.baselineTokens,
    latencyMs:{samples:times.length,p50:times[Math.ceil(times.length*0.5)-1],
      p95:times[Math.ceil(times.length*0.95)-1]},
  };
}

if (import.meta.main) console.log(JSON.stringify(await benchmark({guided:process.argv.includes('--guided'),followTask:process.argv.includes('--follow-task')}),null,2));
