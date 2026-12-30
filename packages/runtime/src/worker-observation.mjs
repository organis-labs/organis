import {freemem, totalmem} from 'node:os';

const MiB = 1024 * 1024;

function count(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('Invalid worker observation');
  }
  return value;
}

function vector(ram, cpu, gpu, slots) {
  return Object.freeze({ram:count(ram), cpu:count(cpu), gpu:count(gpu), slots:count(slots)});
}

function memory() {
  return {totalBytes:totalmem(), freeBytes:freemem()};
}

// The local controller supplies a trusted capacity policy and two explicit
// readings for this device. load measures non-CI CPU, GPU and occupied slots.
// ci reports committed capacity (even when idle); use a fresh all-zero record
// only when CI is known idle. Physical free memory may already reflect part of
// that commitment. Charging it again is conservative without per-job attribution.
// The budget ledger accounts for Organis reservations independently.
export function observeLocalWorker(policy, load, ci, {now=Date.now, readMemory=memory}={}) {
  const {id, paused, total, safety} = policy;
  const sampledAt = count(now());
  if (typeof id !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(id) ||
      typeof paused !== 'boolean' || load?.id !== id || ci?.id !== id ||
      count(load.at) > sampledAt || count(ci.at) > sampledAt) {
    throw new Error('Invalid worker observation');
  }
  const {totalBytes, freeBytes} = readMemory();
  if (count(totalBytes) < MiB || count(freeBytes) > totalBytes) {
    throw new Error('Invalid worker memory reading');
  }
  // Round free memory down independently; a fractional MiB must not
  // satisfy an integer request. A configured ceiling never creates RAM.
  const ram = Math.min(Math.floor(totalBytes / MiB), count(total.ram));
  const free = Math.min(ram, Math.floor(freeBytes / MiB));
  const occupied = key => count(load[key]) + count(ci[key]);
  return Object.freeze({
    id, paused,
    // Never refresh an old CI report by taking another local measurement.
    at:Math.min(sampledAt, load.at, ci.at),
    ciUsed:vector(ci.ram,ci.cpu,ci.gpu,ci.slots),
    sampleTimes:Object.freeze({memory:sampledAt,load:load.at,ci:ci.at}),
    total:vector(ram, total.cpu, total.gpu, total.slots),
    used:vector(ram - free + count(ci.ram), occupied('cpu'), occupied('gpu'), occupied('slots')),
    safety:vector(safety.ram, safety.cpu, safety.gpu, safety.slots),
  });
}

// The controller supplies a complete, authenticated runner inventory and the
// local policy for every runner sharing this device. Only emit aggregate load.
// A runner is charged its full reservation until explicitly online and idle.
export function observeRunnerLoad({id,scope,runners},inventory) {
  const unavailable=()=>{throw new Error('Incomplete CI observation');};
  if (typeof id!=='string' || !id || typeof scope!=='string' || !scope ||
      inventory?.scope!==scope || !Array.isArray(inventory.runners) ||
      inventory.total_count!==inventory.runners.length ||
      !Array.isArray(runners) || !runners.length) unavailable();
  const index=new Map();
  for (const row of inventory.runners) {
    if (!Number.isSafeInteger(row?.id) || row.id<1 || index.has(row.id)) unavailable();
    index.set(row.id,row);
  }
  const result={id,at:count(inventory.at),ram:0,cpu:0,gpu:0,slots:0};
  for (const policy of runners) {
    const row=index.get(policy.runnerId);
    if (!row || row.status!=='online' || typeof row.busy!=='boolean') unavailable();
    index.delete(policy.runnerId);
    const {ram,cpu,gpu,slots}=policy;
    const capacity=vector(ram,cpu,gpu,slots);
    if (!ram || !cpu || !slots) unavailable();
    if (row.busy) {
      for (const key of Object.keys(capacity)) result[key]=count(result[key]+capacity[key]);
    }
  }
  return Object.freeze(result);
}

// Parse only the two rows from a supervised fixture. PIDs, command lines
// and raw operating-system output never enter the reservation ledger.
export function fixtureMemoryRows(text,owner,parent,child,platform) {
  const invalid=()=>{throw new Error('Incomplete fixture memory observation');};
  if (!['win32','darwin','linux'].includes(platform) || typeof text!=='string' ||
      text.length>512 || ![owner,parent,child].every(n=>Number.isSafeInteger(n) && n>0) ||
      new Set([owner,parent,child]).size!==3) invalid();
  const rows=new Map();
  for (const line of text.trim().split(/\r?\n/)) {
    const match=/^[ \t]*([1-9]\d*)[ \t]+([1-9]\d*)[ \t]+([1-9]\d*)[ \t]*$/.exec(line);
    if (!match) invalid();
    const [pid,ppid,size]=match.slice(1).map(Number);
    if (!Number.isSafeInteger(size) || rows.has(pid) ||
        !(pid===parent && ppid===owner || pid===child && ppid===parent)) invalid();
    rows.set(pid,Math.ceil(size/(platform==='win32'?MiB:1024)));
  }
  if (rows.size!==2) invalid();
  return Object.freeze({parentMiB:rows.get(parent),childrenMiB:rows.get(child)});
}
