// Main process only. The caller owns the scoped collector and its approval
// callback. No renderer path, policy, file handle or source content crosses IPC.
const {constants} = require('node:fs');
const {lstat,open,realpath} = require('node:fs/promises');
const path = require('node:path');

function requireSource(valid) {
  if (!valid) throw new Error('Choose a local JSONL file again.');
}

// A system picker may outlive its caller. Stop waiting immediately and
// consume any late completion without passing the result to the reader.
async function untilCancelled(signal,show) {
  signal.throwIfAborted();
  const {promise,reject}=Promise.withResolvers();
  const cancel=()=>reject(new Error('Collection cancelled'));
  signal.addEventListener('abort',cancel,{once:true});
  try {
    const result=await Promise.race([promise,Promise.resolve().then(()=>{
      signal.throwIfAborted();
      return show();
    })]);
    signal.throwIfAborted();
    return result;
  } finally {signal.removeEventListener('abort',cancel);}
}

function identity(stat) {
  requireSource(stat.isFile() && stat.nlink === 1n && stat.ino > 0n);
  return [stat.dev,stat.ino,stat.birthtimeNs].join('/');
}

async function inspect(target,check) {
  check();
  const entry = await lstat(target,{bigint:true});
  check();
  requireSource(await realpath(target) === target);
  check();
  return identity(entry);
}

async function* watchSelectedTranscript({reader,window,signal,intervalMs,dialog = require('electron').dialog}) {
  const stop = new AbortController();
  const active = signal ? AbortSignal.any([signal,stop.signal]) : stop.signal;
  const close = () => stop.abort();
  const check = () => {
    reader.requireFileAccess(active);
    requireSource(!window.isDestroyed());
  };
  window.once('closed',close);
  try {
    check();
    const result = await untilCancelled(active,()=>dialog.showOpenDialog(window,{
      title:'Select one append-only session transcript',
      properties:['openFile','dontAddToRecent','noResolveAliases'],
      filters:[{name:'JSON Lines',extensions:['jsonl']}]
    }));
    if (result.canceled || active.aborted) return;
    check();
    requireSource(result.filePaths.length === 1);
    const [target] = result.filePaths;
    requireSource(typeof target === 'string' && path.isAbsolute(target) && path.resolve(target) === target &&
      path.extname(target).toLowerCase() === '.jsonl' && !/[\x00-\x1f]/.test(target));
    if (process.platform === 'win32')
      requireSource(/^[A-Za-z]:\\/.test(target) && !target.slice(2).includes(':'));
    const selected = await inspect(target,check);
    async function reopen() {
      requireSource(await inspect(target,check) === selected);
      check();
      const file = await open(target,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        check();
        requireSource(identity(await file.stat({bigint:true})) === selected);
        requireSource(await inspect(target,check) === selected);
        return file;
      } catch (error) {
        await file.close();
        throw error;
      }
    }
    yield* reader.watchFile(reopen,{signal:active,intervalMs});
  } catch {
    if (!active.aborted) throw new Error('Session collection stopped. Check access and select the file again.');
  } finally {
    window.removeListener('closed',close);
    close();
  }
}

// Each invocation consumes its own trusted read policy. A lock invalidates the
// session even if the native dialog completes after the window is active again.
async function* watchApprovedTranscript({
  window,collector,options,signal,intervalMs,recheck,
  dialog = require('electron').dialog,powerMonitor = require('electron').powerMonitor
}) {
  const {policy} = options;
  const stop = new AbortController();
  const active = signal ? AbortSignal.any([signal,stop.signal]) : stop.signal;
  const cancel = () => stop.abort();
  const events = ['lock-screen','suspend','user-did-resign-active','shutdown'];
  const revoke = () => policy.revoke();
  let reader,unsubscribe;
  async function approve(request) {
    reader.requireFileAccess(active);
    requireSource(!window.isDestroyed() && request.kind === 'record');
    const {realmId,logicalProjectId,deviceId,syncSpace,provider,stream,epoch,seq,sha256} = request;
    const labels = [realmId,logicalProjectId,deviceId,syncSpace ?? '(local)'];
    requireSource(labels.every(value=>typeof value==='string' &&
      !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)));
    const result = await untilCancelled(active,()=>dialog.showMessageBox(window,{
      type:'question',title:'Organis',message:'Encrypt and queue this message?',
      detail:[
        'The full message will be encrypted for the vault recipients.',
        'Sending requires separate permission. Skip permanently excludes this line.',
        'Realm: '+realmId,'Project: '+logicalProjectId,'Device: '+deviceId,
        'Space: '+labels[3],'Provider: '+provider,'Stream: '+stream,
        'Key epoch: '+epoch,'Line: '+seq,'SHA-256: '+sha256
      ].join('\n'),
      buttons:['Stop','Skip this line','Encrypt this line'],defaultId:0,cancelId:0,
      noLink:true,signal:active
    }));
    reader.requireFileAccess(active);
    requireSource(!window.isDestroyed());
    if (result.response === 2) {
      if (recheck) await untilCancelled(active,recheck);
      reader.requireFileAccess(active);
      requireSource(!window.isDestroyed());
      return true;
    }
    if (result.response === 1) return false;
    cancel();
    active.throwIfAborted();
  }
  requireSource(policy?.allows('record','read') &&
    ['record','attachment','tombstone'].every(kind=>
      ['read','send','execute'].every(action=>(kind==='record' && action==='read') || !policy.allows(kind,action))));
  try {
    reader = collector({...options,approve});
    unsubscribe = reader.onFileAccessRevoked(cancel);
    active.addEventListener('abort',revoke,{once:true});
    window.once('closed',cancel);
    for (const event of events) powerMonitor.on(event,cancel);
    if (!active.aborted) yield* watchSelectedTranscript({reader,window,signal:active,intervalMs,dialog});
  } finally {
    active.removeEventListener('abort',revoke);
    window.removeListener('closed',cancel);
    for (const event of events) powerMonitor.removeListener(event,cancel);
    unsubscribe?.();
    cancel();
    policy?.revoke();
  }
}
module.exports = {untilCancelled,watchSelectedTranscript,watchApprovedTranscript};

// The packaged app must resolve its own bundle, never the developer checkout.
module.exports.loadLocalCollection = async function loadLocalCollection() {
  const {app}=require('electron');
  const {pathToFileURL}=require('node:url');
  const location=app.isPackaged ? path.join(process.resourcesPath,'vault','collection.mjs')
    : path.join(__dirname,'../../packages/vault/src/desktop-collection.mjs');
  return (await import(pathToFileURL(location).href)).localCollection;
};
