import {createHash} from 'node:crypto';
import {compareMemory} from './task-memory.mjs';
import {comparisonIssue,resumePreview,verificationBlockers,hasHandoffOwner} from './resume-preview.mjs';
import {claimControl,localClaims} from './local-claim.mjs';

// Only an authenticated receiver can present this transient capability.
// Serializing the receiver or reading a comparison cannot recreate it.
const confirmedExits=new WeakMap();
export function checkedTransferExit(proof,registry) {
  const row=confirmedExits.get(proof);
  requireState(row && row.destination===registry,'Confirm exit with the transfer supervisor');
  confirmedExits.delete(proof);
  return {command:row.command,attempt:row.attempt};
}

const incoming=new WeakMap();
export function checkedTransferLink(receiver,registry,previousCommand) {
  const check=incoming.get(receiver);
  requireState(check,'Open an authenticated transfer first');
  return check(registry,previousCommand);
}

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
  const {returnToEvent,unresolved}=input;
  requireState(unresolved===undefined || (Array.isArray(unresolved) && unresolved.length>0 &&
    unresolved.length<=256 && Array.from(unresolved).every(note)), 'Review unresolved items');
  requireState(returnToEvent===undefined || (uuid(returnToEvent) && returnToEvent!==eventId),
    'Select the latest destination event');
  const bytes=JSON.stringify({command,realmId,logicalProjectId,taskId,eventId,source,sourceCheckout,
    target,checkout,generation,provider,commit,changes,goal,next:[...next],expires,returnToEvent,unresolved});
  requireState(Buffer.byteLength(bytes)<=65536,'Shorten handoff notes');
  return bytes;
}

export function reviewTransfer(history,{taskId,target,checkout,generation,provider,command,expires,returnToEvent,includeUnresolved=false}) {
  const preview=resumePreview(history,taskId,target,provider);
  requireState(!preview.blockers.some(code=>['reconcile-code-and-patch','verify-changes',
    'verify-in-checkout','verify-assignee','reconcile-ownership'].includes(code)), 'Resolve source blockers before transfer');
  const {realmId,logicalProjectId,hostId:source,checkoutId:sourceCheckout}=history.binding;
  const {eventId,commit,changes,goal,next,unresolved}=history.memory.find(row=>row.taskId===taskId).latest;
  requireState(Array.isArray(unresolved),'Reload the complete handoff record.');
  requireState(!unresolved.length || includeUnresolved===true,
    'Review unresolved items locally. Resolve them or explicitly select --include-unresolved.');
  return encode({command,realmId,logicalProjectId,taskId,eventId,source,sourceCheckout,
    target,checkout,generation,provider,commit,changes,goal,next,expires,returnToEvent,unresolved:unresolved.length?unresolved:undefined});
}

