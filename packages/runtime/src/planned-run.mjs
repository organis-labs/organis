import {planStopTargets} from './work-plan.mjs';
import {addAbortListener} from 'node:events';

// The trusted controller supplies one stop signal per task or plan. Only the
// handle returned by this exact claim may receive cancellation. Exit evidence
// and settlement remain separate, including when a stop request fails.
export function launchPlannedRun({budget,claims,request,lease,attempt},launch,signal) {
  if (!(signal instanceof AbortSignal) || typeof launch!=='function')
    throw new TypeError('Expected a plan stop signal and a supervisor');
  const input=structuredClone(request);
  const handle=budget.launchAssigned(lease,claims,input,attempt,(...args)=>{
    signal.throwIfAborted();
    return launch(...args);
  });
  if (typeof handle.cancel!=='function' || !(handle.closed instanceof Promise))
    throw new TypeError('Expected a supervised run');
  const outcome=Promise.withResolvers();
  let closed=false,requested=false;
  function stop() {
    if (closed || requested || !signal.aborted) return false;
    const result=handle.cancel(claims,input);
    if (result?.state!=='cancelling' || result.attempt!==attempt)
      throw new Error('Unconfirmed plan stop');
    requested=true;
    return true;
  }
  function notify() {
    // A shared signal can fire inside a sibling's launch transaction.
    queueMicrotask(()=>{
      if (closed) return;
      try {
        stop();
        outcome.resolve('cancelling');
      } catch {
        outcome.resolve('retry-stop');
      }
    });
  }
  // Register after commit. addAbortListener also delivers an abort that
  // occurred in the synchronous launch callback before it returned a handle.
  const subscription=addAbortListener(signal,notify);
  function detach() {
    closed=true;
    subscription[Symbol.dispose]();
    outcome.resolve('closed');
  }
  // Losing observation is not proof of exit. Keep the abort route live.
  handle.closed.then(detach,()=>outcome.resolve('exit-unknown'));
  return Object.freeze({ready:handle.ready,closed:handle.closed,stopStatus:outcome.promise,retryStop:stop});
}

// One registry per trusted plan and controller generation. Never accept
// handles, task IDs or cancellation messages supplied by a remote worker.
export function plannedRuns({budget,readPlan}) {
  if (typeof budget?.launchAssigned!=='function' || typeof readPlan!=='function')
    throw new TypeError('Expected a local budget and plan reader');
  const live=new Map();
  function launch({claims,request,lease,attempt},spawn) {
    const input=structuredClone(request);
    if (!attempt || live.has(attempt)) throw new Error('Duplicate or missing execution attempt');
    const entry={task:input.task,controller:new AbortController()};
    // A stop can arrive inside the synchronous launch transaction.
    live.set(attempt,entry);
    const forget=()=>{if (live.get(attempt)===entry) live.delete(attempt);};
    try {
      const run=launchPlannedRun({budget,claims,request:input,lease,attempt},spawn,entry.controller.signal);
      run.closed.then(forget,()=>{}); // Missing exit observation keeps cancellation available.
      return run;
    } catch (error) {
      // No usable handle. The ledger still fences any ambiguous launch.
      forget();
      throw error;
    }
  }
  function signal(targets) {
    const requested=[];
    for (const [attempt,{task,controller}] of live) {
      if (controller.signal.aborted || (targets && !targets.has(task))) continue;
      controller.abort();
      requested.push(attempt);
    }
    return requested;
  }
  function applyStops() {
    const plan=structuredClone(readPlan());
    if (plan?.current!==true) throw new Error('Refresh the work plan before selecting a subtree');
    if (plan.options?.stopped===true) return signal();
    const targets=planStopTargets(plan.snapshot,plan.options);
    return signal(targets);
  }
  return Object.freeze({launch,applyStops,stopAll:()=>signal()});
}
