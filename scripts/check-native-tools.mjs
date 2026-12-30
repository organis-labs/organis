// npm can report success after skipping optional platform packages.
// Check presence and version before any installer can fetch a fallback.
import {readFileSync,statSync,openSync,readSync,closeSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const platforms = new Map([
  ['linux-x64',['linux','x64','linux-x64-gnu']],
  ['windows-x64',['win32','x64','win32-x64-msvc']],
  ['macos-arm64',['darwin','arm64','darwin-arm64']]
]);

// Catch a stale cross-platform cache before launching either binary. This
// checks architecture only. npm ci is still responsible for package integrity.
function matchesTarget(path,target) {
  const fd=openSync(path,'r');
  try {
    const header=Buffer.alloc(64);
    if (readSync(fd,header,0,64,0)!==64) return false;
    if (target==='linux-x64') return header.readUInt32BE(0)===0x7f454c46 &&
      header[4]===2 && header[5]===1 && header.readUInt16LE(18)===0x3e;
    if (target==='macos-arm64') return header.readUInt32LE(0)===0xfeedfacf &&
      header.readUInt32LE(4)===0x0100000c;
    const offset=header.readUInt32LE(60);
    if (header.readUInt16LE(0)!==0x5a4d || offset<64) return false;
    return readSync(fd,header,0,26,offset)===26 && header.readUInt32LE(0)===0x4550 &&
      header.readUInt16LE(4)===0x8664 && header.readUInt16LE(24)===0x20b;
  } finally { closeSync(fd); }
}

export function checkTools(root,target) {
  if (!platforms.has(target)) throw new Error('Unsupported build target');
  const [os,cpu,nx]=platforms.get(target);
  const json=file=>JSON.parse(readFileSync(join(root,file),'utf8'));
  const {packages}=json('package-lock.json');
  const versions={};
  for (const [tool,name,binary] of [
    ['nx','@nx/nx-'+nx,'nx.'+nx+'.node'],
    ['esbuild','@esbuild/'+os+'-'+cpu,os==='win32'?'esbuild.exe':'bin/esbuild']
  ]) {
    const entry='node_modules/'+name;
    const expected=packages['node_modules/'+tool]?.version;
    const pin=packages[entry];
    if (!expected || pin?.version!==expected || !pin.os?.includes(os) || !pin.cpu?.includes(cpu))
      throw new Error('Unexpected lock entry for '+name);
    const pkg=json(entry+'/package.json');
    const file=statSync(join(root,entry,binary));
    if (pkg.name!==name || pkg.version!==expected || !file.isFile() || !file.size ||
        !matchesTarget(join(root,entry,binary),target))
      throw new Error('Invalid native tool installation for '+name);
    versions[tool]=expected;
  }
  return versions;
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const target=process.argv[2];
  const platform=platforms.get(target);
  if (!platform || platform[0]!==process.platform || platform[1]!==process.arch)
    throw new Error('Runner does not match the requested native platform');
  console.log(target,checkTools(process.cwd(),target));
}
