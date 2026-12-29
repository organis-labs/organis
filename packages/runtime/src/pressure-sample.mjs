import {execFile} from 'node:child_process';
import {statfs} from 'node:fs/promises';
import {promisify} from 'node:util';
import {observeLocalWorker} from './worker-observation.mjs';
import {readWindows,decodeWindows} from './windows-pressure.mjs';
import {pressureGate} from './checkpoint.mjs';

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
  return async function sample(tree,limits) {
    if (busy) return unknown;
    busy=true;
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),timeoutMs);
    try {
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
      if (!baseline || start<baseline.end || end-baseline.start>maxAgeMs) {
        prior={start,end,used:current.used};
        return unknown;
      }
      if (elapsed<1000) return unknown;
      prior={start,end,used:current.used};
      // The shortest possible interval bounds the observed rate from above.
      const swapMiBPerMinute=Math.ceil(Math.max(0,current.used-baseline.used)*600/elapsed);
      if (!valid(swapMiBPerMinute)) return unknown;
      const observation=Object.freeze({at:Math.min(at,baseline.start),treeMiB,swapMiBPerMinute,
        level:current.level,freeDiskMiB:current.freeDiskMiB});
      return Object.freeze({...pressureGate(observation,{now:end,maxAgeMs,minDiskMiB,maxSwapMiBPerMinute}),
        observation});
    } catch {
      prior=undefined;
      return unknown;
    } finally {
      clearTimeout(timer);
      controller.abort();
      busy=false;
    }
  };
}

// The pressure observation's oldest input bounds the life of a reservation.
// The normal thirty-second capacity window cannot extend this shorter limit.
export function observeUnderPressure(policy,load,ci,sample,limits,options={}) {
  const worker=observeLocalWorker(policy,load,ci,options);
  const observation=sample?.observation;
  if (!observation) return Object.freeze({...worker,paused:true});
  const now=(options.now ?? Date.now)();
  const gate=pressureGate(observation,{...limits,now});
  const pressureExpires=observation.at+limits.maxAgeMs;
  if (!valid(pressureExpires) || pressureExpires<=now || sample.paused!==false ||
      gate.paused || policy.paused) return Object.freeze({...worker,paused:true});
  return Object.freeze({...worker,at:Math.min(worker.at,observation.at),pressureExpires});
}
