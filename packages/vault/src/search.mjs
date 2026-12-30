import {bindOperations} from './operations.mjs';
import {revision as visibility,watchVisibility,withdrawn} from './visibility.mjs';
import {collectionAccess} from './collection-policy.mjs';
import { createHash } from 'node:crypto';
import { decodeProtectedHeader } from 'jose';

const hidden = Object.freeze({locked:true, query:'', results:Object.freeze([]), preview:null});
const guard = ok => { if (!ok) throw new Error('Vault unavailable'); };

// Owned by the trusted main process. Never send credentials or allowlists to a renderer.
export function localSearch({db, projects, authenticate, acquire, render, operations, idleMs=60_000}) {
  guard(Number.isInteger(idleMs) && idleMs>0 && idleMs<=300_000);
  const allowed = new Map();
  for (const {space,realmId,logicalProjectId} of projects) {
    guard([space,realmId,logicalProjectId].every(x=>typeof x==='string' && x.trim()) && !allowed.has(space));
    allowed.set(space,Object.freeze({space,realmId,logicalProjectId}));
  }
  if (operations!==undefined) guard(allowed.size===1);
  const monitor=operations===undefined?undefined:bindOperations(operations,allowed.values().next().value);
  function show(state) {
    render(monitor ? {...state,operations:monitor.snapshot()} : state);
  }
  let active, timer, expires=0, revision=0, disposed=false;
  function lock() {
    revision++;
    clearTimeout(timer);
    active?.unsubscribe?.();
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
    // A policy may have been adopted by another SQLite connection after
    // an unscoped view was opened. Never leave its old results on screen.
    try {
      active.access.requireCurrent();
      guard(active.version===visibility(db,active.project.space));
    }
    catch (error) { lock(); throw error; }
  }
  async function unlock(space) {
    lock();
    const project = allowed.get(space);
    guard(project && !disposed);
    const ticket = revision;
    arm();
    let decision;
    try { decision=await authenticate('unlock',project); }
    finally { if (ticket===revision) monitor?.decision(decision); }
    guard(decision===true && ticket===revision);
    const {vault,privateKey,policy} = await acquire(project);
    guard(ticket === revision && Date.now()<expires && privateKey?.type === 'private' && vault.syncSpace===space &&
      vault.realmId===project.realmId && vault.logicalProjectId===project.logicalProjectId);
    const access = collectionAccess(db,vault,policy);
    access.requireRead();
    const version=visibility(db,space);
    const stopRotation=vault.onRotation?.(lock);
    const unsubscribe=access.subscribe?.(lock);
    const stop=watchVisibility(db,space,lock);
    active = {project,vault,privateKey,access,version,unsubscribe(){ stopRotation?.(); unsubscribe?.(); stop(); }};
    arm();
    show({...hidden,locked:false});
  }
  function* records(space) {
    const exists = name => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    const seen = new Set();
    // Avoid retaining a SQLite snapshot while a decryption is pending.
    function* rows(table,inbox) {
      if (!exists(table)) return;
      const key=inbox?'seq':'rowid';
      const high=db.prepare('SELECT max('+key+') AS last FROM '+table).get().last;
      const sql='SELECT '+key+' AS position,envelope FROM '+table+' WHERE '+key+
        '>? AND '+key+'<=? AND envelope IS NOT NULL '+(inbox?'AND space=? ':'')+'ORDER BY '+key+' LIMIT 1';
      const next=db.prepare(sql);
      let after=0;
      while (after<high) {
        const row=inbox?next.get(after,high,space):next.get(after,high);
        if (!row) break;
        after=row.position;
        yield {envelope:row.envelope,inbox};
      }
    }
    for (const source of [rows('vault_inbox',true),rows('vault_events',false)]) for (const {envelope,inbox} of source) {
      guard(typeof envelope === 'string' && envelope.length <= 24 * 1024 * 1024);
      const ref = decodeProtectedHeader(envelope);
      if (inbox) guard(ref.space === space);
      if (ref.space === undefined) throw new Error('Legacy record has no space; migrate separately before search or export');
      if (ref.space !== space) continue;
      const digest = createHash('sha256').update(envelope).digest('hex');
      if (ref.kind==='tombstone' || withdrawn(db,space,digest) || seen.has(digest)) continue;
      seen.add(digest);
      yield {envelope,ref};
    }
  }
  async function search(query) {
    guard(visible() && typeof query==='string' && query.length<=256);
    const ticket = ++revision;
    current(ticket);
    const {project,vault,privateKey,access} = active;
    arm();
    const results = [];
    const needle = query.trim().normalize('NFC').toLowerCase();
    show({...hidden,locked:false});
    if (!needle) return;
    const started=performance.now();
    for (const {envelope,ref} of records(project.space)) {
      current(ticket);
      if (ref.kind !== 'record') continue;
      access.require(ref.kind,'read');
      const bytes = await vault.readRecord(ref,envelope,privateKey,'search');
      try {
        current(ticket);
        access.require(ref.kind,'read');
        const {text,role} = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
        if (!['assistant','user'].includes(role) || typeof text!=='string') continue;
        const body = text.normalize('NFC');
        const i = body.toLowerCase().indexOf(needle);
        if (i>=0) results.push({role,title:body.slice(0,64),snippet:body.slice(Math.max(0,i-40),i+120)});
        if (results.length===50) break;
      } finally { bytes.fill(0); }
    }
    current(ticket);
    monitor?.searched(started);
    show({locked:false,query,results,preview:null});
  }
  async function exportAll() {
    guard(visible());
    const ticket = ++revision;
    current(ticket);
    const {project} = active;
    let decision;
    try { decision=await authenticate('export',project); }
    finally { if (ticket===revision) monitor?.decision(decision); }
    guard(decision===true && ticket===revision);
    current(ticket);
    // No plaintext or recipient keys are exported.
    const envelopes = [];
    const {vault,privateKey,access} = active;
    for (const {envelope,ref} of records(project.space)) {
      current(ticket);
      access.require(ref.kind,'read');
      access.require(ref.kind,'send');
      (await vault.readRecord(ref,envelope,privateKey,'export')).fill(0);
      current(ticket);
      access.require(ref.kind,'send');
      envelopes.push(envelope);
    }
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
    if (!systemPreferences.canPromptTouchID()) return undefined;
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
