import test from 'node:test';
import assert from 'node:assert/strict';
import {decodeWindows,readWindows} from '../packages/runtime/src/windows-pressure.mjs';

const sample=(stdout='1000,400,2048,1024,512,11\r\n')=>({platform:'win32',stdout,freeDiskMiB:900});

test('Windows pagefile output uses the same hundredths of MiB as the pressure sampler',()=>{
  assert.deepEqual(decodeWindows(sample()),{level:'normal',used:1100,freeDiskMiB:900});
  assert.deepEqual(decodeWindows(sample('1000,400,2048,1024,512,0')),
    {level:'normal',used:0,freeDiskMiB:900});
  assert.equal(decodeWindows(sample('1000,100,2000,400,512,11')).level,'warning');
  assert.equal(decodeWindows(sample('1000,400,2000,200,512,11')).level,'warning');
  assert.equal(decodeWindows(sample('1000,50,2000,400,512,11')).level,'critical');
  assert.equal(decodeWindows(sample('1000,400,2000,0,512,11')).level,'critical');
});

test('malformed, unavailable and inconsistent Windows counters never imply healthy capacity',()=>{
  for (const row of ['','1000,400,2000,400,0,0','1000,400,2000,400,512,513',
    '1000,1001,2000,400,512,1','1000,400,2000,2001,512,1','1000,400,0,0,512,1',
    '0,0,2000,400,512,1','1000,,2000,400,512,1','1000,400,2000,400,512,-1',
    '1000,400,2000,400,512,0.5','1000,400,2000,400,512,1\nmetadata',
    '1000,400,2000,400,9007199254740991,9007199254740991']) {
    assert.equal(decodeWindows(sample(row)),undefined);
  }
  for (const value of [undefined,{...sample(),freeDiskMiB:-1},{...sample(),platform:'other'}]) {
    assert.equal(decodeWindows(value),undefined);
  }
});

test('Windows reader refuses non-Windows systems without invoking PowerShell',
  {skip:process.platform==='win32'},async()=>{
    await assert.rejects(readWindows(new AbortController().signal),/Unsupported/);
  });

test('Windows readings feed the admission gate without treating a failed poll as zero usage',async()=>{
  const {pressureSampler}=await import('../packages/runtime/src/pressure-sample.mjs');
  let at=1000, raw=sample();
  const poll=pressureSampler({read:()=>raw,now:()=>at});
  const next=async()=>{
    at+=1000;
    return poll({at,treeMiB:1},{maxAgeMs:5000,minDiskMiB:500,maxSwapMiBPerMinute:60});
  };
  assert.equal((await next()).level,'unknown');
  assert.equal((await next()).level,'normal');
  raw=sample('1000,400,2048,1024,512,12');
  const rising=await next();
  assert.equal(rising.observation.swapMiBPerMinute,60);
  assert.equal(rising.paused,true);
  raw=sample('1000,40,2048,1024,512,12');
  assert.equal((await next()).checkpoint,true);
  raw=sample('');
  assert.equal((await next()).level,'unknown');
  raw=sample();
  assert.equal((await next()).paused,true);
  assert.equal((await next()).paused,false);
});