function transferContext(ticket) {
  return {goal:ticket.goal,next:[...ticket.next],
    ...(ticket.unresolved?{unresolved:[...ticket.unresolved]}:{})};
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
  // Compare the incoming revision, not any older local task record.
  const codeIssue=comparisonIssue({latest:ticket,comparison},preview.checkout);
  if (!['same-commit','same-changes'].includes(comparison)) blockers.push('reconcile-code-and-patch');
  if (!preview.history.tasks.some(t=>t.taskId===ticket.taskId)) blockers.push('link-task');
  const memory=preview.history.memory.find(row=>row.taskId===ticket.taskId);
  const receipt=preview.history.transferReceipts?.find(row=>row.taskId===ticket.taskId);
  const linked=receipt && receipt.digest===createHash('sha256').update(bytes).digest('hex');
  const returning=ticket.returnToEvent && memory?.latest?.eventId===ticket.returnToEvent;
  if (!returning) blockers.push(...verificationBlockers(memory,ticket.provider));
  if (returning) {
    if (!memory.recordedHere) blockers.push('reconcile-task-history');
    if (!linked) blockers.push('confirm-return-event');
    blockers.push('verify-task-evidence');
  } else if (linked && (!memory?.latest || (receipt.renewedFrom && receipt.renewedFrom===memory.latest.eventId))) {
    blockers.push('verify-task-evidence');
  } else if ((receipt && !linked) || memory?.latest?.eventId!==(receipt?.verificationId??ticket.eventId)) {
    blockers.push('reconcile-task-history');
  } else if (linked && (memory.latest.status!=='reassigned' || memory.latest.assignee!==ticket.provider)) {
    blockers.push('verify-task-evidence');
  } else if (memory.latest.verification?.result!=='pass' || memory.latest.commit!==ticket.commit ||
      memory.latest.changes!==ticket.changes || memory.latest.goal!==ticket.goal ||
      JSON.stringify(memory.latest.unresolved)!==JSON.stringify(ticket.unresolved??[]) ||
      JSON.stringify(memory.latest.next)!==JSON.stringify(ticket.next)) blockers.push('verify-task-evidence');
  if (hasHandoffOwner(preview.history,ticket.taskId,memory)) {
    blockers.push('reconcile-ownership');
  }
  blockers.push('authenticate-source','review-transfer-bundle','check-unsent-records',
    'confirm-current-permissions','acquire-exclusive-claim');
  const unresolvedCount=ticket.unresolved?.length;
  if (unresolvedCount) blockers.unshift('review-unresolved');
  return {writeAllowed:false,comparison,blockers,...(codeIssue?{codeIssue}:{}),...(unresolvedCount?{unresolvedCount}:{})};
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
  requireState(approved(bytes)===true,'Review the exact transfer again');
  const time=now();
  requireState(Number.isSafeInteger(time) && time>=0 && time<ticket.expires,'Review expired transfer');
  return send(ticket.target,bytes);
}

