import {execFile} from 'node:child_process';
import {statfs} from 'node:fs/promises';
import {promisify} from 'node:util';

const execute=promisify(execFile);
const root=String.raw`C:\Windows`;
const system=root+'\\System32';
const home=system+'\\WindowsPowerShell\\v1.0';

// Only system Windows PowerShell and its inbox CIM module. No provider
// arguments, paths, host names or environment variables from the caller.
// Get-CimInstance is local by default. Only aggregate counts reach stdout.
const script=String.raw`
$ErrorActionPreference='Stop'
$PSModuleAutoLoadingPreference='None'
Import-Module "$PSHOME\Modules\CimCmdlets\CimCmdlets.psd1" -ErrorAction Stop
$os=@(Get-CimInstance -ClassName Win32_OperatingSystem -Property TotalVisibleMemorySize,FreePhysicalMemory,TotalVirtualMemorySize,FreeVirtualMemory)
if ($os.Count -ne 1) { throw 'Missing totals' }
$sum=[uint64]0
$size=[uint64]0
$files=@(Get-CimInstance -ClassName Win32_PageFileUsage -Property AllocatedBaseSize,CurrentUsage)
if ($files.Count -eq 0) { throw 'No pagefile counters' }
foreach ($page in $files) {
  if ($null -eq $page.AllocatedBaseSize -or $null -eq $page.CurrentUsage -or
      $page.CurrentUsage -gt $page.AllocatedBaseSize) { throw 'Missing usage' }
  $sum += [uint64]$page.CurrentUsage
  $size += [uint64]$page.AllocatedBaseSize
}
$m=$os[0]
$values=@($m.TotalVisibleMemorySize,$m.FreePhysicalMemory,$m.TotalVirtualMemorySize,$m.FreeVirtualMemory,$size,$sum)
if ($values -contains $null) { throw 'Missing counter' }
[Console]::WriteLine(($values -join ','))
`;

export async function readWindows(signal) {
  if (process.platform!=='win32' || process.env.SystemRoot?.toLowerCase()!==root.toLowerCase()) {
    throw new Error('Unsupported Windows observer');
  }
  try {
    // Measure the checkpoint volume before changing the command's own cwd.
    const [{bavail,bsize},{stdout,stderr}]=await Promise.all([
      statfs('.',{bigint:true}),
      execute(home+'\\powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{
        cwd:system,windowsHide:true,shell:false,timeout:1500,maxBuffer:4096,signal,
        env:{SystemRoot:root,WINDIR:root,PATH:system,PSModulePath:home+'\\Modules'}
      })
    ]);
    if (signal?.aborted || stderr || bavail<0n || bsize<=0n) throw new Error();
    return {platform:'win32',stdout,freeDiskMiB:Number((bavail*bsize)/1048576n)};
  } catch {
    // Child process errors may include command lines or provider details.
    throw new Error('Unavailable Windows counters');
  }
}

// Windows reports OS memory in KiB and pagefile use in MiB. Use the lower
// of physical and virtual free fractions as a conservative local heuristic,
// independent of macOS pressure codes. An empty pagefile query is unknown.
export function decodeWindows(raw) {
  if (raw?.platform!=='win32') return;
  const {stdout,freeDiskMiB}=raw;
  if (typeof stdout!=='string' || stdout.length>160 ||
      !/^(?:[0-9]{1,16},){5}[0-9]{1,16}(?:\r?\n)?$/.test(stdout) ||
      !Number.isSafeInteger(freeDiskMiB) || freeDiskMiB<0) return;
  const values=stdout.split(',').map(Number);
  if (!values.every(Number.isSafeInteger)) return;
  const [physical,freePhysical,virtual,freeVirtual,capacity,current]=values;
  if (!physical || !virtual || !capacity || freePhysical>physical || freeVirtual>virtual ||
      current>capacity || !Number.isSafeInteger(current*100)) return;
  const remaining=Math.min(freePhysical/physical,freeVirtual/virtual);
  const level=remaining<=0.05?'critical':remaining<=0.10?'warning':'normal';
  return {level,used:current*100,freeDiskMiB};
}
