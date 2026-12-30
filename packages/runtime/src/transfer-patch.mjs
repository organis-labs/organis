// A reviewed replacement set for small tracked text files. Never interpret
// sender-provided shell commands, Git arguments or destination directories.
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {lstat,mkdtemp,open,realpath,rm} from 'node:fs/promises';
import path from 'node:path';
import {indexCoverage,checkoutRoots} from './worktrees.mjs';

// Git for Windows expects NUL for configuration, not Node's device namespace
// path. Use Git's absolute disabled hook path, never a checkout-relative name.
const emptyConfig=process.platform==='win32'?'NUL':'/dev/null';
const limit=65536;
const hex=value=>typeof value==='string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
const uuid=value=>typeof value==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
function check(ok) {
  if (!ok) throw Error('Review the selected files, checkout and patch permissions.');
}
function git(cwd,args,input) {
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));
  const mode=process.platform!=='win32' && ['status','diff'].includes(args[0])
    ? ['-c','core.fileMode=true'] : [];
  return new Promise((resolve,reject)=>{
    const child=execFile('git',['--no-optional-locks','--literal-pathspecs','-c','core.fsmonitor=false',
      '-c','core.autocrlf=false','-c','core.hooksPath=/dev/null','-c','protocol.allow=never',
      '-c','protocol.file.allow=always',...mode,...args],{cwd,timeout:30000,maxBuffer:16*1024*1024,
      windowsHide:true,encoding:'buffer',env:{...env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:emptyConfig,
        GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1'}},(err,out)=>{
        // Only the fixed subcommand and numeric exit status are safe to report.
        if (err) return reject(Error(`Cannot verify the local Git checkout. (${args[0]}, ${Number.isInteger(err.code)?err.code:'unavailable'})`));
        try { resolve(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(out)); }
        catch { reject(Error('Expected UTF-8 Git metadata.')); }
      });
    child.stdin.on('error',()=>reject(Error('Git input was interrupted.')));
    child.stdin.end(input);
  });
}
function pathsOf(paths) {
  check(Array.isArray(paths) && paths.length>0 && paths.length<=32);
  const names=Array.from(paths).sort();
  check(new Set(names.map(n=>typeof n==='string'?n.toLowerCase():null)).size===names.length);
  for (const name of names) {
    check(typeof name==='string' && Buffer.byteLength(name)<=240 && name.split('/').every(part=>
      /^[a-zA-Z0-9_가-힣][a-zA-Z0-9_가-힣. -]*$/.test(part) && !/[. ]$/.test(part) &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]) *(?:\.|$)/i.test(part)));
  }
  return names;
}
// Compare only. Never normalize the selected path before review, reading
// or writing. A distinct tracked sibling may alias a selected parent on
// another filesystem even when the two complete filenames differ.
export function checkPatchPaths(paths,tracked) {
  const names=pathsOf(paths);
  const fold=part=>part.normalize('NFC').toLowerCase().replace(/[. ]+$/u,'');
  const root=new Map();
  for (const name of names) {
    let dir=root;
    const parts=name.split('/');
    for (const [i,part] of parts.entries()) {
      const key=fold(part),file=i===parts.length-1;
      if (!dir.has(key)) dir.set(key,{part,file,children:new Map()});
      const node=dir.get(key);
      check(node.part===part && node.file===file);
      dir=node.children;
    }
  }
  const missing=new Set(names);
  for (const name of tracked) {
    let dir=root;
    const parts=name.split('/');
    for (const [i,part] of parts.entries()) {
      const node=dir.get(fold(part));
      if (!node) break;
      check(node.part===part && node.file===(i===parts.length-1));
      if (node.file) check(missing.delete(name));
      dir=node.children;
    }
  }
  check(missing.size===0);
}
function digest(commit,files) {
  const bytes=JSON.stringify({commit,files});
  check(hex(commit) && Buffer.byteLength(bytes)<=limit);
  return 'sha256:'+createHash('sha256').update(bytes).digest('hex');
}
async function regularText(root,name,mode) {
  const file=path.join(root,name);
  const stat=await lstat(file,{bigint:true});
  check(stat.isFile() && stat.nlink===1n && stat.size<=BigInt(limit) && await realpath(file)===file);
  if (process.platform!=='win32') check(Boolean(stat.mode&0o100n)===(mode==='100755'));
  const fd=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try {
    const held=await fd.stat({bigint:true});
    check(held.ino!==0n && held.dev===stat.dev && held.ino===stat.ino && held.nlink===1n);
    const data=Buffer.alloc(limit+1);
    const {bytesRead}=await fd.read(data,0,data.length,0);
    check(BigInt(bytesRead)===stat.size && bytesRead<=limit);
    const same=info=>['dev','ino','nlink','mode','size','mtimeNs','ctimeNs'].every(k=>info[k]===stat[k]);
    check(same(held) && same(await fd.stat({bigint:true})) &&
      same(await lstat(file,{bigint:true})) && await realpath(file)===file);
    const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(data.subarray(0,bytesRead));
    check(!text.includes('\0'));
    return text;
  } finally { await fd.close(); }
}