// Both endpoints use a single trusted authority. No offline acquisition.
// Approval, live inspection and confirmed process exit are supervisor inputs.
// This module never opens a provider session or applies changes to files.
export function transferAuthority(db,{binding,controller,generation,verifyExit,supervisor,inspect,approved,resolveDirectory,now,elapsed,channel,recipientKey,destination,patchPaths,localRehearsal=false}) {
  const {hostId,checkoutId,realmId,logicalProjectId}=binding;
  const encrypted = localRehearsal !== true;
  const subscriptions=new Map();
  const unstarted=new Map();
  let launchTree,stopTree;
  if (supervisor!==undefined) {
    requireState(encrypted && verifyExit===undefined && typeof channel?.onRevoked==='function' &&
      ['launch','requestStop','verifyExit'].every(name=>typeof supervisor?.[name]==='function'),
      'Configure a single trusted transfer supervisor');
    launchTree=supervisor.launch.bind(supervisor);
    stopTree=supervisor.requestStop.bind(supervisor);
    const exited=supervisor.verifyExit.bind(supervisor);
    // Only the authority that acquired this volatile launch right can attest
    // that cancellation preceded the first invocation of the supervisor.
    verifyExit=(req,attempt)=>unstarted.get(attempt)===req.command
      ? Boolean(db.prepare("SELECT 1 FROM local_claim WHERE command=? AND attempt=? AND state='cancelling'")
        .get(req.command,attempt))
      : exited(req,attempt);
  }
  requireState(patchPaths===undefined || (encrypted && Array.isArray(patchPaths)),'Check reviewed patch paths');
  const selected=patchPaths===undefined?undefined:Object.freeze([...patchPaths]);
  requireState(encrypted || (channel===undefined && recipientKey===undefined && destination===undefined),'Mixed transfer modes');
  requireState(!encrypted || (typeof channel?.open==='function' &&
    typeof channel.active==='function' && recipientKey), 'Incomplete transfer channel');
  requireState(!encrypted || (typeof destination?.withTransferEvidence==='function' &&
    typeof destination.releaseTransferWorkspace==='function'),
    'Configure the trusted destination registry');
  function current() {
    requireState(!encrypted || channel.active()===true,'Transfer channel revoked');
  }
  function receive(bytes) {
    current();
    requireState(typeof bytes==='string' && Buffer.byteLength(bytes)<=65536,'Invalid transfer size');
    const ticket=JSON.parse(bytes);
    requireState(encode(ticket)===bytes && ticket.target===hostId && ticket.checkout===checkoutId &&
      ticket.realmId===realmId && ticket.logicalProjectId===logicalProjectId &&
      ticket.source===controller,'Check destination and transfer contents');
    requireState(ticket.generation===generation,'Check current controller generation');
    const artifact=createHash('sha256').update(bytes).digest('hex');
    const request={command:ticket.command,task:ticket.taskId,target:hostId,checkout:checkoutId,
      controller,requester:controller,artifact,args:[],expires:ticket.expires};
    function consent() {
      current();
      requireState(approved(bytes)===true,'Review the exact transfer again');
      current();
    }
    function permitted() {
      consent();
      const state=inspect(ticket.taskId,ticket.eventId,ticket.provider);
      requireState(state?.allowed===true && state.sourceStopped===true && state.currentEvent===true,
        'Confirm permissions, latest event and source exit');
      requireState(state.sourceUnsent===0 && state.targetUnsent===0,'Reconcile unsent records');
      for (const snapshot of [state.source,state.target]) {
        requireState(snapshot?.complete===true && snapshot.conflicts===0 &&
          ['same-commit','same-changes'].includes(compareMemory(ticket,snapshot)),
          'Restore missing files and reconcile the revision and patch');
      }
      current();
      return true;
    }
    const claims=localClaims(db,{target:hostId,controller,generation,verifyExit,permitted,resolveDirectory,now,elapsed});
    // Git inspection is asynchronous. Keep it outside the claim transaction.
    // The registry fences the subsequent synchronous claim or launch callback.
    function verified(action) {
      if (!encrypted) return action();
      consent();
      return destination.withTransferEvidence(binding.registrationId,bytes,reserve=>{
        current();
        return action(reserve);
      },selected);
    }
    function revoke() {
      const result=claims.revoke(request);
      if (stopTree && result.state==='cancelling' && !unstarted.has(result.attempt)) stopTree(ticket.command,result.attempt);
      return result;
    }
    function watch(attempt) {
      // Revocation may occur inside the launch transaction. Defer cancellation
      // until it unwinds, even if the process started but the reply was lost.
      const dispose=channel.onRevoked(()=>queueMicrotask(()=>{
        if (!subscriptions.has(attempt)) return;
        try { claims.revoke(request); } catch { /* A replacement controller may already own recovery. */ }
        if (unstarted.has(attempt)) return;
        try { stopTree(ticket.command,attempt); } catch { /* Keep ownership until verified exit. */ }
      }));
      subscriptions.set(attempt,dispose);
    }
    const receiver=Object.freeze({
      start:()=>verified(()=>{
        consent();
        claims.submit(request);
        claims.approve(request);
        const result=claims.claim(request);
        if (!result.acquired) return {state:result.state,acquired:false};
        if (launchTree) {
          unstarted.set(result.attempt,ticket.command);
          watch(result.attempt);
        }
        return {...result,route:'new-session',provider:ticket.provider,
          context:transferContext(ticket)};
      }),
      launch:(attempt,spawn)=>verified(reserve=>{
        requireState(launchTree ? spawn===undefined : typeof spawn==='function','Check the configured supervisor');
        return claims.launchPrepared(request,attempt,normalized=>{
          // Directory resolution and supervisor checks may invalidate the channel.
          current();
          if (encrypted) reserve(attempt);
          // Directory resolution and the durable reservation can outlast
          // the earlier queue snapshot. Recheck both endpoints before spawn.
          permitted();
          // Snapshot checks can outlive approval even on an active channel.
          consent();
          const time=(now??Date.now)();
          requireState(Number.isSafeInteger(time) && time>=0 && time<ticket.expires,'Transfer expired before launch');
          current();
          const grant={attempt,provider:ticket.provider,route:'new-session',
            context:transferContext(ticket)};
          if (!launchTree) return ()=>spawn(grant);
          current();
          return ()=>{
            // A throw from launch may mean that only the response was lost.
            unstarted.delete(attempt);
            return launchTree(normalized,attempt,grant);
          };
        });
      }),
      revoke,
      stopped:attempt=>{
        const result=claims.stopped(request,attempt);
        if (encrypted && result.attempt===attempt && ['finished','cancelled'].includes(result.state)) {
          subscriptions.get(attempt)?.();
          subscriptions.delete(attempt);
          unstarted.delete(attempt);
          const proof=Object.freeze({});
          confirmedExits.set(proof,{destination,command:ticket.command,attempt});
          try { destination.releaseTransferWorkspace(proof); }
          finally { confirmedExits.delete(proof); }
        }
        return result;
      }
    });
    if (encrypted) {
      const control=claimControl(db,hostId);
      incoming.set(receiver,(registry,previousCommand)=>{
        requireState(registry===destination,'Check the destination registry');
        permitted();
        const time=(now??Date.now)();
        const live=control.current();
        requireState(live?.ready===1 && live.controller===controller && live.generation===generation &&
          Number.isSafeInteger(time) && time>=0 && time<ticket.expires,'Review controller and transfer expiry');
        requireState(!db.prepare('SELECT 1 FROM local_claim WHERE command=?').get(ticket.command),
          'Resolve the existing command before linking');
        if (ticket.returnToEvent) {
          requireState(!db.prepare("SELECT 1 FROM local_claim WHERE task=? AND state IN ('claimed','cancelling')")
            .get(ticket.taskId),'Confirm exit of the previous writer');
          if (previousCommand) requireState(db.prepare(`SELECT 1 FROM local_claim WHERE command=? AND task=?
            AND state IN ('finished','cancelled')`).get(previousCommand,ticket.taskId),'Confirm exit of the previous writer');
        }
        current();
        return Object.freeze({hostId,realmId,logicalProjectId,checkoutId,taskId:ticket.taskId,
          command:ticket.command,eventId:ticket.eventId,returnToEvent:ticket.returnToEvent,digest:artifact,commit:ticket.commit,changes:ticket.changes,patchPaths:selected});
      });
    }
    return receiver;
  }
  // Select the receiving mode once at the trusted boundary. An encrypted
  // endpoint never exposes the plaintext entry point to its transport.
  if (!encrypted) return Object.freeze({receive});
  return Object.freeze({
    async receiveEncrypted(envelope) {
      current();
      const bytes=await channel.open(envelope,recipientKey);
      return receive(bytes);
    }
  });
}

