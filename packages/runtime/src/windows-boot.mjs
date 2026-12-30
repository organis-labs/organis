import {execFileSync} from 'node:child_process';

const root=String.raw`C:\Windows`;
const system=root+'\\System32', home=system+'\\WindowsPowerShell\\v1.0';

// The inbox Windows PowerShell WMI type accelerator does not require a
// CimCmdlets module manifest. Keep the same UTC ticks as the CIM reader
// so an existing controller can still recognize its own boot.
const script=String.raw`
$ErrorActionPreference='Stop'
$PSModuleAutoLoadingPreference='None'
$query=[wmisearcher]'SELECT LastBootUpTime FROM Win32_OperatingSystem'
try {
  $rows=@($query.Get())
  if ($rows.Count -ne 1 -or !$rows[0].LastBootUpTime) { throw 'Unknown boot' }
  $boot=[System.Management.ManagementDateTimeConverter]::ToDateTime($rows[0].LastBootUpTime)
  [Console]::WriteLine($boot.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture))
} finally { $query.Dispose() }
`;

export function windowsBootTicks(systemRoot,execute=execFileSync) {
  if (systemRoot?.toLowerCase()!==root.toLowerCase()) throw Error('Unknown system root');
  const output=execute(home+'\\powershell.exe',['-NoLogo','-NoProfile','-NonInteractive','-Command',script],{
    encoding:'utf8',timeout:15000,maxBuffer:512,windowsHide:true,shell:false,
    stdio:['ignore','pipe','ignore'],cwd:system,
    env:{SystemRoot:root,WINDIR:root,SystemDrive:'C:',PATH:system,PSModulePath:home+'\\Modules'}
  });
  if (typeof output!=='string' || !/^[1-9][0-9]{17}(?:\r?\n)?$/.test(output)) throw Error('Unknown boot');
  return output.trim();
}
