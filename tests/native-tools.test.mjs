import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {checkTools} from '../scripts/check-native-tools.mjs';

function fixture(target,otherCpu=false) {
  const bytes=Buffer.alloc(256);
  if (target==='windows-x64') {
    bytes.write('MZ');
    bytes.writeUInt32LE(128,60);
    bytes.write('PE',128);
    bytes.writeUInt16LE(otherCpu?0xaa64:0x8664,132);
    bytes.writeUInt16LE(0x20b,152);
  } else if (target==='linux-x64') {
    bytes.writeUInt32BE(0x7f454c46,0);
    bytes[4]=2;
    bytes[5]=1;
    bytes.writeUInt16LE(otherCpu?183:62,18);
  } else {
    bytes.writeUInt32LE(0xfeedfacf,0);
    bytes.writeUInt32LE(otherCpu?0x01000007:0x0100000c,4);
  }
  return bytes;
}

for (const [target,os,cpu,nx] of [
  ['linux-x64','linux','x64','linux-x64-gnu'],
  ['windows-x64','win32','x64','win32-x64-msvc'],
  ['macos-arm64','darwin','arm64','darwin-arm64']
]) test('requires both pinned native packages for '+target,t=>{
  const dir=mkdtempSync(join(tmpdir(),'native-tools-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const packages={};
  const write=(file,body)=>writeFileSync(join(dir,file),JSON.stringify(body));
  for (const [tool,name,file,version] of [
    ['nx','@nx/nx-'+nx,'nx.'+nx+'.node','1.0.0'],
    ['esbuild','@esbuild/'+os+'-'+cpu,os==='win32'?'esbuild.exe':'bin/esbuild','2.0.0']
  ]) {
    packages['node_modules/'+tool]={version};
    const base='node_modules/'+name;
    packages[base]={version,os:[os],cpu:[cpu]};
    write('package-lock.json',{packages});
    mkdirSync(join(dir,base,'bin'),{recursive:true});
    write(base+'/package.json',{name,version});
    assert.throws(()=>checkTools(dir,target),/ENOENT/);
    writeFileSync(join(dir,base,file),'');
    assert.throws(()=>checkTools(dir,target),/Invalid native tool/);
    for (const invalid of [Buffer.from('fixture'),fixture(target,true),
      fixture(target==='linux-x64'?'windows-x64':'linux-x64'),fixture(target).subarray(0,32)]) {
      writeFileSync(join(dir,base,file),invalid);
      assert.throws(()=>checkTools(dir,target),/Invalid native tool/);
    }
    writeFileSync(join(dir,base,file),fixture(target));
  }
  assert.deepEqual(checkTools(dir,target),{nx:'1.0.0',esbuild:'2.0.0'});
  packages['node_modules/nx'].version='3.0.0';
  write('package-lock.json',{packages});
  assert.throws(()=>checkTools(dir,target),/Unexpected lock/);
});
