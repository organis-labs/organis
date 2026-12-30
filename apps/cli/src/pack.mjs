import {createHash, createPublicKey, randomUUID} from 'node:crypto';
import {closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, renameSync, writeFileSync} from 'node:fs';
import {isAbsolute, join} from 'node:path';
import {createInterface} from 'node:readline/promises';
import {DatabaseSync} from 'node:sqlite';
import {RuntimeError} from '../../../packages/runtime/src/contracts.mjs';
import {skillPackStore} from '../../../packages/runtime/src/skill-pack.mjs';

function requireValid(ok, message='Check arguments with organis pack --help.') {
  if (!ok) throw new RuntimeError('INVALID_ARGUMENT',message);
}
function signer(encoded) {
  requireValid(encoded.length===60);
  const key=Buffer.from(encoded,'base64');
  const publicKey=createPublicKey({key,format:'der',type:'spki'});
  requireValid(publicKey.asymmetricKeyType==='ed25519' &&
    publicKey.export({format:'der',type:'spki'}).toString('base64')===encoded);
  return {publicKey,fingerprint:createHash('sha256').update(key).digest('hex')};
}
function regular(file) {
  const stat=lstatSync(file,{bigint:true});
  requireValid(stat.isFile() && stat.nlink===1n && stat.ino>0n,'Select a regular, unlinked file.');
  return stat;
}
function source(file, expected) {
  const stat=regular(file);
  const matches=row=>['dev','ino','size','mtimeNs','ctimeNs','nlink'].every(k=>row[k]===stat[k]);
  requireValid(!expected || matches(expected),'Source changed. Review again.');
  requireValid(stat.size>0n && stat.size<=65536n,'Select a pack up to 64 KiB.');
  const fd=openSync(file,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const valid=()=>matches(fstatSync(fd,{bigint:true})) && matches(regular(file));
    requireValid(valid());
    const bytes=Buffer.alloc(Number(stat.size));
    let offset=0;
    while (offset<bytes.length) {
      const count=readSync(fd,bytes,offset,bytes.length-offset,null);
      requireValid(count>0);
      offset+=count;
    }
    requireValid(valid());
    return {stat,bytes};
  } finally { closeSync(fd); }
}

// The signed catalog constrains both the name and the exact one-line text.
// Do not generalize this renderer to untrusted YAML or arbitrary filenames.
function render({id,content}) {
  return Buffer.from(['---','name: '+id,'description: '+JSON.stringify(content),
    '---','',content,''].join('\n'));
}
function inspectFiles(root,items) {
  const stat=lstatSync(root,{throwIfNoEntry:false});
  requireValid(!stat || stat.isDirectory(),'Invalid export directory.');
  const names=new Set(stat ? readdirSync(root) : []);
  const applied=[],missing=[],changed=[];
  let unexpectedCount=0;
  for (const item of items) {
    if (!names.delete(item.id)) { missing.push(item.id); continue; }
    const dir=join(root,item.id);
    if (!lstatSync(dir).isDirectory()) { changed.push(item.id); continue; }
    const files=new Set(readdirSync(dir));
    const present=files.delete('SKILL.md');
    unexpectedCount+=files.size;
    if (!present) { missing.push(item.id); continue; }
    try {
      const {bytes}=source(join(dir,'SKILL.md'));
      (bytes.equals(render(item)) ? applied : changed).push(item.id);
    } catch { changed.push(item.id); }
  }
  unexpectedCount+=names.size;
  return {applied,missing,changed,unexpectedCount,valid:!missing.length && !changed.length && !unexpectedCount};
}
function snapshot(profile,store,action) {
  const {manifest,digest}=store.selected();
  const directory=manifest.tool+'-'+digest;
  const target=join(profile,directory);
  if (action==='export' && !lstatSync(target,{throwIfNoEntry:false})) {
    // Stage beside the destination. A failed write leaves only an unpublished
    // private staging directory; a retry never edits an older snapshot.
    const stage=mkdtempSync(join(profile,'.staging-'));
    for (const item of manifest.items) {
      const dir=join(stage,item.id);
      mkdirSync(dir,{mode:0o700});
      writeFileSync(join(dir,'SKILL.md'),render(item),{flag:'wx',mode:0o600});
    }
    requireValid(inspectFiles(stage,manifest.items).valid && store.selected().digest===digest,
      'Export changed. Review again.');
    requireValid(!lstatSync(target,{throwIfNoEntry:false}),'Export already exists.');
    renameSync(stage,target);
  }
  const result=inspectFiles(target,manifest.items);
  requireValid(store.selected().digest===digest,'Selection changed. Review again.');
  return {directory,tool:manifest.tool,version:manifest.version,digest,...result};
}

