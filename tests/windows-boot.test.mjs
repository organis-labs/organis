import assert from 'node:assert/strict';
import test from 'node:test';
import {windowsBootTicks} from '../packages/runtime/src/windows-boot.mjs';

const root='C:\\Windows', ticks='639340000000000000';

test('boot probe uses the system PowerShell with an isolated environment and returns exact UTC ticks',()=>{
  const value=windowsBootTicks('c:\\WINDOWS',(path,args,options)=>{
    assert.equal(path,root+'\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    assert.deepEqual(args.slice(0,-1),['-NoLogo','-NoProfile','-NonInteractive','-Command']);
    assert.match(args.at(-1),/SELECT LastBootUpTime FROM Win32_OperatingSystem/);
    assert.equal(options.shell,false);
    assert.equal(options.timeout,15000);
    assert.equal(options.cwd,root+'\\System32');
    assert.deepEqual(options.env,{SystemRoot:root,WINDIR:root,SystemDrive:'C:',PATH:root+'\\System32',
      PSModulePath:root+'\\System32\\WindowsPowerShell\\v1.0\\Modules'});
    return ticks+'\r\n';
  });
  assert.equal(value,ticks);
});

test('unknown roots, failed command, missing or ambiguous boot ticks block enrollment',()=>{
  for (const path of [undefined,'','D:\\Windows','C:\\Windows\\..']) {
    assert.throws(()=>windowsBootTicks(path,()=>ticks),/Unknown system root/);
  }
  assert.throws(()=>windowsBootTicks(root,()=>{throw Error('unavailable');}),/unavailable/);
  for (const invalid of ['',undefined,'0',ticks.slice(1),ticks+'0',ticks+'\r\n'+ticks,ticks+' warning']) {
    assert.throws(()=>windowsBootTicks(root,()=>invalid),/Unknown boot/);
  }
});
