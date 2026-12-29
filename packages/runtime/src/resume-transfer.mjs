import {createHash} from 'node:crypto';
import {compareMemory} from './task-memory.mjs';
import {resumePreview} from './resume-preview.mjs';
import {localClaims} from './local-claim.mjs';

function requireState(ok,reason) {
  if (!ok) throw new Error(reason);
}
const uuid=value=>typeof value==='string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const note=value=>typeof value==='string' && value.length<=4096 && value.trim() &&
  value.isWellFormed() && !/[\x00-\x08\x0b-\x1f\x7f]/.test(value);

// This is the entire review surface. Free text is untrusted data; show the
// exact bytes for explicit approval and never treat it as a command.
function encode(input) {
  requireState(input && typeof input==='object' && !Array.isArray(input),'Invalid transfer');
  const {command,realmId,logicalProjectId,taskId,eventId,source,sourceCheckout,
    target,checkout,generation,provider,commit,changes,goal,next,expires}=input;
  requireState([command,realmId,logicalProjectId,taskId,eventId,source,sourceCheckout,
    target,checkout].every(uuid) && source!==target && sourceCheckout!==checkout &&
    Number.isSafeInteger(generation) && generation>0 && ['codex','claude'].includes(provider) && Number.isSafeInteger(expires) && expires>0,
    'Check task and destination binding');
  requireState(note(goal) && Array.isArray(next) && next.length<=256 && Array.from(next).every(note),
    'Review handoff notes');
  requireState(['same-commit','same-changes'].includes(compareMemory({commit,changes},
    {commit,changes,dirty:changes!=='clean'})), 'Check source snapshot');
  const bytes=JSON.stringify({command,realmId,logicalProjectId,taskId,eventId,source,sourceCheckout,
    target,checkout,generation,provider,commit,changes,goal,next:[...next],expires});
  requireState(Buffer.byteLength(bytes)<=65536,'Shorten handoff notes');
  return bytes;
}

export function reviewTransfer(history,{taskId,target,checkout,generation,provider,command,expires}) {
  const preview=resumePreview(history,taskId,target,provider);
  requireState(!preview.blockers.some(code=>['reconcile-code-and-patch','verify-changes',
    'reconcile-ownership'].includes(code)), 'Resolve source blockers before transfer');
  const {realmId,logicalProjectId,hostId:source,checkoutId:sourceCheckout}=history.binding;
  const {eventId,commit,changes,goal,next}=history.memory.find(row=>row.taskId===taskId).latest;
  return encode({command,realmId,logicalProjectId,taskId,eventId,source,sourceCheckout,
    target,checkout,generation,provider,commit,changes,goal,next,expires});
}

// Local comparison of untrusted input. Never echo notes, adopt project
// mappings, or infer authorization from an apparently matching revision.
export function compareTransfer(bytes,preview,now=Date.now()) {
  requireState(typeof bytes==='string' && Buffer.byteLength(bytes)<=65536,'Invalid transfer size');
  let ticket;
  try { ticket=JSON.parse(bytes); }
  catch { throw new Error('Invalid transfer document'); }
  requireState(encode(ticket)===bytes,'Expected the exact reviewed document');
  const binding=preview.history?.binding;
  const blockers=[];
  if (!binding || binding.hostId!==ticket.target || binding.checkoutId!==ticket.checkout ||
      binding.realmId!==ticket.realmId || binding.logicalProjectId!==ticket.logicalProjectId) {
    return {writeAllowed:false,comparison:'unknown',blockers:['verify-destination-binding']};
  }
  if (!Number.isSafeInteger(now) || now<0 || now>=ticket.expires) blockers.push('request-new-review');
  const comparison=compareMemory(ticket,preview.checkout);
  if (!['same-commit','same-changes'].includes(comparison)) blockers.push('reconcile-code-and-patch');
  if (!preview.history.tasks.some(t=>t.taskId===ticket.taskId)) blockers.push('link-task');
  const memory=preview.history.memory.find(row=>row.taskId===ticket.taskId);
  if (memory?.latest?.eventId!==ticket.eventId) blockers.push('reconcile-task-history');
  else if (memory.latest.verification?.result!=='pass' || memory.latest.commit!==ticket.commit ||
      memory.latest.changes!==ticket.changes || memory.latest.goal!==ticket.goal ||
      JSON.stringify(memory.latest.next)!==JSON.stringify(ticket.next)) blockers.push('verify-task-evidence');
  if (memory?.execution?.latest.ownershipRetained ||
      preview.history.runs.some(row=>row.checkoutId===binding.checkoutId &&
        !['completed','failed','cancelled','interrupted'].includes(row.state))) {
    blockers.push('reconcile-ownership');
  }
  blockers.push('authenticate-source','review-transfer-bundle','check-unsent-records',
    'confirm-current-permissions','acquire-exclusive-claim');
  return {writeAllowed:false,comparison,blockers};
}

