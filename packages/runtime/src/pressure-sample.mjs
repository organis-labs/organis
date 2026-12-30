import {execFile} from 'node:child_process';
import {statfs} from 'node:fs/promises';
import {promisify} from 'node:util';
import {observeLocalWorker} from './worker-observation.mjs';
import {readWindows,decodeWindows} from './windows-pressure.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {pressureGate,handlePressure} from './checkpoint.mjs';

const run=promisify(execFile);
const valid=n=>Number.isSafeInteger(n) && n>=0;
const unknown=Object.freeze({level:'unknown',paused:true,checkpoint:false,localDisk:false});
const levels=new Map([['1','normal'],['2','warning'],['4','critical']]);

// Read only aggregate values. The caller must run on the local checkpoint
// volume. Do not infer available space on any other volume from this sample.
async function readMac(signal) {
  if (process.platform!=='darwin') throw new Error('Unsupported observer');
  const [{stdout},{bavail,bsize}]=await Promise.all([
    run('/usr/sbin/sysctl',['-n','kern.memorystatus_vm_pressure_level','vm.swapusage'],
      {signal,timeout:1500,maxBuffer:4096,env:{LC_ALL:'C'}}),
    statfs('.',{bigint:true})
  ]);
  if (bavail<0n || bsize<=0n) throw new Error('Missing capacity');
  return {stdout,freeDiskMiB:Number((bavail*bsize)/1048576n)};
}

function decode(raw) {
  if (raw.platform==='win32') return decodeWindows(raw);
  const {stdout,freeDiskMiB}=raw;
  if (typeof stdout!=='string' || stdout.length>4096 || !valid(freeDiskMiB)) return;
  const match=/^([124])\n[ \t]*total *= *(\d+\.\d{2})M +used *= *(\d+\.\d{2})M +free *= *(\d+\.\d{2})M(?: +\(encrypted\))?\s*$/.exec(stdout);
  if (!match) return;
  const [total,used,free]=match.slice(2).map(s=>Number(s.replace('.','')));
  if (![total,used,free].every(valid) || used>total || free>total || Math.abs(total-used-free)>1) return;
  return {level:levels.get(match[1]),used,freeDiskMiB};
}

// One instance per local observer. A trusted supervisor supplies only its
// aggregate process-tree memory and timestamp. No process enumeration here.
// Net growth uses two consecutive readings; churn within the interval is
// invisible. Round positive growth up and require a new baseline after gaps.
export function pressureSampler({read=process.platform==='win32'?readWindows:readMac,now=Date.now,timeoutMs=2000}={}) {
  if (!valid(timeoutMs) || timeoutMs<1 || timeoutMs>5000) throw new Error('Invalid sample timeout');
  let prior, busy=false;
  return async function sample(tree,limits,signal) {
    if (busy) return unknown;
    busy=true;
    const controller=new AbortController();
    const cancel=()=>controller.abort();
    const timer=setTimeout(cancel,timeoutMs);
    signal?.addEventListener('abort',cancel,{once:true});
    try {
      signal?.throwIfAborted();
      const start=now();
      const {maxAgeMs,minDiskMiB,maxSwapMiBPerMinute}=limits;
      const {at,treeMiB}=tree;
      if (![start,maxAgeMs,minDiskMiB,maxSwapMiBPerMinute,at,treeMiB].every(valid) ||
          maxAgeMs<1000 || at>start || start-at>maxAgeMs) {
        prior=undefined;
        return unknown;
      }
      const expired=new Promise(resolve=>controller.signal.addEventListener('abort',()=>resolve(null),{once:true}));
      const raw=await Promise.race([expired,read(controller.signal)]);
      const current=raw && decode(raw);
      const end=now();
      if (!current || !valid(end) || end<start || end-at>maxAgeMs || end-start>=timeoutMs) {
        prior=undefined;
        return unknown;
      }
      const baseline=prior;
      const elapsed=start-baseline?.end;
      const reset=!baseline || start<baseline.end || end-baseline.start>maxAgeMs;
      if (reset || elapsed<1000) {
        if (reset)
          prior={start,end,used:current.used};
        if (current.level!=='critical' || (baseline && start<baseline.end)) return unknown;
        const observation=Object.freeze({at,treeMiB,swapMiBPerMinute:null,
          level:current.level,freeDiskMiB:current.freeDiskMiB});
        return Object.freeze({...pressureGate(observation,{now:end,maxAgeMs,minDiskMiB,maxSwapMiBPerMinute}),
          sampledAt:start,observation});
      }
      prior={start,end,used:current.used};
      // The shortest possible interval bounds the observed rate from above.
      const swapMiBPerMinute=Math.ceil(Math.max(0,current.used-baseline.used)*600/elapsed);
      if (!valid(swapMiBPerMinute)) return unknown;
      const observation=Object.freeze({at:Math.min(at,baseline.start),treeMiB,swapMiBPerMinute,
        level:current.level,freeDiskMiB:current.freeDiskMiB});
      return Object.freeze({...pressureGate(observation,{now:end,maxAgeMs,minDiskMiB,maxSwapMiBPerMinute}),
        sampledAt:start,observation});
    } catch {
      prior=undefined;
      return unknown;
    } finally {
      signal?.removeEventListener('abort',cancel);
      clearTimeout(timer);
      controller.abort();
      busy=false;
    }
  };
}

