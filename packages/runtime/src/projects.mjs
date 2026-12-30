import {savedRunLookup,localSessions,withdrawalFilter,recordWithdrawals} from './session-directory.mjs';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { RuntimeError } from './contracts.mjs';
import { defaultStateDir } from './execution.mjs';
import { Store } from './store.mjs';

import { taskMemory, compareMemory } from './task-memory.mjs';
import { runMemory } from './run-memory.mjs';
import { alertOutbox } from './alerts.mjs';
import { pinRecipients, recipientGuard, collectionGrant, verifyCollectionConsent, approverFingerprint } from './collection-grant.mjs';
import { pinRevoker, exportLoss, importLoss, answerStatus, refreshStatus } from './collection-revocation.mjs';
import { fleet } from './fleet.mjs';
import { checkedTransferLink, checkedTransferExit } from './resume-transfer.mjs';
import { taskGraph } from './task-graph.mjs';

const boundRuns=`FROM runs r JOIN events e ON e.run_id=r.id AND e.type='run_created'
WHERE json_extract(e.data,'$.binding.hostId')=?
  AND json_extract(e.data,'$.binding.realmId')=?
  AND json_extract(e.data,'$.binding.logicalProjectId')=?
  AND json_extract(e.data,'$.binding.taskId')=r.task_id`;
function unresolvedRuns(runtime,{checkoutId,hostId,realmId,logicalProjectId}) {
  return runtime.prepare(`SELECT DISTINCT r.task_id AS taskId,
    json_extract(e.data,'$.binding.checkoutId')=? AS here
    ${boundRuns} AND (r.ownership_retained IS NOT 0 OR r.state IS NULL OR
      r.state NOT IN ('completed','failed','cancelled','interrupted'))`)
    .all(checkoutId,hostId,realmId,logicalProjectId);
}

const schemaVersion = 1;
const accesses = ['read', 'write', 'deny'];
const matchesSnapshot=(note,checkout)=>['same-commit','same-changes'].includes(compareMemory(note,checkout));
const invalid = message => new RuntimeError('INVALID_ARGUMENT', message);
const realpath = promisify(fs.realpath.native);
const resolveTarget = async input => {
  if (typeof input !== 'string' || !path.isAbsolute(input) || input.includes('\0')
      || (process.platform === 'win32' && !/^(?:[a-z]:|\\\\|\/\/)/i.test(input))) {
    throw invalid('Use an absolute path on this host.');
  }
  try {
    const canonical = await realpath(input);
    const stat = await fs.promises.stat(canonical, { bigint: true });
    if (stat.ino === 0n || !(stat.isFile() || stat.isDirectory())) throw new Error();
    return { path: canonical, kind: stat.isDirectory() ? 'directory' : 'file', identity: `${stat.dev}:${stat.ino}` };
  } catch {
    throw invalid('The path must identify an accessible regular file or directory on this host.');
  }
};

async function samePath(first, second) {
  if (first === second) return true;
  if (first.toLowerCase() !== second.toLowerCase()) return false;
  const firstRoot = path.parse(first).root;
  const secondRoot = path.parse(second).root;
  const parts = first.slice(firstRoot.length).split(path.sep);
  const otherParts = second.slice(secondRoot.length).split(path.sep);
  let parent = firstRoot;
  for (const [index, part] of parts.entries()) {
    if (part !== otherParts[index]) {
      // Distinguish a case alias from two directory entries (including hard links).
      const names = await fs.promises.readdir(parent);
      if (names.includes(part) && names.includes(otherParts[index])) return false;
    }
    parent = path.join(parent, part);
  }
  return true;
}

async function registeredTarget(rows, target) {
  const exact = rows.find(row => row.path === target.path);
  if (exact) return exact;
  for (const row of rows) {
    if (row.path.toLowerCase() !== target.path.toLowerCase()) continue;
    try {
      const current = await resolveTarget(row.path);
      if (current.identity === target.identity && await samePath(row.path, target.path)) return row;
    } catch {
      // An unverified alias must not select an existing registration.
    }
  }
  return undefined;
}

async function availability(record) {
  try {
    const current = await resolveTarget(record.path);
    return current.kind === record.kind && current.identity === record.identity && await samePath(record.path, current.path)
      ? 'available' : 'changed';
  } catch {
    return 'unavailable';
  }
}

async function snapshot({ identity, ...record }) {
  return { ...record, status: await availability({ ...record, identity }) };
}

// Only inspect directory entries. In particular, never resolve a .git file's
// target: linked checkouts can refer to metadata outside the selected root.
export async function discoverProjects(input) {
  const root = await resolveTarget(input);
  if (root.kind !== 'directory') throw invalid('Choose a directory to scan.');
  const excluded = new Set(['node_modules', '.venv', '.hg', '.svn']);
  const candidates = [];
  const skipped = [];
  let remaining = 50000;

  async function visit(directory, depth) {
    const skip = (target, reason) => skipped.push({ path: target, reason });
    try {
      if (await realpath(directory) !== directory) {
        skip(directory, 'changed');
        return;
      }
      for await (const entry of await fs.promises.opendir(directory)) {
        if (--remaining < 0) return;
        const child = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) skip(child, 'symbolic-link');
        else if (entry.name === '.git') {
          if (entry.isFile() || entry.isDirectory()) {
            candidates.push({ path: directory, marker: entry.isFile() ? 'file' : 'directory' });
          } else skip(child, 'unsupported-marker');
        } else if (entry.isDirectory()) {
          if (excluded.has(entry.name)) skip(child, 'excluded');
          else if (depth === 8) skip(child, 'depth-limit');
          else await visit(child, depth + 1);
          if (remaining < 0) return;
        }
      }
    } catch (error) {
      if (!error.code) throw error;
      skip(directory, error.code);
    }
  }
  await visit(root.path, 0);
  const byPath = (a, b) => a.path.localeCompare(b.path);
  return { root: root.path, candidates: candidates.sort(byPath), skipped: skipped.sort(byPath),
    truncated: remaining < 0 };
}

export class ProjectRegistry {
  #shutdown=new AbortController();
  #withdrawals=new Map();
  #db;
  #runtimeFile;
  #reporters=new Map();

