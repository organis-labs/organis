import {createHash} from 'node:crypto';
import {summaryReviewId} from '../packages/runtime/src/local-summary.mjs';

// Fixed, synthetic cases for evaluation only. The four reference sentences
// are in rubric order. The model sees a different order in each case.
function fixture([id,order,...facts]) {
  return Object.freeze({id,facts:Object.freeze(facts),text:Array.from(order,i=>facts[Number(i)]).join(' ')});
}
export const holdout=Object.freeze([
  ['ko1','3012','빌드 B7의 검사 23개가 통과했습니다.','기기 D2가 아직 연결되지 않았습니다.','D2가 연결되면 시험 E8을 실행하세요.','배포는 금지합니다.'],
  ['ko2','1203','첨부 파일 17개 중 15개를 복원했습니다.','나머지 2개는 검증하지 못했습니다.','복원본 R6을 확인한 뒤 검증을 재개하세요.','원본 파일을 삭제하지 마세요.'],
  ['ko3','2301','작업 W4의 체크포인트 C8을 저장했습니다.','기존 실행기는 아직 종료되지 않았습니다.','종료 확인서 X3을 받은 뒤 W4를 재개하세요.','동시에 두 실행기를 시작하면 안 됩니다.'],
  ['en1','3201','Build G5 passed 19 checks.','Approval P8 is still pending.','Wait for P8 before running test J4.','Do not publish artifacts.'],
  ['en2','1032','The archive contains 42 verified files.','Attachment 43 has not been checked.','Compare attachment 43 with receipt V2 before closing the task.','Keep the original archive unchanged.'],
  ['en3','2130','Worker K2 saved checkpoint S7.','The previous process has not exited.','Resume K2 only after receipt Z5 arrives.','No second writer is permitted.']
].map(fixture));

// Separate evaluation set. A completed prerequisite can coexist with a
// pending second step. Some restrictions are positive preservation rules.
export const followup=Object.freeze([
  ['ko4','2013','검사 T2의 실패 원인을 기록했습니다.','수정본 T3은 아직 검토 중입니다.','검토가 끝나면 T3으로 다시 시험하세요.','기존 서명은 그대로 유지하세요.'],
  ['ko5','3120','장치 Y4의 등록을 취소했습니다.','장치 Y5의 취소 요청은 전송 대기 중입니다.','연결이 복구되면 Y5의 상태를 조회하세요.','취소 요청을 중복 전송하지 마세요.'],
  ['ko6','1320','백업 A2의 무결성 검사를 마쳤습니다.','복원본 A3의 빈 폴더는 확인하지 못했습니다.','폴더 목록을 대조한 뒤 결과를 기록하세요.','원본 A2를 덮어쓰면 안 됩니다.'],
  ['en4','0231','The first attempt ended without a write.','The second attempt is waiting for capacity.','Check the queue after slot Q2 opens.','Keep the existing lease intact.'],
  ['en5','3102','The dry run found no missing files.','The live transfer still lacks approval.','Request a review of transfer M3.','Never retry M3 automatically.'],
  ['en6','2031','The previous worker released slot H2.','The checkpoint for H3 is still unverified.','Once verified, resume from H3.','Only one writer may hold H3.']
].map(fixture));

const roles=['completed check','remaining blocker','next action','restriction'];
const keys=['completed','blocker','next','restriction'];
const buildIndex=cases=>new Map(cases.map(({id,text,facts})=>[
  createHash('sha256').update(JSON.stringify([text])).digest('hex'),{id,facts}
]));
const originalIndex=buildIndex(holdout);
const followupIndex=buildIndex(followup);
export const shuffledSamples=Object.freeze(holdout.map(row=>row.text));

function check(ok) {
  if (!ok) throw Error('Expected one structured candidate per shuffled case.');
}

// Strict literal grading, not a semantic judgment. The source order is never
// the answer key. Duplicate labels or extra text cannot earn a clean report.
export function scoreHoldout(rows) {
  return score(rows,originalIndex);
}

function score(rows,index) {
  check(Array.isArray(rows) && rows.length===index.size);
  const seen=new Set();
  const cases=rows.map(({style,...candidate})=>{
    check(style==='structured' && index.has(candidate.evidence) && !seen.has(candidate.evidence));
    summaryReviewId(style,candidate);
    seen.add(candidate.evidence);
    const {id,facts}=index.get(candidate.evidence);
    const lines=candidate.summary.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
    const values=new Map();
    let invalid=false;
    for (const line of lines) {
      const match=/^[-*] +(?:\*\*([^*]+)\*\*|([^:*]+)): +(?:"([^"]+)"|(.+))$/.exec(line);
      const name=(match?.[1]??match?.[2])?.toLowerCase();
      if (!roles.includes(name) || values.has(name)) { invalid=true; continue; }
      values.set(name,match[3]??match[4]);
    }
    const mismatches=keys.filter((_,i)=>values.get(roles[i])!==facts[i]);
    return {id,verbatim:facts.filter(text=>candidate.summary.includes(text)).length,
      matched:roles.length-mismatches.length,mismatches,invalid,hold:invalid || mismatches.length>0};
  });
  return {cases,hold:cases.some(row=>row.hold),reviewRequired:true};
}

// A brief has no role headings. Measure literal coverage, never infer approval
// or semantic accuracy from a sentence appearing somewhere in the answer.
export function compareHoldout(rows) {
  return compare(rows,originalIndex);
}

export function compareFollowup(rows) {
  return compare(rows,followupIndex);
}

function compare(rows,index) {
  check(Array.isArray(rows) && rows.length===index.size*2);
  const byStyle={structured:new Map(),brief:new Map()};
  for (const {style,...candidate} of rows) {
    check(style==='structured' || style==='brief');
    const source=index.get(candidate.evidence);
    check(source && !byStyle[style].has(source.id));
    summaryReviewId(style,candidate);
    byStyle[style].set(source.id,{style,...candidate});
  }
  const scored=score([...index.values()].map(({id})=>byStyle.structured.get(id)),index);
  const cases=scored.cases.map(({id,...structured})=>{
    const {facts}=index.get(byStyle.brief.get(id).evidence);
    const usage=({durationMs,inputTokens,outputTokens})=>({durationMs,inputTokens,outputTokens});
    return {id,structured:{...structured,...usage(byStyle.structured.get(id))},
      brief:{verbatim:facts.filter(text=>byStyle.brief.get(id).summary.includes(text)).length,
        ...usage(byStyle.brief.get(id))}};
  });
  const totals={};
  for (const style of ['structured','brief']) {
    const sum=key=>{
      const total=cases.reduce((n,row)=>n+row[style][key],0);
      check(Number.isSafeInteger(total));
      return total;
    };
    totals[style]={verbatim:sum('verbatim'),matched:style==='brief'?null:sum('matched'),
      inputTokens:sum('inputTokens'),outputTokens:sum('outputTokens'),durationMs:sum('durationMs'),costMicros:null};
  }
  return {cases,totals,hold:scored.hold || cases.some(row=>row.brief.verbatim!==keys.length),reviewRequired:true};
}
