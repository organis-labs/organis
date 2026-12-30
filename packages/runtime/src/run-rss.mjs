import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const execute=promisify(execFile);
const valid=n=>Number.isSafeInteger(n) && n>0 && n<=0xffffffff;
function check(ok) {
  if (!ok) throw Error('Incomplete run memory observation');
}

// Only inspect children of the owned wrapper. Never request executable
// names, arguments, paths, accounts or a full process table.
async function children(parents,options) {
  try {
    const {stdout,stderr}=await execute('/usr/bin/pgrep',['-P',parents.join(',')],options);
    check(!stderr && /^([1-9]\d*\n)+$/.test(stdout));
    const ids=stdout.trim().split('\n').map(Number);
    check(ids.every(valid) && new Set(ids).size===ids.length);
    return ids;
  } catch (error) {
    if (error.code===1 && error.stdout==='' && error.stderr==='') return [];
    throw error;
  }
}

async function unixRows(root,options) {
  const ids=new Set([root]);
  let layer=[root];
  for (let depth=0;layer.length;depth++) {
    check(depth<16 && ids.size<=128);
    layer=await children(layer,options);
    for (const id of layer) {
      check(!ids.has(id) && ids.size<128);
      ids.add(id);
    }
  }
  const {stdout,stderr}=await execute('/bin/ps',['-p',[...ids].join(','),'-o','pid=,ppid=,rss='],options);
  const after=await children([...ids],options);
  check(!stderr && after.length===ids.size-1 && after.every(pid=>pid!==root && ids.has(pid)));
  return {stdout,ids};
}

async function windowsRows(root,options) {
  const systemRoot='C:\\Windows',system=systemRoot+'\\System32',home=system+'\\WindowsPowerShell\\v1.0';
  check(process.env.SystemRoot?.toLowerCase()===systemRoot.toLowerCase());
  const script=String.raw`
$ErrorActionPreference='Stop'
$PSModuleAutoLoadingPreference='None'
Import-Module "$PSHOME\Modules\CimCmdlets\CimCmdlets.psd1"
$ids=@([uint32]${root})
$layer=$ids
for ($depth=0; $layer.Count; $depth++) {
  if ($depth -ge 16) { throw 'depth' }
  $filter=($layer.ForEach({ "ParentProcessId=$_" }) -join ' OR ')
  $rows=@(Get-CimInstance -ClassName Win32_Process -Filter $filter -Property ProcessId)
  if ($ids.Count+$rows.Count -gt 128) { throw 'size' }
  $layer=@($rows.ForEach({ $_.ProcessId }))
  $ids+=$layer
}
$filter="ProcessId=${root} OR "+($ids.ForEach({ "ParentProcessId=$_" }) -join ' OR ')
$rows=@(Get-CimInstance -ClassName Win32_Process -Filter $filter -Property ProcessId,ParentProcessId,WorkingSetSize)
if ($rows.Count -ne $ids.Count) { throw 'changed' }
foreach ($item in $rows) {
  if ($ids -notcontains $item.ProcessId) { throw 'changed' }
  [Console]::WriteLine("{0} {1} {2}",$item.ProcessId,$item.ParentProcessId,$item.WorkingSetSize)
}`;
  const {stdout,stderr}=await execute(home+'\\powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',script],
    {...options,cwd:system,env:{SystemRoot:systemRoot,WINDIR:systemRoot,PATH:system,PSModulePath:home+'\\Modules'}});
  check(!stderr);
  return {stdout};
}

export function aggregateRunMemory({stdout,ids},owner,root,provider,platform) {
  check([owner,root,provider].every(valid) && new Set([owner,root,provider]).size===3);
  check(['darwin','linux','win32'].includes(platform) && typeof stdout==='string' && stdout.length<=8192);
  const rows=new Map();
  for (const line of stdout.trim().split(/\r?\n/)) {
    const match=/^[ \t]*([1-9]\d*)[ \t]+([1-9]\d*)[ \t]+([1-9]\d*)[ \t]*$/.exec(line);
    check(match);
    const [pid,parent,rss]=match.slice(1).map(Number);
    check(valid(pid) && valid(parent) && pid!==owner && !rows.has(pid) && rows.size<128 &&
      (!ids || ids.has(pid)) && Number.isSafeInteger(rss));
    rows.set(pid,{parent,rss});
  }
  check((!ids || rows.size===ids.size) && rows.get(root)?.parent===owner && rows.get(provider)?.parent===root);
  let total=0;
  for (const [pid,row] of rows) {
    if (pid===root) continue;
    let current=pid;
    for(let depth=0;current!==root;depth++) {
      check(depth<16 && rows.has(current));
      current=rows.get(current).parent;
    }
    total+=row.rss;
    check(Number.isSafeInteger(total));
  }
  const unit=platform==='win32'?1048576:1024;
  return Object.freeze({parentMiB:Math.ceil(rows.get(root).rss/unit),childrenMiB:Math.ceil(total/unit),
    descendants:rows.size-1});
}

export async function sampleOwnedTree(child,provider) {
  const root=child?.pid;
  const live=()=>valid(root) && child.connected && child.exitCode===null && child.signalCode===null;
  check(live() && valid(provider) && ['linux','darwin','win32'].includes(process.platform));
  const controller=new AbortController();
  const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(5000)]);
  const stop=()=>controller.abort();
  child.once('exit',stop);
  try {
    const options={cwd:'/',env:{LC_ALL:'C'},maxBuffer:8192,windowsHide:true,shell:false,signal};
    const rows=await (process.platform==='win32'?windowsRows:unixRows)(root,options);
    check(live() && !signal.aborted);
    return aggregateRunMemory(rows,process.pid,root,provider,process.platform);
  } catch { throw Error('Run memory unavailable'); }
  finally { child.off('exit',stop); }
}