// Publish independently of allocation attempts. A failed poll must fence
// earlier samples even if load collection is temporarily unavailable.
export function workerPressureSampler({id,budget,...options}) {
  const poll=pressureSampler(options);
  const now=options.now ?? Date.now;
  return async (tree,limits,signal)=>{
    const sample=await poll(tree,limits,signal);
    const pressureAt=sample.sampledAt ?? now();
    const pressureExpires=sample.observation?.at+Math.min(30000,limits.maxAgeMs);
    const paused=sample.paused || !valid(pressureExpires) || pressureExpires<=now();
    const accepted=budget.recordPressure({id,pressureAt,paused,pressureExpires});
    if (!accepted && !sample.paused) return unknown;
    return Object.freeze({...sample,workerId:id});
  };
}

// The pressure observation's oldest input bounds the life of a reservation.
// The normal thirty-second capacity window cannot extend this shorter limit.
export function observeUnderPressure(policy,load,ci,sample,limits,options={}) {
  const worker=observeLocalWorker(policy,load,ci,options);
  const observation=sample?.observation;
  // The oldest input bounds freshness, but the poll start orders pressure
  // readings independently of later local memory and CI observations.
  const pressureAt=sample?.sampledAt;
  if ((sample?.workerId!==undefined && sample.workerId!==worker.id) ||
      !observation || !valid(pressureAt) || pressureAt<observation.at || pressureAt>worker.sampleTimes.memory)
    return Object.freeze({...worker,paused:true,pressureAt:worker.sampleTimes.memory});
  const now=(options.now ?? Date.now)();
  const gate=pressureGate(observation,{...limits,now});
  const pressureExpires=observation.at+Math.min(30000,limits.maxAgeMs);
  if (!valid(pressureExpires) || pressureExpires<=now || sample.paused!==false ||
      gate.paused || policy.paused) return Object.freeze({...worker,paused:true,pressureAt});
  return Object.freeze({...worker,pressureAt,pressureExpires});
}

// One controller loop per host. Tree readings and assigned snapshots come
// from the supervisor. No credentials, process signals or provider calls.
export async function monitorWorkerPressure({id,budget,limits,intervalMs,tree,assignments,
  cache,spill,report,signal,now=Date.now,read,timeoutMs}) {
  if (!signal || !valid(intervalMs) || intervalMs<1000 || intervalMs>=limits.maxAgeMs ||
      intervalMs>=30000 || ![tree,assignments,report].every(fn=>typeof fn==='function'))
    throw new Error('Invalid pressure monitor');
  const poll=workerPressureSampler({id,budget,read,now,timeoutMs});
  const pause=()=>budget.recordPressure({id,pressureAt:now(),paused:true});
  const transfers=new AbortController();
  const stop=AbortSignal.any([signal,transfers.signal]);
  let pending;
  try {
    pause();
    while (!signal.aborted) {
      let measurement;
      try { measurement=tree(); } catch { measurement=null; }
      const sample=await poll(measurement,limits,signal);
      if (signal.aborted) break;
      const results=[];
      if (sample.checkpoint && sample.localDisk) {
        for (const {store,task,sourceLease,capture} of assignments()) {
          if (signal.aborted) break;
          if (task?.source!==id || !sourceLease) {
            results.push({blocked:'assignment'});
            continue;
          }
          try {
            const existing=store.pendingAssigned(task.task,task.target);
            if (existing) {
              if (existing.sourceLease!==sourceLease || existing.attempt!==task.attempt)
                throw new Error('Different checkpoint owner');
              results.push({ticket:existing.ticket,reused:true});
              continue;
            }
            const result=handlePressure(sample.observation,{...limits,now:now()},
              {store,task,sourceLease,capture,signal});
            results.push(result.ticket ? {ticket:result.ticket,reused:false} :
              {blocked:result.blocked ?? 'stale'});
          } catch {
            results.push({blocked:'checkpoint-unavailable'});
          }
        }
      } else if (sample.level==='warning' && cache && spill && !pending) {
        // A blocked cache adapter cannot hold the next critical poll.
        const {transfer}=handlePressure(sample.observation,{...limits,now:now()},
          {cache,spill,signal:stop});
        if (transfer) pending=transfer.then(()=>true,()=>false).finally(()=>{pending=undefined;});
      }
      if (signal.aborted) break;
      report({sample,results,spilling:Boolean(pending),
        blocked:sample.checkpoint && !sample.localDisk ? 'insufficient-disk' : null});
      try { await delay(intervalMs,undefined,{signal}); }
      catch (error) { if (!signal.aborted) throw error; }
    }
  } finally {
    transfers.abort();
    pause();
  }
}
