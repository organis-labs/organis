import {RuntimeError} from '../../../packages/runtime/src/contracts.mjs';

function check(ok) {
  if (!ok) throw new RuntimeError('INVALID_ARGUMENT','Expected a single worker model review.');
}
const id=value=>typeof value==='string' && /^[a-zA-Z0-9._-]{1,128}$/.test(value);
const amount=value=>Number.isSafeInteger(value) && value>=0;
const timestamp=value=>amount(value) && value<=8640000000000000;
const utc=value=>new Date(value).toISOString();

// Presentation only. Never relay opaque controller fields, hold a lease or
// infer that a reset authorizes work. Require a fresh review before selection.
export function modelReport(review,json=false,now=Date.now()) {
  check(id(review?.account) && id(review.task) && id(review.device));
  check(Array.isArray(review.models) && review.models.length>=1 && review.models.length<=17);
  const seen=new Set();
  const models=review.models.map(row=>{
    check(id(row?.model) && !seen.has(row.model) && id(row.reason));
    const {model,reason,expires,resetAt,micros}=row;
    seen.add(model);
    check(row.account===undefined && row.lease===undefined);
    const status={model,reason};
    if (!['available','quota','cost','account-blocked'].includes(reason)) return status;
    if (!timestamp(review.reviewedAt) || review.reviewedAt>now || !timestamp(expires) || expires<=now || expires-review.reviewedAt>30000) return {model,reason:'stale'};
    status.expires=expires;
    if (reason!=='account-blocked') {
      check(amount(micros));
      status.micros=micros;
    }
    if (reason==='available' && (row.remaining!==undefined || row.funds!==undefined)) {
      check(amount(row.units) && row.units>0 && amount(row.remaining) && amount(row.funds));
      status.units=row.units;
      status.remaining=row.remaining;
      status.funds=row.funds;
    }
    if (reason==='quota' || reason==='cost' || resetAt!==undefined) {
      check(timestamp(resetAt) && resetAt>=expires);
      status.resetAt=resetAt;
    }
    if (row.shortfall!==undefined) {
      const {units,micros}=row.shortfall ?? {};
      check(amount(units) && amount(micros) &&
        (reason==='quota' ? units>0 : reason==='cost' && units===0 && micros>0));
      status.shortfall={units,micros};
    }
    if (row.nearLimits!==undefined) {
      const limits=row.nearLimits;
      check(reason==='available' && status.resetAt!==undefined && Array.isArray(limits) &&
        limits.length>=1 && limits.length<=2 && new Set(limits).size===limits.length &&
        limits.every(key=>key==='usage' || (key==='cost' && status.micros>0)));
      status.nearLimits=[...limits];
    }
    if (row.accountWindows!==undefined) {
      check(Array.isArray(row.accountWindows) && row.accountWindows.length<=2);
      const names=new Set();
      status.windows=row.accountWindows.map(w=>{
        check(['primary','secondary'].includes(w?.name) && !names.has(w.name));
        names.add(w.name);
        check(Number.isFinite(w.usedPercent) && w.usedPercent>=90 && w.usedPercent<=100);
        check(w.resetAt===null || (timestamp(w.resetAt) && w.resetAt>=expires));
        return {name:w.name,usedPercent:w.usedPercent,resetAt:w.resetAt};
      });
    }
    return status;
  });
  // Stale display rows omit their original reason. Expiry of an account
  // veto requires a fresh review, even if a sibling quote lives longer.
  const blocked=review.models.some(row=>row.reason==='account-blocked' ||
    row.reason.startsWith('account-usage-') ||
    (Array.isArray(row.accountWindows) && row.accountWindows.some(w=>w?.usedPercent===100)));
  const alternatives=blocked || models[0].reason==='stale' ? [] :
    models.slice(1).filter(row=>row.reason==='available').map(row=>row.model);
  const options=['wait','refresh'];
  if (alternatives.length) options.push('review-alternatives');
  if (json) return JSON.stringify({preview:true,models,options,alternatives});
  const lines=['Preview only. No model selected or capacity reserved.'];
  for (const row of models) {
    const parts=[row.model,row.reason];
    if (row.micros!==undefined) parts.push('estimated cost '+row.micros+' micros');
    if (row.remaining!==undefined) {
      parts.push('job usage '+row.units+' units','after job '+row.remaining+' units remaining',
        row.funds+' micros remaining');
    }
    if (row.shortfall?.units) parts.push('short by '+row.shortfall.units+' units');
    if (row.shortfall?.micros) parts.push('short by '+row.shortfall.micros+' micros');
    if (row.nearLimits) parts.push('10% or less remaining: '+row.nearLimits.join(', '));
    if (row.resetAt!==undefined) parts.push('model reset '+utc(row.resetAt));
    if (row.expires!==undefined) parts.push('review expires '+utc(row.expires));
    lines.push(parts.join(' | '));
    for (const w of row.windows ?? [])
      lines.push('  Account '+w.name+' '+w.usedPercent+'% used | reset '+(w.resetAt===null?'unknown':utc(w.resetAt)));
  }
  lines.push('Wait or refresh the review before requesting a new assignment.');
  if (alternatives.length) lines.push('Alternatives requiring a separate choice | '+alternatives.join(', '));
  return lines.join('\n');
}
