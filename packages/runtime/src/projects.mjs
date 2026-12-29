import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { RuntimeError } from './contracts.mjs';
import { defaultStateDir } from './execution.mjs';

import { taskMemory, compareMemory } from './task-memory.mjs';
import { fleet } from './fleet.mjs';
import { taskGraph } from './task-graph.mjs';

const schemaVersion = 1;
const accesses = ['read', 'write', 'deny'];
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

  async projectTasks(id, operation = 'list', args = []) {
    const before = this.#link(id);
    if (!before) throw invalid('Link this registration to a project first.');
    await this.codexTarget(id);
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      if (this.#link(id)?.checkoutId !== before.checkoutId) throw invalid('Checkout link changed.');
      const graph = taskGraph(this.#db,before);
      let result;
      if (operation === 'create') result = graph.createTask(...args);
      else if (operation === 'link') result = graph.link(...args);
      else if (operation === 'list') result = {binding:before,...graph.list()};
      else if (operation === 'derive') result = taskMemory(this.#db,before).derive(...args);
      else if (operation === 'record') result = taskMemory(this.#db,before).append(...args);
      else if (operation === 'summary') result = taskMemory(this.#db,before,this.#runtimeFile).summary(...args);
      else if (operation === 'evidence') result = taskMemory(this.#db,before,this.#runtimeFile).get(...args);
      else throw invalid('Unknown task operation.');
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

  async executionBinding(id, taskId, fileId) {
    const {binding,tasks} = await this.projectTasks(id);
    if (this.#project(id).identity !== fileId || this.#link(id)?.checkoutId !== binding.checkoutId ||
        !tasks.some(task => task.taskId === taskId)) throw invalid('Task or checkout changed.');
    return {...binding,taskId};
  }

  // Legacy runs have no trusted mapping. Never infer one from a reused workspace path.
  #recentRuns({hostId,realmId,logicalProjectId}) {
    if (!fs.existsSync(this.#runtimeFile)) return [];
    const runtime = new DatabaseSync(this.#runtimeFile,{readOnly:true});
    try {
      return runtime.prepare(`SELECT r.id AS runId, r.attempt_id AS attemptId, r.task_id AS taskId,
        r.state, r.created_at AS createdAt, json_extract(e.data,'$.binding.checkoutId') AS checkoutId,
        (SELECT json_extract(t.data,'$.threadId') FROM events t
         WHERE t.run_id=r.id AND t.type='codex_turn_started' ORDER BY t.sequence LIMIT 1) AS sessionId
        FROM runs r JOIN events e ON e.run_id=r.id AND e.type='run_created'
        WHERE json_extract(e.data,'$.binding.hostId')=?
          AND json_extract(e.data,'$.binding.realmId')=?
          AND json_extract(e.data,'$.binding.logicalProjectId')=?
          AND json_extract(e.data,'$.binding.taskId')=r.task_id
        ORDER BY r.created_at DESC, r.rowid DESC LIMIT 50`).all(hostId,realmId,logicalProjectId)
        .map(({sessionId,...run}) => ({...run,session:sessionId ? {provider:'codex',originHostId:hostId,sessionId} : null}));
    } finally { runtime.close(); }
  }

  async taskPreview(id) {
    const {previewTask} = await import('./handoff.mjs');
    const {workspace,fileId} = await this.codexTarget(id);
    const binding = this.#link(id);
    const preview = await previewTask(workspace);
    const history = binding ? await this.projectTasks(id) : null;
    const verified = await this.codexTarget(id);
    if (fileId !== verified.fileId || workspace !== verified.workspace || preview.checkout.path !== workspace ||
        binding?.checkoutId !== history?.binding.checkoutId || binding?.checkoutId !== this.#link(id)?.checkoutId) {
      throw invalid('Checkout changed during preview.');
    }
    if (history) {
      history.runs = this.#recentRuns(binding);
      history.memory = taskMemory(this.#db,binding,this.#runtimeFile).projectSummary().map(summary => ({
        ...summary, comparison:compareMemory(summary.latest,preview.checkout)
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