// Use the single authenticated review snapshot. Never echo its private target,
// local rows, or package text. Matching templates alone do not prove parity.
function compareSelection({manifest,digest,previous,current}) {
  const {installedVersion,compatible,applied,changed,missing,unexpectedCount}=current;
  const requested=manifest.items.map(item=>item.id);
  const exact=previous===digest;
  const valid=exact && compatible===true && !changed.length && !missing.length && !unexpectedCount;
  const status=valid ? 'matched' : exact ? 'damaged' : installedVersion===null ? 'empty'
    : installedVersion<manifest.version ? 'update' : installedVersion>manifest.version ? 'newer-installed'
    : 'version-conflict';
  return {id:manifest.id,tool:manifest.tool,version:manifest.version,digest,installedVersion,compatible,status,valid,
    matching:requested.filter(id=>applied.includes(id)),
    missing:requested.filter(id=>!applied.includes(id) && !changed.includes(id)),
    changed:requested.filter(id=>changed.includes(id)),
    excluded:[...applied,...missing,...changed].filter(id=>!requested.includes(id)).sort(),unexpectedCount};
}

async function confirm(review) {
  requireValid(process.stdin.isTTY && process.stderr.isTTY,'Approval needs an interactive terminal.');
  const terminal=createInterface({input:process.stdin,output:process.stderr});
  try {
    const phrase='APPLY '+review.digest.slice(0,12);
    process.stderr.write(JSON.stringify(review,null,2)+'\n');
    return (await terminal.question('Local test profile only. Type '+phrase+' to apply: '))===phrase;
  } finally { terminal.close(); }
}

async function run(args,approve) {
  const [action,root,tool,level,file]=args;
  requireValid(isAbsolute(root ?? '') && !args.some(arg=>arg.startsWith('-')));
  if (action==='init') {
    requireValid(args.length===3);
    const {publicKey,fingerprint}=signer(tool);
    mkdirSync(root,{mode:0o700});
    const path=join(root,'packs.sqlite');
    closeSync(openSync(path,'wx',0o600));
    const db=new DatabaseSync(path);
    try {
      const deviceId=randomUUID();
      db.exec('CREATE TABLE pack_profile (id INTEGER PRIMARY KEY CHECK(id=1),device TEXT NOT NULL,signer TEXT NOT NULL) STRICT');
      db.prepare('INSERT INTO pack_profile VALUES(1,?,?)').run(deviceId,tool);
      skillPackStore(db,{deviceId,os:process.platform,tool:'codex',toolApi:1,publicKey});
      return {deviceId,fingerprint};
    } finally { db.close(); }
  }
  requireValid(['inventory','review','compare','apply','export','verify','recover'].includes(action) &&
    args.length===(['review','compare','apply'].includes(action)?5:4) && /^[1-9][0-9]*$/.test(level) &&
    (!file || isAbsolute(file)));
  requireValid(['codex','claude'].includes(tool) && Number.isSafeInteger(Number(level)));
  const dir=lstatSync(root);
  requireValid(dir.isDirectory() && (process.platform==='win32' ||
    (dir.uid===process.getuid() && (dir.mode & 0o077)===0)),'Use a private profile directory.');
  const base=realpathSync(root);
  const path=join(base,'packs.sqlite');
  const identity=regular(path);
  // Opening read-write lets SQLite recover its own interrupted transaction.
  // Never remove journal files or reapply a pending package.
  const db=new DatabaseSync(path,{readOnly:action!=='apply' && action!=='recover'});
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    const profile=()=>db.prepare('SELECT device,signer FROM pack_profile WHERE id=1').get();
    const initial=profile();
    const {publicKey,fingerprint}=signer(initial.signer);
    const store=skillPackStore(db,{deviceId:initial.device,os:process.platform,tool,toolApi:Number(level),publicKey},{initialize:false});
    if (action==='recover') {
      requireValid(db.prepare('PRAGMA quick_check(1)').get()?.quick_check==='ok' &&
        !db.prepare('PRAGMA foreign_key_check').get(),'Inconsistent skill pack profile.');
      const report=store.inventory();
      return {...report,valid:report.compatible!==false && !report.missing.length &&
        !report.changed.length && !report.unexpectedCount};
    }
    if (action==='export' || action==='verify') return snapshot(base,store,action);
    if (action==='inventory') return {deviceId:initial.device,fingerprint,...store.inventory()};
    const {stat,bytes}=source(file);
    const ticket=store.review(bytes);
    if (action==='compare') return compareSelection(ticket);
    const review={fingerprint,...ticket};
    if (action==='review') return review;
    requireValid(!review.current.installedVersion || ticket.manifest.version>review.current.installedVersion,
      'Stale skill pack version.');
    const accepted=await approve(review);
    return store.install(ticket,{approve:()=>accepted===true,reread:()=>{
      const latest=regular(path);
      const current=profile();
      requireValid(identity.ino===latest.ino && identity.dev===latest.dev &&
        initial.signer===current.signer && initial.device===current.device,'Profile changed. Review again.');
      return source(file,stat).bytes;
    }});
  } finally { db.close(); }
}

export async function packCommand(args,approve=confirm) {
  try { return await run(args,approve); }
  catch (error) {
    if (error instanceof RuntimeError) throw error;
    // SQLITE_READONLY_ROLLBACK on a read-only open of an interrupted profile.
    if (error?.code==='ERR_SQLITE_ERROR' && error.errcode===776 && args[0]!=='recover') {
      throw new RuntimeError('INVALID_ARGUMENT','Keep the journal intact. Stop writers and run organis pack recover on the private profile.');
    }
    throw new RuntimeError('INVALID_ARGUMENT','Check the private test profile, public key and package.');
  }
}