  constructor(stateDir = defaultStateDir(), { busyTimeoutMs = 5000 } = {}) {
    this.#runtimeFile = path.resolve(stateDir, "runtime.sqlite");
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    // A separate database lets independently updated clients keep using the M1 run store.
    this.#db = new DatabaseSync(path.join(stateDir, 'projects.sqlite'), { enableForeignKeyConstraints: true });
    try {
      this.#db.exec('PRAGMA busy_timeout=' + busyTimeoutMs);
      const version = this.#db.prepare('PRAGMA user_version').get().user_version;
      if (version > schemaVersion) throw new RuntimeError('SCHEMA_TOO_NEW', 'Project registry requires a newer Organis version.');
      if (version === 0) {
        this.#db.exec('BEGIN IMMEDIATE');
        const lockedVersion = this.#db.prepare('PRAGMA user_version').get().user_version;
        if (lockedVersion > schemaVersion) throw new RuntimeError('SCHEMA_TOO_NEW', 'Project registry requires a newer Organis version.');
        if (lockedVersion === 0) {
          this.#db.exec(`
            CREATE TABLE projects(id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, identity TEXT NOT NULL UNIQUE);
            CREATE TABLE project_paths(
              id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
              path TEXT NOT NULL, identity TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('file','directory')),
              access TEXT NOT NULL CHECK(access IN ('read','write','deny')),
              UNIQUE(project_id, path), UNIQUE(project_id, identity)
            );
            PRAGMA user_version=${schemaVersion};
          `);
        }
        this.#db.exec('COMMIT');
      }
      this.#db.exec(`
        CREATE TABLE IF NOT EXISTS local_registry(
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), host_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS checkout_links(
          registration TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
          identity TEXT NOT NULL, realm TEXT NOT NULL, logical TEXT NOT NULL, checkout TEXT UNIQUE NOT NULL);
        CREATE TABLE IF NOT EXISTS directory_versions(
          realm TEXT NOT NULL, project TEXT NOT NULL, version TEXT NOT NULL,
          PRIMARY KEY(realm,project)) STRICT;
        CREATE TABLE IF NOT EXISTS session_withdrawals(
          digest TEXT PRIMARY KEY CHECK(length(digest)=64)) STRICT;
        CREATE TABLE IF NOT EXISTS collection_recipients(
          realm TEXT NOT NULL, host TEXT NOT NULL, project TEXT NOT NULL, checkout TEXT NOT NULL,
          space TEXT NOT NULL, epoch INTEGER NOT NULL, recovery TEXT NOT NULL, members TEXT NOT NULL,
          PRIMARY KEY(realm,host,project,checkout,space)) STRICT;
        CREATE INDEX IF NOT EXISTS collection_space_epochs
          ON collection_recipients(realm,host,project,space,epoch);
        CREATE TABLE IF NOT EXISTS collection_approvers(
          realm TEXT NOT NULL, host TEXT NOT NULL, checkout TEXT NOT NULL, device TEXT NOT NULL,
          generation INTEGER NOT NULL, fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64),
          PRIMARY KEY(realm,host,checkout,device,generation)) STRICT;
        CREATE TABLE IF NOT EXISTS collection_revokers(
          realm TEXT PRIMARY KEY, spki BLOB NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS collection_revocations(
          realm TEXT NOT NULL, fingerprint TEXT NOT NULL CHECK(length(fingerprint)=64),
          PRIMARY KEY(realm,fingerprint)) STRICT;
        CREATE TABLE IF NOT EXISTS handoff_locations(
          realm TEXT NOT NULL, project TEXT NOT NULL, event TEXT NOT NULL,
          host TEXT NOT NULL, checkout TEXT NOT NULL, PRIMARY KEY(realm,project,event)) STRICT;
        CREATE TABLE IF NOT EXISTS return_events(
          verification TEXT PRIMARY KEY, previous TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS verification_renewals(
          verification TEXT PRIMARY KEY, previous TEXT UNIQUE NOT NULL) STRICT;
        CREATE TRIGGER IF NOT EXISTS detach_replaced AFTER UPDATE OF identity ON projects
          WHEN NEW.identity <> OLD.identity BEGIN
            DELETE FROM checkout_links WHERE registration=OLD.id;
          END;
      `);
      this.#db.prepare('INSERT OR IGNORE INTO local_registry VALUES (1,?)').run(randomUUID());
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close() {
    this.#shutdown.abort();
    this.#withdrawals.clear();
    for (const session of this.#reporters.values()) {
      session.detach();
      session.flush();
    }
    this.#reporters.clear();
    this.#db.close();
  }

  list() {
    return Promise.all(this.#db.prepare('SELECT * FROM projects ORDER BY path').all()
      .map(project => snapshot({ ...project, kind: 'directory' })));
  }

  async preview(id) {
    const project = this.#project(id);
    const paths = this.#db.prepare('SELECT id, path, identity, kind, access FROM project_paths WHERE project_id=? ORDER BY path').all(id);
    const [projectPreview, pathPreviews] = await Promise.all([snapshot(project), Promise.all(paths.map(snapshot))]);
    return {
      project: projectPreview,
      paths: pathPreviews,
      requested: { sandbox: 'workspace-write', commandNetwork: false, approvalMode: 'manual', pathLifetime: 'until-removed' },
      effective: null,
      executionAvailable: false,
      reason: 'Saved settings only. The CLI read-only preview cannot apply these workspace-write settings.'
    };
  }

  async codexTarget(id) {
    const project = this.#project(id);
    if (await availability(project) !== 'available' || this.#project(id).identity !== project.identity) {
      throw invalid('The project directory is unavailable or has changed.');
    }
    if (this.#db.prepare('SELECT 1 FROM project_paths WHERE project_id=? LIMIT 1').get(id)) {
      throw new RuntimeError('SCOPE_DENIED', 'The Codex read-only preview cannot apply additional registered path rules.');
    }
    return { workspace: project.path, fileId: project.identity };
  }

  inspectPath(input) {
    return resolveTarget(input);
  }

  async addProject(input, expectedTarget) {
    const target = await resolveTarget(input);
    this.#checkTarget(target, expectedTarget);
    if (target.kind !== 'directory') throw invalid('A project must be a directory.');
    const rows = this.#db.prepare('SELECT * FROM projects').all();
    const existing = await registeredTarget(rows, target);
    if (rows.some(row => row.identity === target.identity && row.id !== existing?.id)) {
      throw invalid('This directory is already registered under another path.');
    }
    const project = existing
      ? this.#db.prepare('UPDATE OR IGNORE projects SET identity=? WHERE id=? AND identity=? RETURNING *')
        .get(target.identity, existing.id, existing.identity)
      : this.#db.prepare('INSERT OR IGNORE INTO projects VALUES(?,?,?) RETURNING *')
        .get(randomUUID(), target.path, target.identity);
    if (!project) throw invalid('Project registration changed. Refresh and try again.');
    return snapshot({ ...project, kind: target.kind });
  }

  // Metadata only. A linked checkout never inherits context paths or execution rights.
  async bindCheckout(id, realmId, logicalProjectId = randomUUID()) {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    if (![realmId, logicalProjectId].every(x => typeof x === 'string' && uuid.test(x))) {
      throw invalid('Use explicit realm and project UUIDs.');
    }
    const project = this.#project(id);
    if (await availability(project) !== 'available') throw invalid('Checkout changed.');
    this.#db.prepare(`INSERT OR IGNORE INTO checkout_links
      SELECT id,identity,?,?,? FROM projects WHERE id=? AND identity=?`)
      .run(realmId,logicalProjectId,randomUUID(),id,project.identity);
    const link = this.#link(id);
    if (!link || link.realmId !== realmId || link.logicalProjectId !== logicalProjectId) {
      throw invalid('Registration changed or already linked. Check the current link before unlinking.');
    }
    return link;
  }

  #link(id) {
    return this.#db.prepare(`SELECT host_id AS hostId, registration AS registrationId,
      realm AS realmId, logical AS logicalProjectId, checkout AS checkoutId
      FROM checkout_links JOIN projects ON registration=id AND checkout_links.identity=projects.identity
      CROSS JOIN local_registry WHERE registration=?`).get(id);
  }

  unlinkCheckout(id, checkoutId) {
    if (!this.#db.prepare('DELETE FROM checkout_links WHERE registration=? AND checkout=?').run(id,checkoutId).changes) {
      throw invalid('Checkout link changed.');
    }
    return {unlinked:checkoutId};
  }

  async #withFleet(id,binding,operation) {
    if (!binding) throw invalid('Link this registration to a project first.');
    await this.codexTarget(id);
    for (const session of this.#reporters.values()) {
      if (!session.expired) {
        try { session.check(); } catch { session.expired=true; }
      }
      if (session.expired) session.flush();
    }
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      if (this.#link(id)?.checkoutId !== binding.checkoutId) throw invalid('Checkout link changed.');
      const control = fleet(this.#db,{realmId:binding.realmId,controllerId:binding.hostId});
      const result = operation(control);
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  // Trusted pairing only. The expected digest must come from a separate
  // authenticated channel. Never expose pairing or revocation over IPC.
  async pinCollectionRecipients(id,selection) {
    const binding=this.#link(id);
    const reviewed=structuredClone(selection);
    if (!binding || reviewed.checkoutId!==binding.checkoutId) throw invalid('Check the recipient pairing.');
    await this.#withFleet(id,binding,()=>{
      this.checkLocalSession(id,binding);
      pinRecipients(this.#db,binding,reviewed);
    });
  }

  async pairCollectionApprover(id,{checkoutId,deviceId,generation,approverKey,expectedFingerprint}) {
    const binding=this.#link(id);
    const digest=await approverFingerprint(approverKey);
    if (!binding || binding.checkoutId!==checkoutId || digest!==expectedFingerprint ||
        !Number.isSafeInteger(generation) || generation<1 || typeof deviceId!=='string') {
      throw invalid('Check the collection pairing.');
    }
    await this.#withFleet(id,binding,()=>{
      this.checkLocalSession(id,binding);
      const {realmId,hostId}=binding;
      const saved=this.#db.prepare(`INSERT INTO collection_approvers
        SELECT realm,controller,?,deviceId,generation,? FROM fleet_devices
        WHERE realm=? AND controller=? AND deviceId=? AND generation=? AND role='agent'
          AND state='paired' AND NOT EXISTS (SELECT 1 FROM collection_revocations
            WHERE realm=? AND fingerprint=?)
        ON CONFLICT DO NOTHING`).run(checkoutId,digest,realmId,hostId,deviceId,generation,realmId,digest);
      if (saved.changes!==1) throw invalid('Check the collection pairing.');
    });
  }

  pinCollectionRevoker(realmId,publicKey,expectedFingerprint) {
    return pinRevoker(this.#db,realmId,publicKey,expectedFingerprint);
  }

  answerCollectionStatus(realmId,query,signingKey) {
    return answerStatus(this.#db,realmId,query,signingKey);
  }

  exportCollectionLoss(realmId,fingerprint,signingKey) {
    return exportLoss(this.#db,realmId,fingerprint,signingKey);
  }

  async importCollectionLoss(realmId,notice) {
    const {fingerprint,changed}=await importLoss(this.#db,realmId,notice);
    this.#withdraw(realmId,fingerprint);
    return changed;
  }

  #withdraw(realmId,fingerprint) {
    const key=JSON.stringify([realmId,fingerprint]);
    const pending=this.#withdrawals.get(key);
    this.#withdrawals.delete(key);
    pending?.abort();
  }

  revokeCollectionApprover(realmId,fingerprint) {
    if (typeof realmId!=='string' || typeof fingerprint!=='string' || !/^[0-9a-f]{64}$/.test(fingerprint) ||
        this.#db.isTransaction) throw invalid('Check the collection pairing.');
    // Remains available even after loss of the phone or deletion of the checkout.
    const result=this.#db.prepare(`INSERT INTO collection_revocations
      SELECT DISTINCT realm,fingerprint FROM collection_approvers WHERE realm=? AND fingerprint=?
      ON CONFLICT DO NOTHING`).run(realmId,fingerprint);
    if (result.changes===1) this.#withdraw(realmId,fingerprint);
    return result.changes===1;
  }

  // The trusted host supplies an authenticated, expiring consent decision.
  // Registry membership and device reporting alone never grant collection.
  async authorizeCollection(id,{checkoutId,action,input,generation,expiresAt,signal,authorize,approverKey,requestApproval,requestStatus,statusIntervalMs=30000}) {
    const denied=()=>new RuntimeError('SCOPE_DENIED','Collection authorization unavailable.');
    const binding=this.#link(id);
    const ttl=expiresAt-Date.now();
    if (!binding || binding.checkoutId!==checkoutId || binding.realmId!==input.project.realmId ||
        binding.logicalProjectId!==input.project.logicalProjectId || !(signal instanceof AbortSignal) ||
        signal.aborted || typeof authorize!=='function' || !Number.isSafeInteger(expiresAt) ||
        !Number.isSafeInteger(statusIntervalMs) || statusIntervalMs<100 || statusIntervalMs>30000 ||
        ttl<=0 || ttl>2147483647) throw denied();
    const deadline=AbortSignal.timeout(ttl);
    const {deviceId,provider,stream}=input;
    const project=Object.freeze({...input.project,devices:Object.freeze([...input.project.devices])});
    const {fileId}=await this.codexTarget(id);
    const fingerprint=await approverFingerprint(approverKey);
    const pinned=this.#db.prepare(`SELECT 1 FROM collection_approvers
      WHERE realm=? AND host=? AND checkout=? AND device=? AND generation=? AND fingerprint=?
        AND NOT EXISTS (SELECT 1 FROM collection_revocations WHERE realm=? AND fingerprint=?)`);

    const recipientsCurrent=await recipientGuard(this.#db,binding,project);
    const pinnedHere=()=>recipientsCurrent() && pinned.get(binding.realmId,binding.hostId,checkoutId,deviceId,generation,
      fingerprint,binding.realmId,fingerprint);
    if (this.#db.isTransaction || !pinnedHere()) throw denied();
    const key=JSON.stringify([binding.realmId,fingerprint]);
    if (!this.#withdrawals.has(key)) this.#withdrawals.set(key,new AbortController());
    const ended=new AbortController();
    const lifetime=AbortSignal.any([signal,this.#shutdown.signal,deadline,this.#withdrawals.get(key).signal,ended.signal]);
    const eligible=await collectionGrant({fleetDb:this.#db,controllerId:binding.hostId,
      generation,project,deviceId,action,provider,stream,signal:lifetime});
    const check=()=>{
      if (lifetime.aborted || Date.now()>=expiresAt || this.#db.isTransaction ||
          !pinnedHere() ||
          this.directoryIdentity(checkoutId,binding.hostId)!==fileId ||
          this.#db.prepare('SELECT 1 FROM project_paths WHERE project_id=? LIMIT 1').get(id)) throw denied();
      this.checkLocalSession(id,binding);
    };
    const scope=Object.freeze({...binding,deviceId,generation,expiresAt,approverFingerprint:fingerprint,
      operation:action==='open'?'read-record':'enroll-writer',epoch:project.epoch,
      syncSpace:project.syncSpace,provider,stream,recipients:eligible.request.recipients,
      writer:eligible.request.writer});
    const verify=request=>{
      check();
      if (!eligible(request) || authorize(scope)!==true) throw denied();
      check();
      if (!eligible(request)) throw denied();
    };
    const refresh=async()=>{
      verify(eligible.request);
      if (await refreshStatus(this.#db,binding.realmId,fingerprint,requestStatus,lifetime,recipientsCurrent.challenge)) {
        this.#withdraw(binding.realmId,fingerprint);
        throw denied();
      }
      verify(eligible.request);
    };
    try {
      await refresh();
      await verifyCollectionConsent(scope,approverKey,requestApproval,lifetime);
      await refresh();
    } catch {throw denied();}
    let allowed=true,claimed=false;
    let last=performance.now();
    const age=()=>performance.now()-last;
    const fresh=()=>age()<statusIntervalMs+10000;
    let queue=Promise.resolve();
    function recheck() {
      // A response to an earlier poll cannot cover a later message decision.
      queue=queue.then(async()=>{
        if (!claimed || !allowed || !fresh()) throw denied();
        await refresh();
        if (!fresh()) throw denied();
        last=performance.now();
      }).catch(error=>{
        allowed=false;
        ended.abort();
        throw error;
      });
      return queue;
    }
    async function monitor() {
      try {
        while (!lifetime.aborted) {
          await delay(Math.max(0,statusIntervalMs-age()),undefined,{signal:lifetime,ref:false});
          if (age()>=statusIntervalMs) await recheck();
        }
      } catch {
        allowed=false;
        ended.abort();
      }
    }
    const current=request=>{
      if (!allowed || !claimed || !fresh()) return false;
      try {verify(request);} catch {allowed=false;}
      return allowed;
    };
    const claim=stop=>{
      if (claimed || lifetime.aborted || Date.now()>=expiresAt || age()>=statusIntervalMs ||
          !(stop instanceof AbortSignal) || stop.aborted) throw denied();
      claimed=true;
      const cancel=()=>ended.abort();
      stop.addEventListener('abort',cancel,{once:true});
      lifetime.addEventListener('abort',()=>stop.removeEventListener('abort',cancel),{once:true});
      void monitor();
    };
    return Object.freeze(Object.defineProperties(current,{signal:{value:lifetime},claim:{value:claim},recheck:{value:recheck}}));
  }

  // Called by the trusted controller after authentication, never from IPC.
  // Pass only the returned reporting capability to the device connection.
  async deviceReporter(id,{deviceId,generation,authorize,signal}) {
    const binding=this.#link(id);
    const validate=()=>{
      if (!(signal instanceof AbortSignal) || signal.aborted ||
          typeof authorize!=='function' || authorize(Object.freeze({
            ...binding,deviceId,generation,operation:'report'
          }))!==true || signal.aborted) {
        throw new RuntimeError('SCOPE_DENIED','Device reporting unavailable.');
      }
    };
    const key=JSON.stringify([binding?.realmId,deviceId]);
    return this.#withFleet(id,binding,control=>{
      if (!Number.isSafeInteger(generation) || generation<1) throw invalid('Check device generation.');
      validate();
      const observer=control.observer(deviceId,generation);
      this.#reporters.get(key)?.detach();
      const session={
        detach:()=>signal.removeEventListener('abort',expire),
        check:()=>{
          if (this.#link(id)?.checkoutId!==binding.checkoutId) throw invalid('Checkout link changed.');
          validate();
        }
      };
      const expire=()=>{
        if (this.#reporters.get(key)!==session) return;
        if (this.#db.isTransaction) {
          queueMicrotask(expire);
          return;
        }
        session.detach();
        // Do not throw from an AbortSignal callback. If the database is busy
        // retain the invalidation and retry before reading any snapshot.
        session.expired=true;
        try { session.flush(); } catch {}
      };
      session.flush=()=>{
        session.detach();
        control.disconnect(observer);
        this.#reporters.delete(key);
      };
      this.#reporters.set(key,session);
      signal.addEventListener('abort',expire,{once:true});
      return Object.freeze({
        report:async metadata=>{
          if (signal.aborted || this.#reporters.get(key)!==session) {
            throw new RuntimeError('SCOPE_DENIED','Reporting revoked.');
          }
          return this.#withFleet(id,binding,()=>{
            if (this.#reporters.get(key)!==session || session.expired || signal.aborted) {
              throw new RuntimeError('SCOPE_DENIED','Reporting revoked.');
            }
            observer.report(metadata);
            if (signal.aborted) throw new RuntimeError('SCOPE_DENIED','Reporting revoked.');
          });
        }
      });
    });
  }

  // Only the controller can project task state. Never accept a device-provided
  // parent relation, task name, command output or free-form failure message.
  async recordDeviceTask(id,update) {
    const binding=this.#link(id);
    return this.#withFleet(id,binding,control=>{
      const {taskId,parentTaskId=null,deviceId,generation,state,failure=null}=update;
      if (!Number.isSafeInteger(generation) || generation<1) throw invalid('Check device generation.');
      const graph=taskGraph(this.#db,binding).list();
      if (!graph.tasks.some(task=>task.taskId===taskId) ||
          (parentTaskId!==null && !graph.edges.some(edge=>edge.kind==='parent' &&
            edge.from===parentTaskId && edge.to===taskId))) throw invalid('Check task and parent linkage.');
      control.recordTask({taskId,parentTaskId,deviceId,state,failure},generation);
    });
  }

  // The renderer can list/open only. Device and project come from the
  // trusted registry. No caller-supplied attempt, delivery or approval.
  async projectAlerts(id,ticket) {
    const binding=this.#link(id);
    if (!binding) throw invalid('Link this registration to a project first.');
    await this.codexTarget(id);
    const {realmId,logicalProjectId,hostId,checkoutId}=binding;
    const authorize=(_,action)=>{
      if (!['read','deliver','local-terminal'].includes(action) || this.#link(id)?.checkoutId!==checkoutId) return false;
      this.directoryIdentity(checkoutId,hostId);
      return !this.#db.prepare('SELECT 1 FROM project_paths WHERE project_id=?').get(id);
    };
    const outbox=alertOutbox(this.#db,{realmId,logicalProjectId,deviceId:hostId,registrationId:id,checkoutId,authorize});
    if (ticket===undefined) {
      const recent=runMemory(this.#runtimeFile,binding,null,null,binding);
      const linked=new Set(taskGraph(this.#db,binding).list().tasks.map(row=>row.taskId));
      const terminal=[...recent.values()].filter(row=>linked.has(row.taskId));
      if (terminal.length) outbox.localTerminal(terminal);
      return outbox.inbox();
    }
    const opened=outbox.openInApp(ticket);
    return opened ? {state:opened.state,sequence:opened.sequence} : null;
  }

  async realmDevices(id, action = 'snapshot', args = []) {
    const binding=this.#link(id);
    return this.#withFleet(id,binding,control=>{
      if (action === 'register') control.register({deviceId:args[0],role:args[1],label:args[2]});
      else if (['rename','retire','reregister','pair'].includes(action)) control[action](...args);
      else if (action !== 'snapshot') throw invalid('Unknown device operation.');
      const snapshot=control.snapshot();
      const linked=new Set(taskGraph(this.#db,binding).list().tasks.map(row=>row.taskId));
      snapshot.tasks=snapshot.tasks.filter(row=>linked.has(row.taskId) &&
        (row.parentTaskId===null || linked.has(row.parentTaskId)));
      return snapshot;
    });
  }

  #recordedHere(link,event) {
    return typeof event==='string' && Boolean(this.#db.prepare(`SELECT 1 FROM handoff_locations
      WHERE realm=? AND project=? AND event=? AND host=? AND checkout=?`)
      .get(link.realmId,link.logicalProjectId,event,link.hostId,link.checkoutId));
  }

  #bindHandoff(link,{taskId,eventId,duplicate}) {
    const {realmId,logicalProjectId,hostId,checkoutId}=link;
    this.directoryIdentity(checkoutId,hostId);
    const reservation=this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='transfer_receipts'").get() &&
      this.#db.prepare('SELECT task,checkout FROM transfer_receipts WHERE verification=?').get(eventId);
    if (reservation && (reservation.task!==taskId || reservation.checkout!==checkoutId)) {
      throw invalid('Verification is reserved for another task or checkout.');
    }
    // A retry must never assign an origin to a historical or imported event.
    if (duplicate) {
      if (!this.#recordedHere(link,eventId)) throw invalid('Record a fresh event in this checkout.');
      return;
    }
    if (reservation) {
      // The event has just been appended in this transaction. Check its immediate
      // predecessor before allowing this verification to supersede local work.
      const previous=this.#db.prepare(`SELECT event FROM task_memory
        WHERE realm=? AND project=? AND task=? ORDER BY seq DESC LIMIT 1 OFFSET 1`)
        .get(realmId,logicalProjectId,taskId)?.event;
      const expected=this.#db.prepare(`SELECT previous FROM return_events WHERE verification=?
        UNION ALL SELECT previous FROM verification_renewals WHERE verification=?`).get(eventId,eventId)?.previous;
      if (previous!==expected) throw invalid('Reconcile the newer local decision before verifying.');
    }
    this.#db.prepare('INSERT INTO handoff_locations VALUES(?,?,?,?,?)')
      .run(realmId,logicalProjectId,eventId,hostId,checkoutId);
  }

  // Trusted local integration only. No IPC, command line or remote route.
  applySessionWithdrawals(id,rows) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const binding=this.#link(id);
      if (!binding) throw invalid('Unknown checkout.');
      this.directoryIdentity(binding.checkoutId,binding.hostId);
      const result=recordWithdrawals(this.#db,binding,rows);
      if (result.applied) this.#db.prepare(`INSERT INTO directory_versions VALUES(?,?,?)
        ON CONFLICT(realm,project) DO UPDATE SET version=excluded.version`)
        .run(binding.realmId,binding.logicalProjectId,randomUUID());
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  async projectTasks(id, operation = 'list', args = []) {
    const before = this.#link(id);
    if (!before) throw invalid('Link this registration to a project first.');
    const target=await this.codexTarget(id);
    let checkout;
    if (operation==='decisionEvidence') {
      if (args[0]!==before.checkoutId) throw invalid('Checkout link changed.');
      // Inspect only the selected checkout. Saved filenames never grant read access.
      // Keep Git I/O outside the registry transaction.
      const {inspectCheckout}=await import('./handoff.mjs');
      checkout=await inspectCheckout(target.workspace);
      const verified=await this.codexTarget(id);
      if (target.fileId!==verified.fileId || target.workspace!==verified.workspace ||
          checkout.path!==verified.workspace) throw invalid('Checkout changed during comparison.');
    }
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      if (this.#link(id)?.checkoutId !== before.checkoutId) throw invalid('Checkout link changed.');
      const graph = taskGraph(this.#db,before);
      let result;
      if (operation === 'create') result = graph.createTask(...args);
      else if (operation === 'link') result = graph.link(...args);
      else if (operation === 'list') result = {binding:before,...graph.list()};
      else if (operation==='sessionPage' || operation==='sessionStamp' || operation==='recallStamp') {
        const version=this.#db.prepare('SELECT version FROM directory_versions WHERE realm=? AND project=?')
          .get(before.realmId,before.logicalProjectId)?.version ?? '';
        const parts=[before,version];
        if (operation==='recallStamp') {
          taskMemory(this.#db,before);
          // Local handoffs and links are append-only. Include both in the
          // preview version without reading a body or exporting an identifier.
          const scope=[before.realmId,before.logicalProjectId];
          parts.push(this.#db.prepare('SELECT event FROM task_memory WHERE realm=? AND project=? ORDER BY seq DESC LIMIT 1')
            .get(...scope)?.event ?? null);
          parts.push(this.#db.prepare('SELECT source,target,kind FROM graph_edges WHERE realm=? AND project=? ORDER BY rowid DESC LIMIT 1')
            .get(...scope) ?? null);
        }
        const stamp=createHash('sha256').update(JSON.stringify(parts)).digest('hex');
        result=operation!=='sessionPage' ? stamp : {stamp,rows:localSessions(
          this.#runtimeFile,this.#db,before,{query:args[0],provider:'codex',limit:20})};
        this.directoryIdentity(before.checkoutId,before.hostId);
      }
      else if (operation === 'sessions') {
        result=localSessions(this.#runtimeFile,this.#db,before,args[0]);
        this.directoryIdentity(before.checkoutId,before.hostId);
      }
      else if (operation === 'recall') result = {
        binding:before,...taskMemory(this.#db,before).recallRows(...args)
      };
      else if (operation === 'lineage') result = taskMemory(this.#db,before).lineage(...args);
      else if (operation === 'forkDecision' || operation === 'mergeDecisions') {
        const merge=operation==='mergeDecisions';
        const [checkoutId,taskId,eventId,latestEventId]=args;
        const {requestId,title,reviews,decision,rationale,next}=merge ? args[1] : {
          reviews:[{taskId,eventId,latestEventId}],requestId:args[4],title:args[5]
        };
        if (checkoutId!==before.checkoutId) throw invalid('Checkout link changed.');
        if (typeof title!=='string' || !title.trim() || title.length>120)
          throw invalid('Choose a short task title.');
        if (!Array.isArray(reviews) || reviews.length!==(merge?2:1))
          throw invalid('Select the reviewed records.');
        // Check every source in the same transaction that creates the child.
        const memory=taskMemory(this.#db,before);
        const latest=this.#db.prepare(`SELECT event FROM task_memory
          WHERE realm=? AND project=? AND task=? ORDER BY seq DESC LIMIT 1`);
        const parents=Array.from(reviews,review=>{
          if (typeof review?.taskId!=='string' || typeof review.latestEventId!=='string' ||
              latest.get(before.realmId,before.logicalProjectId,review.taskId)?.event!==review.latestEventId)
            throw invalid('Review the updated task first.');
          return {taskId:review.taskId,eventId:review.eventId};
        });
        const fields=merge ? {decision,rationale,next:[next]} : {};
        result=memory.derive({parents,title,eventId:requestId,...fields});
      }
      else if (operation === 'derive') result = taskMemory(this.#db,before).derive(...args);
      else if (operation === 'record') result = taskMemory(this.#db,before).append(...args);
      else if (operation === 'summary') result = taskMemory(this.#db,before,this.#runtimeFile).summary(...args);
      else if (operation === 'decisionEvidence') {
        const [checkoutId,taskId,eventId]=args;
        if (checkoutId!==before.checkoutId) throw invalid('Checkout link changed.');
        if (typeof eventId!=='string' || eventId.startsWith('run:')) throw invalid('Invalid handoff event.');
        const event=taskMemory(this.#db,before).get(taskId,eventId);
        const {goal,decision,rationale,files,verification,unresolved,next,status,assignee,commit,changes}=event;
        const latest=this.#db.prepare(`SELECT event FROM task_memory
          WHERE realm=? AND project=? AND task=? ORDER BY seq DESC LIMIT 1`)
          .get(before.realmId,before.logicalProjectId,taskId);
        result={taskId,eventId,goal,decision,rationale,files,verification:verification.result,
          latestEventId:latest?.event,isLatest:latest?.event===eventId,comparison:compareMemory(event,checkout),
          unresolved,next,status,assignee,commit,changes,recordedHere:this.#recordedHere(before,eventId)};
      }
      else if (operation === 'evidence') result = taskMemory(this.#db,before,this.#runtimeFile).get(...args);
      else throw invalid('Unknown task operation.');
      if (operation==='record' || operation==='derive' || operation==='forkDecision' || operation==='mergeDecisions') this.#bindHandoff(before,result);
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  // Synchronous lookup for the local supervisor at claim and launch time.
  // This value stays local and is never included in a transfer ticket.
  directoryIdentity(checkoutId,hostId) {
    const row=this.#db.prepare(`SELECT path,projects.identity FROM projects
      JOIN checkout_links ON registration=id AND checkout_links.identity=projects.identity
      CROSS JOIN local_registry WHERE checkout=? AND host_id=?`).get(checkoutId,hostId);
    if (!row) throw invalid('Unknown checkout.');
    try {
      if (fs.realpathSync.native(row.path)!==row.path) throw new Error();
      const stat=fs.lstatSync(row.path,{bigint:true});
      if (!stat.isDirectory() || !stat.ino || row.identity!==String(stat.dev)+':'+String(stat.ino)) throw new Error();
      return row.identity;
    } catch { throw invalid('Checkout unavailable or replaced.'); }
  }

  checkLocalSession(id,binding,sessionId) {
    const current=this.#link(id);
    if (!current || !Object.keys(current).every(k=>binding[k]===current[k]) ||
        (sessionId && withdrawalFilter(this.#db,current)('codex',sessionId))) {
      throw invalid('The session or checkout is no longer available.');
    }
  }

  async executionBinding(id, taskId, fileId) {
    const {binding,tasks} = await this.projectTasks(id);
    if (this.#project(id).identity !== fileId || this.#link(id)?.checkoutId !== binding.checkoutId ||
        !tasks.some(task => task.taskId === taskId)) throw invalid('Task or checkout changed.');
    return {...binding,taskId};
  }

  // Legacy runs have no trusted mapping. Never infer one from a reused workspace path.
  #recentRuns({hostId,realmId,logicalProjectId,checkoutId},resumeTaskId) {
    if (!fs.existsSync(this.#runtimeFile)) return {runs:[]};
    const runtime = new DatabaseSync(this.#runtimeFile,{readOnly:true});
    try {
      const withdrawn=withdrawalFilter(this.#db,{realmId,logicalProjectId});
      // The display limit must not hide an older owner. Read both projections
      // from one snapshot and never include old session IDs in the summary.
      runtime.exec('BEGIN');
      const owners=unresolvedRuns(runtime,{checkoutId,hostId,realmId,logicalProjectId});
      // A busy sibling task can push the selected attempt off the display page.
      // Match the task before limiting, without narrowing the owner query above.
      const selected=resumeTaskId!==undefined;
      const saved=savedRunLookup(runtime);
      const runs=runtime.prepare(`SELECT r.id AS runId, r.attempt_id AS attemptId, r.task_id AS taskId,
        r.state, r.created_at AS createdAt, json_extract(e.data,'$.binding.checkoutId') AS checkoutId,
        (SELECT json_extract(t.data,'$.threadId') FROM events t
         WHERE t.run_id=r.id AND t.type='codex_turn_started' ORDER BY t.sequence LIMIT 1) AS sessionId
        ${boundRuns}
        ${selected ? 'AND r.task_id=?' : ''}
        ORDER BY r.rowid DESC LIMIT ?`).all(hostId,realmId,logicalProjectId,...(selected?[resumeTaskId,1]:[50]))
        // Saved runs still require live provider checks before any new turn.
        .map(({sessionId,...run}) => ({...run,session:sessionId && !withdrawn('codex',sessionId) ?
          {provider:'codex',originHostId:hostId,sessionId,resumable:Boolean(saved?.get(run.runId,run.taskId))} : null}));
      runtime.exec('COMMIT');
      return {runs,...(owners.length ? {unresolvedOwnership:{
        tasks:[...new Set(owners.map(row=>row.taskId))],
        checkout:owners.some(row=>row.here===1)
      }} : {})};
    } finally { runtime.close(); }
  }

  async folderStamp(id,folder) {
    if (!this.#link(id)) throw invalid('Link this registration to a project first.');
    const {folderGuides}=await import('./guidance.mjs');
    const {workspace}=await this.codexTarget(id);
    const version=createHash('sha256');
    await folderGuides(workspace,folder,version);
    return version.update(await this.projectTasks(id,'recallStamp')).digest('hex');
  }

  async reviewFolder(id,folder,selection=null) {
    const historyStamp=await this.projectTasks(id,'recallStamp');
    const version=createHash('sha256');
    const changed=()=>invalid('Refresh folder history before opening this handoff.');
    if (selection && selection.folder!==folder) throw changed();
    const result=await this.#readFolder(id,folder,selection,version,historyStamp);
    const stamp=version.update(historyStamp).digest('hex');
    if (stamp!==await this.folderStamp(id,folder)) throw changed();
    return selection ? result : {...result,folder,stamp,historyStamp};
  }

  async folderBrief(id,folder,selection=null) {
    return this.#readFolder(id,folder,selection);
  }

  async #readFolder(id,folder,selection,version,historyStamp) {
    const {folderGuides}=await import('./guidance.mjs');
    const binding=this.#link(id);
    if (!binding) throw invalid('Link this registration to a project first.');
    const {workspace,fileId}=await this.codexTarget(id);
    const tree=await folderGuides(workspace,folder,version);
    if (selection && version && selection.stamp!==version.copy().update(historyStamp).digest('hex'))
      throw invalid('Refresh folder history before opening this handoff.');
    const current=await this.codexTarget(id);
    if (workspace!==current.workspace || fileId!==current.fileId ||
        this.#link(id)?.checkoutId!==binding.checkoutId) throw invalid('Checkout changed during preview.');
    taskGraph(this.#db,binding);
    const memory=taskMemory(this.#db,binding);
    const history=memory.folderHistory(folder);
    if (!selection) return {tree,...history};
    // Re-evaluate membership after checkout validation, in the same synchronous read.
    const match=history.entries.find(entry=>entry.taskId===selection.taskId &&
      entry.eventId===selection.eventId);
    if (!match) throw invalid('Refresh folder history before opening this handoff.');
    const {goal,decision,rationale,files,unresolved,next,commit,status,verification}=memory.get(match.taskId,match.eventId);
    return {goal,decision,rationale,unresolved,next,commit,status,check:verification.result,newer:match.newer,
      files:files.filter(file=>folder==='.' || file.startsWith(folder+'/'))};
  }

  // A new installation has no local UUID for the approved remote task.
  // Link only its identity. Preserve the distinction between a receipt
  // and a locally verified handoff, and never import a session or prose.
  async linkTransferredTask(id,receiver,legacyEvent=null) {
    const {inspectCheckout}=await import('./handoff.mjs');
    const ticket=checkedTransferLink(receiver,this);
    const {hostId,realmId,logicalProjectId,checkoutId,taskId,command,eventId,digest}=ticket;
    const matches=row=>row?.hostId===hostId && row.checkoutId===checkoutId &&
      row.realmId===realmId && row.logicalProjectId===logicalProjectId;
    if (!matches(this.#link(id))) throw invalid('Check the destination binding.');
    const {workspace,fileId}=await this.codexTarget(id);
    const checkout=await inspectCheckout(workspace,ticket.patchPaths);
    if (checkout.path!==workspace || !matchesSnapshot(ticket,checkout)) {
      throw invalid('Restore a clean matching checkout or the reviewed patch before linking.');
    }
    const verified=await this.codexTarget(id);
    if (fileId!==verified.fileId || workspace!==verified.workspace) throw invalid('Checkout changed.');
    const db=this.#db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const binding=this.#link(id);
      if (!matches(binding) || this.directoryIdentity(checkoutId,hostId)!==fileId) throw invalid('Checkout changed.');
      taskMemory(db,binding);
      db.exec(`CREATE TABLE IF NOT EXISTS transfer_receipts(
        realm TEXT NOT NULL, project TEXT NOT NULL, checkout TEXT NOT NULL,
        task TEXT NOT NULL, command TEXT UNIQUE NOT NULL, event TEXT NOT NULL, digest TEXT NOT NULL,
        verification TEXT UNIQUE NOT NULL, CHECK (verification<>event),
        PRIMARY KEY(realm,project,task), UNIQUE(realm,project,event),
        FOREIGN KEY(realm,project,task) REFERENCES graph_tasks(realm,project,id)
      ) STRICT`);
      const scope=[realmId,logicalProjectId];
      let existing=db.prepare('SELECT digest,verification,checkout,command,event FROM transfer_receipts WHERE realm=? AND project=? AND task=?')
        .get(...scope,taskId);
      const returning=ticket.returnToEvent!==undefined && legacyEvent===null;
      let previousCommand;
      if (returning) {
        const latest=db.prepare(`SELECT event FROM task_memory WHERE realm=? AND project=? AND task=?
          ORDER BY seq DESC LIMIT 1`).get(...scope,taskId);
        if (latest?.event!==ticket.returnToEvent || !this.#recordedHere(binding,latest.event) ||
            db.prepare('SELECT 1 FROM task_memory WHERE realm=? AND project=? AND event=?').get(...scope,eventId)) {
          throw invalid('Review the latest destination event.');
        }
        db.exec(`CREATE TABLE IF NOT EXISTS prior_transfer_receipts(
          realm TEXT NOT NULL, project TEXT NOT NULL, checkout TEXT NOT NULL, task TEXT NOT NULL,
          command TEXT PRIMARY KEY, event TEXT NOT NULL, digest TEXT NOT NULL, verification TEXT UNIQUE NOT NULL,
          UNIQUE(realm,project,event)) STRICT`);
        if (db.prepare('SELECT 1 FROM prior_transfer_receipts WHERE command=? OR (realm=? AND project=? AND event=?)')
            .get(command,...scope,eventId)) throw invalid('Review a new transfer.');
        if (existing && existing.digest!==digest) {
          if (existing.checkout!==checkoutId || existing.command===command || existing.event===eventId ||
              !this.#recordedHere(binding,existing.verification)) throw invalid('Reconcile existing task history.');
          previousCommand=existing.command;
          checkedTransferLink(receiver,this,previousCommand);
          db.prepare(`INSERT INTO prior_transfer_receipts
            SELECT realm,project,checkout,task,command,event,digest,verification FROM transfer_receipts
            WHERE command=?`).run(previousCommand);
          db.prepare('DELETE FROM transfer_receipts WHERE command=?').run(previousCommand);
          existing=null;
        }
      }
      let verificationId=existing?.verification??randomUUID();
      let duplicate=Boolean(existing);
      if (existing && (existing.digest!==digest || existing.checkout!==checkoutId ||
          existing.command!==command || existing.event!==eventId)) throw invalid('Reconcile existing task history.');
      if (legacyEvent!==null) {
        // Never infer a location from historical notes. Replace only the reservation,
        // retaining both the old evidence and the link for a lost response retry.
        const latest=db.prepare(`SELECT event FROM task_memory WHERE realm=? AND project=? AND task=?
          ORDER BY seq DESC LIMIT 1`).get(...scope,taskId);
        const previous=db.prepare('SELECT previous FROM verification_renewals WHERE verification=?').get(verificationId);
        if (!existing || typeof legacyEvent!=='string' || latest?.event!==legacyEvent ||
            (verificationId!==legacyEvent && previous?.previous!==legacyEvent) ||
            db.prepare('SELECT 1 FROM handoff_locations WHERE realm=? AND project=? AND event=?')
              .get(...scope,legacyEvent) ||
            db.prepare('SELECT 1 FROM task_memory WHERE realm=? AND project=? AND event=?').get(...scope,eventId)) {
          throw invalid('Review the latest unbound legacy verification.');
        }
        if (verificationId===legacyEvent) {
          verificationId=randomUUID();
          db.prepare('INSERT INTO verification_renewals VALUES(?,?)').run(verificationId,legacyEvent);
          db.prepare('UPDATE transfer_receipts SET verification=? WHERE verification=?').run(verificationId,legacyEvent);
          duplicate=false;
        }
      } else if (!returning && db.prepare('SELECT 1 FROM task_memory WHERE realm=? AND project=? AND (task=? OR event=?)')
          .get(...scope,taskId,eventId)) throw invalid('Reconcile existing task history.');
      if (!existing && !returning) {
        if (db.prepare('SELECT 1 FROM graph_tasks WHERE realm=? AND project=? AND id=?').get(...scope,taskId)) {
          throw invalid('Reconcile an existing task before linking.');
        }
        db.prepare('INSERT INTO graph_tasks VALUES(?,?,?,?)').run(...scope,taskId,'Transferred task '+taskId.slice(0,8));
      }
      if (!existing) {
        if (returning) db.prepare('INSERT INTO return_events VALUES(?,?)').run(verificationId,ticket.returnToEvent);
        db.prepare('INSERT INTO transfer_receipts VALUES(?,?,?,?,?,?,?,?)')
          .run(...scope,checkoutId,taskId,command,eventId,digest,verificationId);
      }
      if (checkedTransferLink(receiver,this,previousCommand).digest!==digest) throw invalid('Transfer approval changed.');
      db.exec('COMMIT');
      return {taskId,verificationId,duplicate,writeAllowed:false};
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  // Called by the encrypted receiver on BOTH claim and launch. Neither a
  // receipt nor a previous preview is evidence that this checkout is ready.
  async withTransferEvidence(id,bytes,action,patchPaths) {
    const {inspectCheckout}=await import('./handoff.mjs');
    const ticket=JSON.parse(bytes);
    const {realmId,logicalProjectId,taskId}=ticket;
    const matches=row=>row && row.hostId===ticket.target && row.checkoutId===ticket.checkout &&
      row.realmId===realmId && row.logicalProjectId===logicalProjectId;
    if (!matches(this.#link(id))) throw invalid('Check the destination binding.');
    const {workspace,fileId}=await this.codexTarget(id);
    const checkout=await inspectCheckout(workspace,patchPaths);
    if (checkout.path!==workspace || !matchesSnapshot(ticket,checkout)) {
      throw invalid('Restore a clean matching checkout or the reviewed patch before execution.');
    }
    const db=this.#db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const link=this.#link(id);
      if (!matches(link) || this.directoryIdentity(link.checkoutId,link.hostId)!==fileId ||
          db.prepare('SELECT 1 FROM project_paths WHERE project_id=?').get(id)) {
        throw invalid('Recheck checkout identity and permissions.');
      }
      const scope=[realmId,logicalProjectId,taskId];
      const receipt=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='transfer_receipts'").get() &&
        db.prepare(`SELECT digest,verification FROM transfer_receipts
          WHERE realm=? AND project=? AND task=? AND checkout=?`).get(...scope,link.checkoutId);
      if (!receipt || receipt.digest!==createHash('sha256').update(bytes).digest('hex')) {
        throw invalid('Link the exact reviewed transfer before execution.');
      }
      const latest=db.prepare(`SELECT event FROM task_memory WHERE realm=? AND project=? AND task=?
        ORDER BY seq DESC LIMIT 1`).get(...scope);
      if (latest?.event!==receipt.verification || !this.#recordedHere(link,receipt.verification)) throw invalid('Review the latest local assignment.');
      const note=taskMemory(db,link).get(taskId,receipt.verification);
      if (note.status!=='reassigned' || note.assignee!==ticket.provider || note.verification.result!=='pass' ||
          JSON.stringify(note.unresolved)!==JSON.stringify(ticket.unresolved??[]) ||
          note.goal!==ticket.goal || JSON.stringify(note.next)!==JSON.stringify(ticket.next) ||
          !matchesSnapshot(note,checkout)) throw invalid('Verify the selected task and provider again.');
      const key=['darwin','win32'].includes(process.platform)?workspace.toLowerCase():workspace;
      const checkIdle=runtime=>{
        if (runtime.prepare('SELECT 1 FROM workspaces WHERE (file_id=? OR key=?) AND busy_run_id IS NOT NULL')
          .get(fileId,key) || unresolvedRuns(runtime,link).some(row=>row.here===1 || row.taskId===taskId)) {
          throw invalid('Confirm the previous local run has exited.');
        }
      };
      if (fs.existsSync(this.#runtimeFile)) {
        const runtime=new DatabaseSync(this.#runtimeFile,{readOnly:true});
        try { checkIdle(runtime); } finally { runtime.close(); }
      }
      // Commit the fence before spawning. A missing spawn response must
      // leave local execution blocked, even across a controller restart.
      const reserve=attempt=>{
        const runtime=new Store(path.dirname(this.#runtimeFile));
        try {
          runtime.tx(()=>{
            checkIdle(runtime.db);
            if (this.directoryIdentity(link.checkoutId,link.hostId)!==fileId) throw invalid('Checkout changed.');
            runtime.run('DELETE FROM workspaces WHERE key=? OR file_id=?',key,fileId);
            runtime.run('INSERT INTO workspaces(key,file_id,path,busy_run_id) VALUES(?,?,?,?)',
              key,fileId,workspace,'transfer:'+ticket.command+':'+attempt);
          });
        } finally { runtime.close(); }
      };
      const result=action(reserve);
      if (!result || typeof result.then==='function') throw invalid('Use a synchronous supervisor action.');
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  // Supervisor only, after durable exit confirmation. A retry must never
  // release the workspace held by a newer attempt.
  releaseTransferWorkspace(proof) {
    const {command,attempt}=checkedTransferExit(proof,this);
    if (!fs.existsSync(this.#runtimeFile)) return;
    const runtime=new Store(path.dirname(this.#runtimeFile));
    try {
      runtime.tx(()=>runtime.run('UPDATE workspaces SET busy_run_id=NULL WHERE busy_run_id=?',
        'transfer:'+command+':'+attempt));
    } finally { runtime.close(); }
  }

  // Read-only evidence for an already authorized successor. An assignment
  // label or a matching checkout never grants permission to launch.
  async resumeEvidence(id,{realmId,logicalProjectId,checkoutId,taskId,eventId,assignee,patchPaths,reviewedUnresolved=[]}) {
    // Snapshot the independent review before any asynchronous checkout work.
    if (!Array.isArray(reviewedUnresolved) || reviewedUnresolved.length>256)
      throw invalid('Review the complete unresolved list.');
    const reviewed=Array.from(reviewedUnresolved);
    const {inspectCheckout}=await import('./handoff.mjs');
    const matches=link=>link && link.realmId===realmId &&
      link.logicalProjectId===logicalProjectId && link.checkoutId===checkoutId;
    const unavailable=()=>invalid('Refresh the assignment and verify the destination checkout.');
    if (!matches(this.#link(id))) throw unavailable();
    const {workspace,fileId}=await this.codexTarget(id);
    const checkout=await inspectCheckout(workspace,patchPaths);
    const verified=await this.codexTarget(id);
    if (fileId!==verified.fileId || workspace!==verified.workspace || checkout.path!==workspace) throw unavailable();
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const link=this.#link(id);
      if (!matches(link)) throw unavailable();
      // Fetch one record even when a long history triggered memory pressure.
      const memory=taskMemory(this.#db,link);
      const latest=this.#db.prepare(`SELECT event FROM task_memory WHERE realm=? AND project=? AND task=?
        ORDER BY seq DESC LIMIT 1`).get(realmId,logicalProjectId,taskId);
      if (!latest || latest.event!==eventId || !this.#recordedHere(link,eventId)) throw unavailable();
      const note=memory.get(taskId,eventId);
      if (!note || note.status!=='reassigned' || note.eventId!==eventId ||
          note.assignee!==assignee || note.verification.result!=='pass' ||
          !matchesSnapshot(note,checkout)) throw unavailable();
      if (!Array.isArray(note.unresolved) || note.unresolved.length!==reviewed.length ||
          note.unresolved.some((item,i)=>item!==reviewed[i]))
        throw invalid('Review the complete unresolved list.');
      this.#db.exec('COMMIT');
      return {taskId,eventId,decision:note.decision,commit:note.commit,
        ...(reviewed.length?{unresolved:reviewed}:{})};
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  async taskPreview(id,{patchPaths,resumeTaskId}={}) {
    const {previewTask} = await import('./handoff.mjs');
    const {workspace,fileId} = await this.codexTarget(id);
    const binding = this.#link(id);
    const preview = await previewTask(workspace,patchPaths);
    const history = binding ? await this.projectTasks(id) : null;
    const verified = await this.codexTarget(id);
    if (fileId !== verified.fileId || workspace !== verified.workspace || preview.checkout.path !== workspace ||
        binding?.checkoutId !== history?.binding.checkoutId || binding?.checkoutId !== this.#link(id)?.checkoutId) {
      throw invalid('Checkout changed during preview.');
    }
    if (history) {
      if (resumeTaskId!==undefined && !history.tasks.some(row=>row.taskId===resumeTaskId)) {
        throw invalid('Select a linked task for the resume check.');
      }
      Object.assign(history,this.#recentRuns(binding,resumeTaskId));
      if (this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='transfer_receipts'").get()) {
        history.transferReceipts=this.#db.prepare(`SELECT task AS taskId,digest,r.verification AS verificationId,
          v.previous AS renewedFrom FROM transfer_receipts r LEFT JOIN verification_renewals v ON v.verification=r.verification
          WHERE realm=? AND project=? AND checkout=?`).all(binding.realmId,binding.logicalProjectId,binding.checkoutId);
      }
      history.memory = taskMemory(this.#db,binding,this.#runtimeFile).projectSummary().map(summary => ({
        ...summary, recordedHere:this.#recordedHere(binding,summary.latest?.eventId),
        comparison:compareMemory(summary.latest,preview.checkout)
      }));
    }
    return {...preview,history};
  }

  async setPath(id, input, access = 'read', expectedTarget) {
    if (!accesses.includes(access)) throw invalid('Access must be read, write or deny.');
    const project = this.#project(id);
    if (await availability(project) !== 'available') throw invalid('The project directory is unavailable or has changed.');
    const target = await resolveTarget(input);
    this.#checkTarget(target, expectedTarget);
    const rows = this.#db.prepare('SELECT id, path, identity, kind, access FROM project_paths WHERE project_id=?').all(id);
    const existing = await registeredTarget(rows, target);
    if (existing && existing.kind !== target.kind) throw invalid('The path kind changed. Remove its registration before adding it again.');
    if (rows.some(row => row.identity === target.identity && row.id !== existing?.id)) {
      throw invalid('This target is already registered under another path.');
    }
    // Serialize the final project check and path write with rebinds and deletes.
    // Filesystem probes above must finish before taking the database write lock.
    this.#db.exec('BEGIN IMMEDIATE');
    let record;
    try {
      if (this.#project(id).identity !== project.identity) throw invalid('Project registration changed. Refresh and try again.');
      record = existing
        ? this.#db.prepare(`
          UPDATE OR IGNORE project_paths SET identity=?, access=? WHERE id=? AND identity=?
          RETURNING id, path, identity, kind, access
        `).get(target.identity, access, existing.id, existing.identity)
        : this.#db.prepare(`
          INSERT OR IGNORE INTO project_paths VALUES(?,?,?,?,?,?) RETURNING id, path, identity, kind, access
        `).get(randomUUID(), id, target.path, target.identity, target.kind, access);
      if (!record) throw invalid('Path registration changed. Refresh and try again.');
      this.#db.exec('COMMIT');
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    }
    return snapshot(record);
  }

  removePath(id, pathId) {
    this.#project(id);
    if (typeof pathId !== 'string' || !this.#db.prepare('DELETE FROM project_paths WHERE project_id=? AND id=?').run(id, pathId).changes) {
      throw invalid('Registered path not found for this project.');
    }
  }

  removeProject(id) {
    if (typeof id !== 'string' || !this.#db.prepare('DELETE FROM projects WHERE id=?').run(id).changes) {
      throw invalid('Project not found.');
    }
  }

  #checkTarget(target, expected) {
    if (expected && (target.identity !== expected.identity || target.path !== expected.path || target.kind !== expected.kind)) {
      throw invalid('The selected target changed. Choose it again.');
    }
  }

  #project(id) {
    const row = typeof id === 'string' && this.#db.prepare('SELECT * FROM projects WHERE id=?').get(id);
    if (!row) throw invalid('Project not found.');
    return { ...row, kind: 'directory' };
  }
}
