import { decodeProtectedHeader } from 'jose';

const hidden = Object.freeze({locked:true, query:'', results:Object.freeze([]), preview:null});
const guard = ok => { if (!ok) throw new Error('Vault unavailable'); };

// Owned by the trusted main process. Never send credentials or allowlists to a renderer.
export function localSearch({db, projects, authenticate, acquire, render, idleMs=60_000}) {
  guard(Number.isInteger(idleMs) && idleMs>0 && idleMs<=300_000);
  const allowed = new Map();
  for (const {space,realmId,logicalProjectId} of projects) {
    guard([space,realmId,logicalProjectId].every(x=>typeof x==='string' && x.trim()) && !allowed.has(space));
    allowed.set(space,Object.freeze({space,realmId,logicalProjectId}));
  }
  let active, timer, expires=0, revision=0, disposed=false;
  function lock() {
    revision++;
    clearTimeout(timer);
    active = undefined;
    expires = 0;
    render(hidden);
  }
  lock();
  function visible() {
    if (active && Date.now() >= expires) lock();
    return Boolean(active) && !disposed;
  }
  function arm() {
    clearTimeout(timer);
    expires = Date.now()+idleMs;
    timer = setTimeout(lock,idleMs);
    timer.unref?.();
  }
  function current(ticket) {
    guard(visible() && ticket === revision);
  }
  async function unlock(space) {
    lock();
    const project = allowed.get(space);
    guard(project && !disposed);
    const ticket = revision;
    arm();
    guard(await authenticate('unlock',project) === true && ticket === revision);
    const {vault,privateKey} = await acquire(project);
    guard(ticket === revision && Date.now()<expires && privateKey?.type === 'private' && vault.syncSpace===space &&
      vault.realmId===project.realmId && vault.logicalProjectId===project.logicalProjectId);
    active = {project,vault,privateKey};
    arm();
    render({...hidden,locked:false});
  }
  function records(space) {
    return db.prepare('SELECT envelope FROM vault_inbox WHERE space=? ORDER BY seq').iterate(space);
  }
  async function search(query) {
    guard(visible() && typeof query==='string' && query.length<=256);
    const ticket = ++revision;
    const {project,vault,privateKey} = active;
    arm();
    const results = [];
    const needle = query.trim().normalize('NFC').toLowerCase();
    render({...hidden,locked:false});
    if (!needle) return;
    for (const {envelope} of records(project.space)) {
      current(ticket);
      const ref = decodeProtectedHeader(envelope);
      const bytes = await vault.open(ref,envelope,privateKey);
      try {
        current(ticket);
        if (ref.kind !== 'record') continue;
        const {text,role} = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
        if (!['assistant','user'].includes(role) || typeof text!=='string') continue;
        const body = text.normalize('NFC');
        const i = body.toLowerCase().indexOf(needle);
        if (i>=0) results.push({role,title:body.slice(0,64),snippet:body.slice(Math.max(0,i-40),i+120)});
        if (results.length===50) break;
      } finally { bytes.fill(0); }
    }
    current(ticket);
    render({locked:false,query,results,preview:null});
  }
  async function exportAll() {
    guard(visible());
    const ticket = ++revision;
    const {project} = active;
    guard(await authenticate('export',project) === true);
    current(ticket);
    // No plaintext or recipient keys are exported.
    const envelopes = Array.from(records(project.space), row=>row.envelope);
    current(ticket);
    return Object.freeze(envelopes);
  }
  return Object.freeze({unlock,search,exportAll,lock,
    revoke(space) { allowed.delete(space); lock(); },
    dispose() { disposed=true; lock(); },
  });
}

// Inject Electron's trusted main-process APIs. Never substitute renderer claims.
export function attachMacSearch({powerMonitor,systemPreferences,window, ...settings}) {
  const controller = localSearch({...settings,async authenticate(action) {
    if (!systemPreferences.canPromptTouchID()) return false;
    await systemPreferences.promptTouchID(action==='export'
      ? 'export this project’s encrypted records' : 'unlock local project search');
    return true;
  }});
  const events = ['lock-screen','suspend','user-did-resign-active'];
  for (const event of events) powerMonitor.on(event,controller.lock);
  const close = () => {
    for (const event of events) powerMonitor.off(event,controller.lock);
    window.off('closed',close);
    controller.dispose();
  };
  window.on('closed',close);
  return controller;
}