// Source-side release gate. Rebuild from current history so a changed note,
// destination or event invalidates the reviewed bytes before transport.
export function releaseTransfer(history,selection,{approved,inspect,now=Date.now},send) {
  const bytes=reviewTransfer(history,selection);
  const ticket=JSON.parse(bytes);
  requireState(approved(bytes)===true,'Review the exact transfer again');
  const state=inspect(ticket.taskId,ticket.eventId,ticket.target,ticket.provider);
  requireState(state?.allowed===true && state.currentEvent===true && state.sourceStopped===true &&
    state.sourceUnsent===0 && state.source?.complete===true && state.source.conflicts===0 &&
    ['same-commit','same-changes'].includes(compareMemory(ticket,state.source)),
    'Reconcile the source and confirm transfer permission');
  const time=now();
  requireState(Number.isSafeInteger(time) && time>=0 && time<ticket.expires,'Review expired transfer');
  return send(ticket.target,bytes);
}

// Both endpoints use a single trusted authority. No offline acquisition.
// Approval, live inspection and confirmed process exit are supervisor inputs.
// This module never opens a provider session or applies changes to files.
export function transferAuthority(db,{binding,controller,generation,verifyExit,inspect,approved,resolveDirectory,now}) {
  const {hostId,checkoutId,realmId,logicalProjectId}=binding;
  function receive(bytes) {
    requireState(typeof bytes==='string' && Buffer.byteLength(bytes)<=65536,'Invalid transfer size');
    const ticket=JSON.parse(bytes);
    requireState(encode(ticket)===bytes && ticket.target===hostId && ticket.checkout===checkoutId &&
      ticket.realmId===realmId && ticket.logicalProjectId===logicalProjectId &&
      ticket.source===controller,'Check destination and transfer contents');
    requireState(ticket.generation===generation,'Check current controller generation');
    const artifact=createHash('sha256').update(bytes).digest('hex');
    const request={command:ticket.command,task:ticket.taskId,target:hostId,checkout:checkoutId,
      controller,requester:controller,artifact,args:[],expires:ticket.expires};
    function permitted() {
      requireState(approved(bytes)===true,'Review the exact transfer again');
      const state=inspect(ticket.taskId,ticket.eventId,ticket.provider);
      requireState(state?.allowed===true && state.sourceStopped===true && state.currentEvent===true,
        'Confirm permissions, latest event and source exit');
      requireState(state.sourceUnsent===0 && state.targetUnsent===0,'Reconcile unsent records');
      for (const snapshot of [state.source,state.target]) {
        requireState(snapshot?.complete===true && snapshot.conflicts===0 &&
          ['same-commit','same-changes'].includes(compareMemory(ticket,snapshot)),
          'Restore missing files and reconcile the revision and patch');
      }
      return true;
    }
    const claims=localClaims(db,{target:hostId,controller,generation,verifyExit,permitted,resolveDirectory,now});
    return Object.freeze({
      start() {
        requireState(approved(bytes)===true,'Review the exact transfer again');
        claims.submit(request);
        claims.approve(request);
        const result=claims.claim(request);
        if (!result.acquired) return {state:result.state,acquired:false};
        return {...result,route:'new-session',provider:ticket.provider,
          context:{goal:ticket.goal,next:[...ticket.next]}};
      },
      launch:(attempt,spawn)=>claims.launch(request,attempt,()=>spawn({
        attempt,provider:ticket.provider,route:'new-session',
        context:{goal:ticket.goal,next:[...ticket.next]}
      })),
      revoke:()=>claims.revoke(request),
      stopped:attempt=>claims.stopped(request,attempt)
    });
  }
  return {receive};
}

// Re-read the source after asynchronous encryption and check authorization
// synchronously just before passing ciphertext to the transport.
export async function deliverTransfer(readHistory,selection,gate,channel,signingKey,send) {
  const fixed=Object.freeze({...selection});
  const bytes=releaseTransfer(await readHistory(),fixed,gate,(_target,text)=>text);
  const envelope=await channel.seal(bytes,signingKey);
  const history=await readHistory();
  return releaseTransfer(history,fixed,gate,(target,reviewed)=>{
    requireState(bytes===reviewed && channel.active(),'Review changed during encryption');
    return send(target,envelope);
  });
}