// Require an exact selection. No implicit inclusion of an untracked file,
// index-only change, executable mode change, rename, conflict or deletion.
export async function capturePatch(directory,paths) {
  const names=pathsOf(paths);
  const root=await realpath(directory);
  check((await checkoutRoots(root)).checkout===root && await indexCoverage(root)==='complete');
  const head=async()=>(await git(root,['rev-parse','--verify','HEAD'])).trim();
  const commit=await head();
  const status=()=>git(root,['status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none']);
  const before=await status();
  checkPatchPaths(names,(await git(root,['ls-files','-z'])).split('\0').filter(Boolean));
  check(JSON.stringify(before.split('\0').filter(Boolean).sort())===JSON.stringify(names.map(n=>' M '+n)));
  check(await git(root,['diff','--no-ext-diff','--no-textconv','--summary','HEAD','--'])==='');
  const files=[];
  for (const name of names) {
    const entry=await git(root,['ls-files','--stage','-z','--',name]);
    const match=/^(100644|100755) ([a-f0-9]+) 0\t/.exec(entry);
    check(match && hex(match[2]) && entry===match[0]+name+'\0');
    files.push({name,mode:match[1],base:match[2],text:await regularText(root,name,match[1])});
  }
  check(await status()===before && await head()===commit && await indexCoverage(root)==='complete');
  return {commit,files,changes:digest(commit,files)};
}

function encode(scope,patch) {
  const {realmId,logicalProjectId,source,sourceCheckout,target,taskId,eventId,expires}=scope;
  check([realmId,logicalProjectId,source,sourceCheckout,target,taskId,eventId].every(uuid) &&
    source!==target && Number.isSafeInteger(expires) && expires>0);
  const {commit,files,changes}=patch;
  const names=pathsOf(files.map(f=>f.name));
  for (const [i,f] of files.entries()) check(names[i]===f.name && hex(f.base) &&
    ['100644','100755'].includes(f.mode) && typeof f.text==='string' && f.text.isWellFormed() &&
    !f.text.includes('\0') && JSON.stringify(f)===JSON.stringify({name:f.name,mode:f.mode,base:f.base,text:f.text}));
  check(changes===digest(commit,files));
  const bytes=JSON.stringify({kind:'organis-text-patch-v1',realmId,logicalProjectId,source,sourceCheckout,
    target,taskId,eventId,expires,commit,changes,files});
  check(Buffer.byteLength(bytes)<=limit);
  return bytes;
}
function consent(policy,bytes,expires) {
  check(policy.approved(bytes)===true && policy.permitted()===true);
  // Permission lookup may observe a concurrent withdrawal of this exact patch.
  check(policy.approved(bytes)===true);
  const now=(policy.now??Date.now)();
  check(Number.isSafeInteger(now) && now>=0 && now<expires && policy.channel.active()===true);
}
export async function reviewPatch(directory,paths,scope) {
  return encode(scope,await capturePatch(directory,paths));
}
export async function deliverPatch(directory,paths,scope,policy,signingKey,send) {
  const bytes=await reviewPatch(directory,paths,scope);
  consent(policy,bytes,JSON.parse(bytes).expires);
  const encrypted=await policy.channel.seal(bytes,signingKey);
  check(await reviewPatch(directory,paths,scope)===bytes);
  consent(policy,bytes,JSON.parse(bytes).expires);
  return send(encrypted);
}

// Always materialize in a newly allocated directory under a trusted local
// parent. Never run git apply or overwrite files in the registered checkout.
export async function restorePatch(base,parent,expected,policy,recipientKey,envelope) {
  const bytes=await policy.channel.open(envelope,recipientKey);
  check(typeof bytes==='string' && Buffer.byteLength(bytes)<=limit);
  const patch=JSON.parse(bytes);
  check(encode(expected,patch)===bytes && expected.changes===patch.changes && expected.commit===patch.commit);
  consent(policy,bytes,patch.expires);
  const root=await realpath(base),dest=await realpath(parent);
  const relative=path.relative(root,dest);
  check(path.isAbsolute(relative) || relative==='..' || relative.startsWith('..'+path.sep));
  const clean=async()=>{
    check((await checkoutRoots(root)).checkout===root && await indexCoverage(root)==='complete');
    check((await git(root,['rev-parse','--verify','HEAD'])).trim()===patch.commit);
    check(await git(root,['status','--porcelain=v1','-z','--untracked-files=all','--ignore-submodules=none'])==='');
  };
  await clean();
  const checkout=await mkdtemp(path.join(dest,'transfer-'));
  try {
    await git(dest,['clone','--no-local','--no-checkout','--no-tags','--depth=1','--',root,checkout]);
    check((await git(checkout,['rev-parse','--verify','HEAD'])).trim()===patch.commit);
    await git(checkout,['remote','remove','origin']);
    await git(checkout,['read-tree','HEAD']);
    check(await indexCoverage(checkout)==='complete');
    const entries=(await git(checkout,['ls-files','--stage','-z'])).split('\0').filter(Boolean);
    check(entries.every(line=>/^100(?:644|755) /.test(line)));
    checkPatchPaths(patch.files.map(f=>f.name),entries.map(line=>line.slice(line.indexOf('\t')+1)));
    for (const file of patch.files) {
      check(entries.includes(file.mode+' '+file.base+' 0\t'+file.name));
      const blob=(await git(checkout,['hash-object','-w','--stdin'],file.text)).trim();
      check(hex(blob) && blob!==file.base);
      await git(checkout,['update-index','--cacheinfo',file.mode,blob,file.name]);
    }
    consent(policy,bytes,patch.expires);
    await git(checkout,['checkout-index','--all']);
    await git(checkout,['read-tree','HEAD']);
    const paths=patch.files.map(f=>f.name);
    check(await reviewPatch(checkout,paths,expected)===bytes);
    await clean();
    consent(policy,bytes,patch.expires);
    return {checkout,paths,commit:patch.commit,changes:patch.changes,writeAllowed:false};
  } catch (error) {
    await rm(checkout,{recursive:true,force:true,maxRetries:5});
    throw error;
  }
}