// Re-read the source after asynchronous encryption and check authorization
// synchronously just before passing ciphertext to the transport.
export async function deliverTransfer(readHistory,selection,gate,channel,signingKey,send) {
  const fixed=Object.freeze({...selection});
  const {now=Date.now,elapsed=()=>performance.now()}=gate;
  let wall=0,tick=0,remaining=Infinity,revoked=false;
  const stop=Promise.withResolvers();
  const unsubscribe=channel.onRevoked?.(()=>{revoked=true;stop.resolve();});
  // Never regain time after a forward wall jump. A backwards observation
  // invalidates this delivery even if the original absolute expiry is ahead.
  function sample() {
    requireState(!revoked && channel.active()===true,'Review changed during encryption');
    const time=now(), next=elapsed();
    requireState(Number.isSafeInteger(fixed.expires) && Number.isSafeInteger(time) &&
      time>=wall && Number.isFinite(next) && next>=tick,'Review expired transfer');
    remaining=Math.min(fixed.expires-time,remaining-(next-tick));
    requireState(remaining>0,'Review expired transfer');
    wall=time;
    tick=next;
    return time;
  }
  async function wait(load) {
    sample();
    let timer;
    const timeout=new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(new Error('Review expired transfer')),
        Math.min(Math.ceil(remaining),2147483647));
    });
    try {
      const result=await Promise.race([stop.promise,timeout,Promise.try(load)]);
      sample();
      return result;
    } finally { clearTimeout(timer); }
  }
  try {
    const checked={approved:text=>gate.approved(text),inspect:(...args)=>gate.inspect(...args),now:sample};
    const bytes=releaseTransfer(await wait(readHistory),fixed,checked,(_target,text)=>text);
    const envelope=await wait(()=>channel.seal(bytes,signingKey));
    const history=await wait(readHistory);
    return releaseTransfer(history,fixed,checked,(target,reviewed)=>{
      requireState(bytes===reviewed,'Review changed during encryption');
      return send(target,envelope);
    });
  } finally { unsubscribe?.(); }
}
