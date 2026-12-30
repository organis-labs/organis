import {sampleOwnedTree} from './run-rss.mjs';
import {savedRunLookup} from './session-directory.mjs';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APPROVAL_STATES, ERROR_CODES, ENTITY_CONTRACTS, FIXTURE_CAPABILITY, LIVE_STATES, RUN_STATES, RuntimeError,
  TERMINAL_STATES, TRANSITIONS, assertTransition
} from './contracts.mjs';
import { Store } from './store.mjs';
import { codexEnvironment } from './codex.mjs';
import { isAgentModelId } from './agent-compatibility.mjs';
import { isCodexApprovalMethod } from './codex-approval.mjs';
import { fileChangePrompt, inspectFile, parseFileChange, replaceFile } from './codex-file-change.mjs';
import { killOwnedTree, pidAlive, waitForOwnedExit } from './process-tree.mjs';
import { toRunSnapshot as toSnapshot } from './run-snapshot.mts';

export {
  APPROVAL_STATES, ERROR_CODES, ENTITY_CONTRACTS, FIXTURE_CAPABILITY, LIVE_STATES, RUN_STATES, RuntimeError,
  TERMINAL_STATES, TRANSITIONS
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODES = ['complete', 'fail', 'wait'];
const MAX_DURATION_MS = FIXTURE_CAPABILITY.maxDurationMs;
const SANDBOX_KEYS = ['sandbox', 'network', 'networkPolicy', 'isolation'];
const RESULT_CODES = new Set(['FIXTURE_FAILED', 'ENV_LEAK']);
const TICK_MS = 150;
const CLOSE_BOUND_MS = 8000;
const LIVE_SQL = LIVE_STATES.map(state => `'${state}'`).join(',');
const foldCase = process.platform === 'win32' || process.platform === 'darwin';

export function defaultStateDir() {
  return path.join(os.homedir(), '.organis', 'runtime');
}

// Desktop packaging copies the runtime outside app.asar, alongside its fixture.
const fixturePath = fileURLToPath(new URL('./fixture-process.mjs', import.meta.url));
const codexPath = fileURLToPath(new URL('./codex-run-process.mjs', import.meta.url));
const CODEX_MODE = 'codex-read-only';
const CODEX_DURATION_MS = 120000;
const CODEX_CODES = new Set([
  'CODEX_NOT_FOUND', 'CODEX_EXECUTABLE_INVALID', 'CODEX_SHIM_UNSUPPORTED', 'CODEX_VERSION_UNSUPPORTED',
  'CODEX_START_FAILED', 'CODEX_PROTOCOL_ERROR', 'CODEX_AUTH_REQUIRED', 'CODEX_SANDBOX_REQUIRED', 'CODEX_MODEL_UNAVAILABLE',
  'CODEX_RUN_TIMEOUT', 'CODEX_RUN_FAILED', 'CODEX_POLICY_UNVERIFIED', 'CODEX_EXIT_FAILED', 'CODEX_MCP_UNSUPPORTED'
]);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// Race bound that must not keep the process alive after the raced work finishes.
const bound = ms => new Promise(resolve => setTimeout(resolve, ms).unref());
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fold = value => (foldCase ? value.toLowerCase() : value);
const now = () => new Date().toISOString();

function insideOrEqual(parent, child) {
  const relative = path.relative(fold(parent), fold(child));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function realOrNull(target) {
  try { return fs.realpathSync.native(target); } catch { return null; }
}

function persistenceError(error) {
  if (error instanceof RuntimeError) return error;
  return new RuntimeError('PERSISTENCE_FAILED', 'Runtime state could not be read or written.', { cause: error });
}

export class LocalRuntime {
  #store;
  #stateDir;
  #stateDirReal;
  #staleAfterMs;
  #heartbeatMs;
  #ownerRegistered = false;
  #timer = null;
  #lastHeartbeat = 0;
  #lastRetainedCheck = 0;
  #closing = false;
  #closed = false;
  #closePromise = null;
  #locals = new Map();
  #fileChanges = new Map();
  #pendingInterrupt = new Map();

  /** @param {{stateDir?: string, busyTimeoutMs?: number, staleAfterMs?: number, heartbeatMs?: number}} [options] */
  constructor({ stateDir = defaultStateDir(), busyTimeoutMs, staleAfterMs = 10000, heartbeatMs = 1000 } = {}) {
    this.#stateDir = path.resolve(stateDir);
    try {
      this.#store = new Store(this.#stateDir, { busyTimeoutMs });
    } catch (error) {
      throw persistenceError(error);
    }
    this.#stateDirReal = realOrNull(this.#stateDir) ?? this.#stateDir;
    this.#staleAfterMs = staleAfterMs;
    this.#heartbeatMs = heartbeatMs;
    this.ownerId = randomUUID();
    try {
      this.reconcile();
    } catch (error) {
      this.#store.close();
      this.#closed = true;
      throw error;
    }
  }

  #assertOpen() {
    if (this.#closed) throw new RuntimeError('RUNTIME_CLOSED', 'The runtime is closed.');
  }

  #db(fn) {
    this.#assertOpen();
    try { return fn(); } catch (error) { throw persistenceError(error); }
  }

  #runRow(id) {
    return this.#store.get('SELECT * FROM runs WHERE id=?', id);
  }

  #requireRow(id) {
    const row = typeof id === 'string' ? this.#runRow(id) : undefined;
    if (!row) throw new RuntimeError('RUN_NOT_FOUND', 'Run not found.');
    return row;
  }

  #snapshot(id) {
    return toSnapshot(this.#runRow(id));
  }

  // ---- public API ----

  /** @param {string} id @returns {import('./execution-types.mjs').RunSnapshot} */
  getRun(id) {
    return this.#db(() => toSnapshot(this.#requireRow(id)));
  }

  // Only the runtime holding the spawned child can sample a Codex tree.
  // A persisted PID or a reopened state directory confers no such authority.
  async sampleRunMemory(id) {
    const local=this.#locals.get(id);
    const current=()=>{
      if (!local?.codex || !local.ready || !local.child || this.#closed || this.#closing ||
          local.done || local.exitInfo || local.persistenceFailed || this.#locals.get(id)!==local)
        throw Error('Run memory unavailable');
      const row=this.#runRow(id);
      if (row?.owner_id!==this.ownerId || row.state!=='running' ||
          row.process_pid!==local.child.pid || row.grandchild_pid!==local.grandchildPid)
        throw Error('Run memory unavailable');
      return row;
    };
    const before=current();
    const sample=await sampleOwnedTree(local.child,local.grandchildPid);
    const after=current();
    if (before.attempt_id!==after.attempt_id || before.task_id!==after.task_id ||
        before.command_id!==after.command_id) throw Error('Run memory unavailable');
    return Object.freeze({...sample,task:after.task_id,command:after.command_id,runId:id});
  }

  // Host-only projection. Do not load workspace paths, output or other runs
  // while resolving a room command. The caller must also check current grants.
  boundRoomRun(commandId, {realmId,logicalProjectId,ownerHostId,roomId,participantId}, messageDigest) {
    if (typeof messageDigest !== 'string' || !/^[0-9a-f]{64}$/.test(messageDigest)) return null;
    return this.#db(() => {
      const row = this.#store.get(`SELECT r.id AS runId,r.task_id AS taskId,r.attempt_id AS attemptId,
        r.state,r.ownership_retained AS retained,json_extract(e.data,'$.binding.checkoutId') AS checkoutId
        FROM commands c JOIN runs r ON r.id=c.run_id AND r.command_id=c.command_id
        JOIN events e ON e.run_id=r.id AND e.type='run_created'
        WHERE c.command_id=? AND c.kind='startCodex' AND r.room_id=? AND r.participant_id=?
          AND json_extract(e.data,'$.messageDigest')=?
          AND json_extract(e.data,'$.binding.realmId')=?
          AND json_extract(e.data,'$.binding.logicalProjectId')=?
          AND json_extract(e.data,'$.binding.hostId')=?
          AND json_extract(e.data,'$.binding.taskId')=r.task_id`,
        commandId,roomId,participantId,messageDigest,realmId,logicalProjectId,ownerHostId);
      if (!row?.checkoutId) return null;
      const {retained,...run}=row;
      return {...run,ownershipRetained:Boolean(retained)};
    });
  }

  // This lookup has no dispatch path, including after an owner restart.
  roomSteerStatus(runId,attemptId,steerId) {
    return this.#db(()=>{
      const row=this.#store.get(`SELECT EXISTS(SELECT 1 FROM events e WHERE e.run_id=r.id
        AND e.type='steer_accepted' AND json_extract(e.data,'$.steerId')=c.command_id) AS accepted
        FROM commands c JOIN runs r ON r.id=c.run_id
        WHERE c.kind='steerRoomTurn' AND c.command_id=? AND r.id=? AND r.attempt_id=?`,
        steerId,runId,attemptId);
      return {runId,attemptId,steerId,status:row?(row.accepted?'accepted':'unknown'):'unseen'};
    });
  }

  // Claim before IPC. A lost receipt is deliberately indeterminate, never
  // a reason to resend. Only the process owning this live turn can dispatch.
  steerRoomTurn(target,text) {
    const {commandId,runId,attemptId,steerId,inputDigest}=target;
    const local=this.#locals.get(runId);
    const denied=()=>{ throw new RuntimeError('SCOPE_DENIED','Turn cannot accept this instruction.'); };
    if (typeof text!=='string' || !text.trim() || !text.isWellFormed() || text.includes('\0') ||
        Buffer.byteLength(text)>16384 || !UUID.test(steerId) ||
        createHash('sha256').update(text).digest('hex')!==inputDigest) denied();
    const fingerprint=hash([commandId,runId,attemptId,inputDigest]);
    const prior=this.#db(()=>this.#store.tx(()=>{
      const store=this.#store;
      const row=store.get(`SELECT r.state,r.owner_id FROM runs r JOIN events e ON e.run_id=r.id
        WHERE r.id=? AND r.command_id=? AND r.attempt_id=? AND r.task_id=?
          AND e.type='run_created' AND json_extract(e.data,'$.messageDigest')=?
          AND json_extract(e.data,'$.binding.checkoutId')=?`,
        runId,commandId,attemptId,target.taskId,target.digest,target.checkoutId);
      if (!row) denied();
      const existing=store.get('SELECT * FROM commands WHERE command_id=?',steerId);
      if (existing) {
        if (existing.kind!=='steerRoomTurn' || existing.run_id!==runId || existing.payload_hash!==fingerprint) denied();
        return store.get(`SELECT 1 FROM events WHERE run_id=? AND type='steer_accepted'
          AND json_extract(data,'$.steerId')=?`,runId,steerId)?'accepted':'unknown';
      }
      if (row.owner_id!==this.ownerId || row.state!=='running' || !local?.turnId || local.result ||
          local.done || local.unsafe || local.persistenceFailed || local.steering || this.#closing ||
          !local.child?.connected) denied();
      store.run('INSERT INTO commands(command_id,kind,payload_hash,run_id,created_at) VALUES(?,?,?,?,?)',
        steerId,'steerRoomTurn',fingerprint,runId,now());
      store.addEvent(runId,'steer_requested',{steerId});
      return null;
    }));
    if (!prior) {
      local.steering=steerId;
      try {
        local.child.send({type:'steer',turnId:local.turnId,steerId,text},()=>{});
      } catch { /* Keep the claim until the turn ends. */ }
    }
    return {runId,attemptId,steerId,status:prior??'unknown'};
  }

  // Read state and its history in one SQLite snapshot. Never select event
  // payloads or expose the global sequence shared by unrelated projects.
  roomProgress(runId,attemptId,after=0) {
    if (!Number.isSafeInteger(after) || after<0) return null;
    return this.#db(() => {
      const rows=this.#store.all(`SELECT r.state,r.ownership_retained AS retained,count(*) OVER () AS total,
        CASE e.type WHEN 'run_created' THEN 'queued' WHEN 'process_started' THEN 'running'
          WHEN 'approval_requested' THEN 'awaiting_approval' WHEN 'approval_denied' THEN 'running'
          WHEN 'cancel_requested' THEN 'cancelling' ELSE e.type END AS phase
        FROM runs r JOIN events e ON e.run_id=r.id
        WHERE r.id=? AND r.attempt_id=? AND r.room_id IS NOT NULL
          AND e.type IN ('run_created','process_started','approval_requested','approval_denied',
            'cancel_requested','completed','failed','interrupted','cancelled')
        ORDER BY e.sequence LIMIT 100 OFFSET ?`,runId,attemptId,after);
      if (!rows.length || (!after && rows[0].phase!=='queued') ||
          (after+rows.length===rows[0].total && rows.at(-1).phase!==rows[0].state)) return null;
      return {state:rows[0].state,ownershipRetained:Boolean(rows[0].retained),
        through:rows[0].total,progress:rows.map(({phase},i)=>({sequence:after+i+1,state:phase}))};
    });
  }

  // A distinct projection for an explicitly authorized result request.
  roomAnswer(runId,attemptId) {
    return this.#db(() => {
      const row=this.#store.get(`SELECT e.data FROM events e JOIN runs r ON e.run_id=r.id
        WHERE r.id=? AND r.attempt_id=? AND r.state='completed' AND e.type='codex_answer'`,
        runId,attemptId);
      const text=row && JSON.parse(row.data).text;
      return typeof text==='string' ? text.slice(0,32768) : null;
    });
  }

  /** @returns {import('./execution-types.mjs').RunSnapshot[]} */
  listRuns() {
    return this.#db(() => this.#store.all('SELECT * FROM runs ORDER BY created_at DESC, rowid DESC').map(toSnapshot));
  }

  /** @param {string} id @returns {import('./execution-types.mjs').RunEvent[]} */
  events(id, after = 0) {
    if (!Number.isInteger(after) || after < 0) throw new RuntimeError('INVALID_ARGUMENT', 'after must be a nonnegative integer.');
    return this.#db(() => {
      this.#requireRow(id);
      return this.#store.all('SELECT * FROM events WHERE run_id=? AND sequence>? ORDER BY sequence', id, after)
        .map(row => ({ ...JSON.parse(row.data), sequence: row.sequence, runId: row.run_id, type: row.type, at: row.at }));
    });
  }

  /** @param {import('./execution-types.mjs').FixtureRequest} options @returns {Promise<import('./execution-types.mjs').AcceptedRun>} */
  async startFixture(options = {}) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new RuntimeError('INVALID_ARGUMENT', 'startFixture options must be an object.');
    }
    const { workspace, commandId, mode = 'complete', durationMs = 250, scope = 'trusted-workspace',
      roomId, participantId, ...rest } = options;
    if (this.#closing || this.#closed) throw new RuntimeError('RUNTIME_CLOSED', 'The runtime is closed.');
    const restKeys = Object.keys(rest);
    if (restKeys.some(key => SANDBOX_KEYS.includes(key))) {
      throw new RuntimeError('SANDBOX_UNSUPPORTED', 'Sandbox, network and isolation enforcement are not supported by the local fixture runtime.');
    }
    if (restKeys.length) throw new RuntimeError('INVALID_ARGUMENT', `Unsupported options: ${restKeys.join(', ')}.`);
    if (typeof scope !== 'string') throw new RuntimeError('INVALID_ARGUMENT', 'scope must be a string.');
    if (scope !== FIXTURE_CAPABILITY.scope) {
      if (/sandbox|isolat|network/i.test(scope)) {
        throw new RuntimeError('SANDBOX_UNSUPPORTED', 'Sandbox, network and isolation scopes are not supported.');
      }
      throw new RuntimeError('SCOPE_DENIED', `Scope is not permitted; only ${FIXTURE_CAPABILITY.scope} is available.`);
    }
    if (!MODES.includes(mode)) throw new RuntimeError('INVALID_ARGUMENT', `mode must be one of ${MODES.join(', ')}.`);
    if (!Number.isInteger(durationMs) || durationMs < 0 || durationMs > MAX_DURATION_MS) {
      throw new RuntimeError('INVALID_ARGUMENT', `durationMs must be an integer from 0 to ${MAX_DURATION_MS}.`);
    }
    for (const [name, value] of [['commandId', commandId], ['roomId', roomId], ['participantId', participantId]]) {
      if (value !== undefined && (typeof value !== 'string' || !UUID.test(value))) {
        throw new RuntimeError('INVALID_ARGUMENT', `${name} must be a UUID.`);
      }
    }
    const target = this.#resolveWorkspace(workspace);
    const payloadHash = hash({ kind: 'startFixture', workspaceKey: target.key, mode, durationMs, scope,
      roomId: roomId ?? null, participantId: participantId ?? null });
    return this.#enqueue(target, { kind: 'startFixture', commandId, mode, durationMs, scope, roomId, participantId, payloadHash });
  }

  /** @param {import('./execution-types.mjs').CodexRequest} options @returns {Promise<import('./execution-types.mjs').AcceptedRun>} */
  async startCodex(options = {}) {
    return this.#startCodex(options);
  }

  // Host adapter only. Room requests cannot choose a file-change target or profile.
  async startRoomCodex({projectId,taskId,commandId,roomId,participantId,prompt,executable,model},
    messageDigest, withGrant) {
    if (typeof messageDigest!=='string' || !/^[0-9a-f]{64}$/.test(messageDigest) ||
        typeof withGrant!=='function' || ![taskId,commandId,roomId,participantId].every(
          id=>typeof id==='string' && UUID.test(id))) {
      throw new RuntimeError('SCOPE_DENIED','Invalid room execution request.');
    }
    return this.#startCodex({projectId,taskId,commandId,roomId,participantId,prompt,
      executable,model,profile:'cli'}, {messageDigest,withGrant});
  }

  async #startCodex({ projectId, taskId, keepSession=false, resumeRun, prompt, executable, model, commandId, profile, fileChangeWorkspaceId, roomId, participantId }, room) {
    if (this.#closing || this.#closed) throw new RuntimeError('RUNTIME_CLOSED', 'The runtime is closed.');
    if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 16384) {
      throw new RuntimeError('INVALID_ARGUMENT', 'The Codex prompt must contain 1 to 16384 UTF-8 bytes.');
    }
    if (commandId !== undefined && (typeof commandId !== 'string' || !UUID.test(commandId))) {
      throw new RuntimeError('INVALID_ARGUMENT', 'commandId must be a UUID.');
    }
    if (executable !== undefined && (typeof executable !== 'string' || !path.isAbsolute(executable) || executable.includes('\0'))) {
      throw new RuntimeError('INVALID_ARGUMENT', 'Use an absolute path to the native Codex executable.');
    }
    if (profile !== undefined && !['cli', 'desktop'].includes(profile)) {
      throw new RuntimeError('INVALID_ARGUMENT', 'Invalid Organis Codex profile.');
    }
    if (model !== undefined && !isAgentModelId(model)) {
      throw new RuntimeError('INVALID_ARGUMENT', 'Use a valid Codex model ID.');
    }
    const durable=keepSession || resumeRun!==undefined;
    if (typeof keepSession!=='boolean' || (resumeRun!==undefined &&
        (keepSession || typeof resumeRun!=='string' || !UUID.test(resumeRun))) ||
        (durable && (!taskId || profile!=='cli' || room || roomId || fileChangeWorkspaceId!==undefined))) {
      throw new RuntimeError('INVALID_ARGUMENT','Use --task-id and either --keep-session or --resume-run with a local CLI task.');
    }
    const target = await this.#codexWorkspace(projectId, taskId);
    const fileChange = fileChangeWorkspaceId !== undefined;
    if (fileChange && target.fileId !== fileChangeWorkspaceId) {
      throw new RuntimeError('SCOPE_DENIED', 'The project changed. Select the file again.');
    }
    const payloadHash = hash({ kind: 'startCodex', ...(durable ? {keepSession,resumeRun} : {}), ...(room ? {messageDigest:room.messageDigest} : {}), ...(target.binding ? {binding:target.binding} : {}), projectId, fileId: target.fileId, prompt, executable: executable ?? null, profile,
      ...(model === undefined ? {} : { model }), ...(fileChange ? { fileChange } : {}), ...(roomId ? { roomId, participantId } : {}) });
    const enqueue = () => this.#enqueue(target, { kind: 'startCodex', messageDigest:room?.messageDigest, commandId, roomId, participantId, mode: CODEX_MODE, durationMs: CODEX_DURATION_MS, scope: 'read-only',
      payloadHash, codex: { ...(durable ? {session:{binding:target.binding,resumeRun}} : {}), projectId, executable, model, prompt, profile, fileId: target.fileId, fileChange } });
    return room ? room.withGrant(target.binding,enqueue) : enqueue();
  }

  async inspectCodexFileChangeTarget(projectId, target) {
    const workspace = await this.#codexWorkspace(projectId);
    return { workspace, file: inspectFile(workspace.canonical, target) };
  }

  async startCodexFileChange({ projectId, target, instructions, executable, model, signal, expected, commandId, roomId, participantId }) {
    const { workspace: { canonical, fileId }, file } = await this.inspectCodexFileChangeTarget(projectId, target);
    signal.throwIfAborted();
    if (expected && (expected.workspace.fileId !== fileId || expected.file.identity !== file.identity || expected.file.text !== file.text)) {
      throw new RuntimeError('SCOPE_DENIED', 'The selected file changed. Start a new collaboration with the current file.');
    }
    const { run, duplicate } = await this.startCodex({
      projectId, prompt: fileChangePrompt(instructions, file), executable, model, profile: 'desktop', fileChangeWorkspaceId: fileId,
      commandId, roomId, participantId
    });
    if (duplicate) throw new RuntimeError('COMMAND_CONFLICT', 'A file change was already requested for this attempt.');
    this.#fileChanges.set(run.id, { projectId, file, workspace: canonical, workspaceId: fileId });
    return run;
  }

  discardCodexFileChange(runId) {
    this.#fileChanges.delete(runId);
  }

  /** @param {string} runId @returns {import('./execution-types.mjs').FileChange} */
  previewCodexFileChange(runId) {
    const proposal = this.#fileChanges.get(runId);
    if (!proposal) throw new RuntimeError('SCOPE_DENIED', 'This proposal is no longer available.');
    const { file, workspace } = proposal;
    return this.#db(() => {
      const run = this.#requireRow(runId);
      if (run.owner_id !== this.ownerId || run.mode !== CODEX_MODE || run.state !== 'completed'
          || run.ownership_retained || run.workspace !== workspace) {
        throw new RuntimeError('SCOPE_DENIED',
          `Codex did not complete the proposal${run.error_code ? ` (${run.error_code})` : ''}.`);
      }
      const answer = this.#store.get("SELECT data FROM events WHERE run_id=? AND type='codex_answer'", runId);
      return { target: file.target, original: file.text, replacement: parseFileChange(answer && JSON.parse(answer.data).text, file.text) };
    });
  }

  async applyCodexFileChange(runId, { signal, beforeApply = undefined }) {
    const { replacement } = this.previewCodexFileChange(runId);
    const proposal = this.#fileChanges.get(runId);
    this.#fileChanges.delete(runId);
    const workspace = await this.#codexWorkspace(proposal.projectId);
    signal.throwIfAborted();
    if (this.#closing || workspace.canonical !== proposal.workspace || workspace.fileId !== proposal.workspaceId) {
      throw new RuntimeError('SCOPE_DENIED', 'The project changed. Ask Codex for a new proposal.');
    }
    // A native confirmation can expire during asynchronous workspace resolution.
    beforeApply?.();
    signal.throwIfAborted();
    // Record authorization before the filesystem operation. This event does not assert that the write succeeded.
    this.#db(() => this.#store.tx(() => this.#store.addEvent(runId, 'codex_file_change_authorized', {})));
    this.#db(() => this.#store.tx(() => {
      if (this.#store.get('SELECT 1 FROM workspaces WHERE (key=? OR file_id=?) AND busy_run_id IS NOT NULL',
        workspace.key, workspace.fileId)) throw new RuntimeError('WORKSPACE_BUSY', 'Another run holds this workspace.');
      replaceFile(workspace.canonical, proposal.file, replacement, () => {
        if (this.#resolveWorkspace(workspace.canonical).fileId !== workspace.fileId) {
          throw new RuntimeError('SCOPE_DENIED', 'The project directory changed.');
        }
      });
    }));
  }

  async #codexWorkspace(projectId, taskId) {
    const { ProjectRegistry } = await import('./projects.mjs');
    const registry = new ProjectRegistry(this.#stateDir);
    let registration;
    let binding;
    try {
      registration = await registry.codexTarget(projectId);
      if (taskId !== undefined) binding = await registry.executionBinding(projectId,taskId,registration.fileId);
    } finally { registry.close(); }
    const target = this.#resolveWorkspace(registration.workspace);
    if (target.fileId !== registration.fileId) throw new RuntimeError('INVALID_WORKSPACE', 'The project registration changed.');
    return binding ? {...target,binding} : target;
  }

  #enqueue({ canonical, key, fileId, binding }, { kind, commandId, mode, durationMs, scope, roomId, participantId, payloadHash, codex, messageDigest }) {
    if (this.#closing || this.#closed) throw new RuntimeError('RUNTIME_CLOSED', 'The runtime is closed.');
    const ids = {
      runId: randomUUID(), taskId: binding?.taskId ?? randomUUID(), attemptId: randomUUID(), commandId: commandId ?? randomUUID(),
      roomId: roomId ?? randomUUID(), participantId: participantId ?? randomUUID()
    };
    const result = this.#db(() => this.#store.tx(() => {
      const store = this.#store;
      const existing = store.get('SELECT * FROM commands WHERE command_id=?', ids.commandId);
      if (existing) {
        if (existing.kind === kind && existing.payload_hash === payloadHash && existing.run_id) {
          return { duplicate: true, run: toSnapshot(this.#requireRow(existing.run_id)) };
        }
        throw new RuntimeError('COMMAND_CONFLICT', 'commandId was already used for a different command.');
      }
      if (codex?.session) {
        const {resumeRun}=codex.session;
        store.db.exec(`CREATE TABLE IF NOT EXISTS codex_local_session(
          run TEXT PRIMARY KEY REFERENCES runs(id), accountCheck TEXT NOT NULL
        ) STRICT`);
        codex.session.runId=ids.runId;
        if (resumeRun) {
          // Resolve a local run, never a caller-supplied provider thread ID.
          const prior=savedRunLookup(store.db,true)?.get(resumeRun,binding.taskId);
          const original=JSON.parse(prior?.binding ?? 'null');
          if (!prior || !Object.keys(binding).every(k=>binding[k]===original?.[k])) {
            throw new RuntimeError('INVALID_ARGUMENT','Select the latest completed saved run in this checkout.');
          }
          codex.session.previous={threadId:prior.threadId,turnId:prior.turnId,accountCheck:prior.accountCheck};
        }
      }
      const busy = store.all('SELECT * FROM workspaces WHERE key=? OR file_id=?', key, fileId)
        .find(row => row.busy_run_id);
      if (busy) throw new RuntimeError('WORKSPACE_BUSY', 'Another run holds this workspace.');
      const stamp = now();
      if (!this.#ownerRegistered) {
        store.run('INSERT OR REPLACE INTO owners(id,pid,hostname,started_at,heartbeat_at,closed_at) VALUES(?,?,?,?,?,NULL)',
          this.ownerId, process.pid, os.hostname(), stamp, Date.now());
      }
      store.run('INSERT INTO runs(id,task_id,attempt_id,room_id,participant_id,command_id,workspace_key,workspace,mode,'
        + 'duration_ms,scope,state,approval_state,owner_id,coordinator_pid,ownership_retained,created_at,updated_at) '
        + "VALUES(?,?,?,?,?,?,?,?,?,?,?,'queued','not_required',?,?,0,?,?)",
        ids.runId, ids.taskId, ids.attemptId, ids.roomId, ids.participantId, ids.commandId, key, canonical, mode,
        durationMs, scope, this.ownerId, process.pid, stamp, stamp);
      store.run('INSERT INTO commands(command_id,kind,payload_hash,run_id,created_at) VALUES(?,?,?,?,?)',
        ids.commandId, kind, payloadHash, ids.runId, stamp);
      store.run('DELETE FROM workspaces WHERE key=? OR file_id=?', key, fileId);
      store.run('INSERT INTO workspaces(key,file_id,path,busy_run_id) VALUES(?,?,?,?)', key, fileId, canonical, ids.runId);
      store.addEvent(ids.runId, 'run_created', { mode, durationMs, scope,
        ...(messageDigest ? {messageDigest} : {}), ...(binding ? {binding} : {}) });
      return { duplicate: false, run: this.#snapshot(ids.runId) };
    }));
    if (result.duplicate) return result;
    this.#ownerRegistered = true;
    this.#startTimer();
    const local = this.#newLocal(ids.runId, canonical, mode, durationMs);
    local.codex = codex;
    this.#locals.set(ids.runId, local);
    this.#timer.ref();
    setImmediate(() => this.#launch(local));
    return result;
  }

  async wait(id, { timeoutMs } = {}) {
    if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !(timeoutMs >= 0))) {
      throw new RuntimeError('INVALID_ARGUMENT', 'timeoutMs must be a nonnegative number.');
    }
    const row = this.#db(() => this.#requireRow(id));
    if (TERMINAL_STATES.includes(row.state)) return toSnapshot(row);
    const local = this.#locals.get(id);
    if (local) {
      if (timeoutMs === undefined) return local.promise;
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new RuntimeError('WAIT_TIMEOUT', 'Timed out waiting for the run.')), timeoutMs);
      });
      try { return await Promise.race([local.promise, timeout]); } finally { clearTimeout(timer); }
    }
    const deadline = Date.now() + (timeoutMs ?? 60000);
    for (;;) {
      const snapshot = this.getRun(id);
      if (TERMINAL_STATES.includes(snapshot.state)) return snapshot;
      if (Date.now() >= deadline) throw new RuntimeError('WAIT_TIMEOUT', 'Timed out waiting for the run.');
      await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
    }
  }

  /** @param {string} id @param {{commandId?: string}} [options] @returns {Promise<import('./execution-types.mjs').RunSnapshot>} */
  async cancel(id, { commandId } = {}) {
    return this.#requestCancel(id, commandId);
  }

  /** @param {string} id @returns {import('./execution-types.mjs').PendingApproval | null} */
  pendingApproval(id) {
    return this.#db(() => {
      const row = this.#store.get(
        "SELECT events.data FROM events JOIN runs ON runs.id=events.run_id WHERE runs.id=? AND runs.mode=? "
        + "AND runs.state='awaiting_approval' AND runs.approval_state='pending' AND events.type='approval_requested' "
        + "ORDER BY events.sequence DESC LIMIT 1", id, CODEX_MODE);
      if (!row) return null;
      const request = JSON.parse(row.data);
      const local = this.#locals.get(id);
      const preview = local?.approvalId === request.approvalId ? local.approvalPreview : undefined;
      return { ...request, preview: preview ?? null };
    });
  }

  denyApproval(id, approvalId) {
    if (typeof approvalId !== 'string' || !UUID.test(approvalId)) {
      throw new RuntimeError('INVALID_ARGUMENT', 'approvalId must be a UUID.');
    }
    return this.#db(() => this.#store.tx(() => {
      const row = this.#requireRow(id);
      if (row.mode !== CODEX_MODE || row.state !== 'awaiting_approval' || row.approval_state !== 'pending'
          || this.#latestApproval(id)?.approvalId !== approvalId) {
        throw new RuntimeError('APPROVAL_NOT_PENDING', 'This approval is no longer pending for the run.');
      }
      assertTransition(row.state, 'running');
      this.#store.run("UPDATE runs SET state='running', approval_state='rejected', updated_at=? WHERE id=?", now(), id);
      this.#store.addEvent(id, 'approval_denied', { approvalId });
      return this.#snapshot(id);
    }));
  }

  /** @returns {import('./execution-types.mjs').RunSnapshot[]} */
  reconcile() {
    this.#assertOpen();
    const rows = this.#db(() => this.#store.all(
      `SELECT id FROM runs WHERE (state IN (${LIVE_SQL}) AND owner_id IS NOT ?) OR (state='interrupted' AND ownership_retained=1)`,
      this.ownerId));
    const changed = [];
    for (const { id } of rows) {
      const snapshot = this.#db(() => this.#store.tx(() => this.#reconcileRun(id)));
      if (snapshot) changed.push(snapshot);
    }
    return changed;
  }

  close() {
    if (!this.#closePromise) this.#closePromise = this.#close();
    return this.#closePromise;
  }

  // ---- internals ----

  #latestApproval(id) {
    const row = this.#store.get(
      "SELECT data FROM events WHERE run_id=? AND type='approval_requested' ORDER BY sequence DESC LIMIT 1", id);
    return row ? JSON.parse(row.data) : null;
  }

  // Run invalidation and the transition that caused it share one transaction.
  #invalidateApproval(row, reason) {
    if (row.approval_state !== 'pending') return;
    this.#store.run("UPDATE runs SET approval_state='not_required' WHERE id=?", row.id);
    this.#store.addEvent(row.id, 'approval_invalidated', { approvalId: this.#latestApproval(row.id)?.approvalId, reason });
  }

  #resolveWorkspace(workspace) {
    const invalid = message => new RuntimeError('INVALID_WORKSPACE', message);
    if (typeof workspace !== 'string' || !workspace.trim() || !path.isAbsolute(workspace)) {
      throw invalid('workspace must be an absolute directory path.');
    }
    let stat;
    try { stat = fs.statSync(workspace); } catch { throw invalid('workspace does not exist.'); }
    if (!stat.isDirectory()) throw invalid('workspace is not a directory.');
    let canonical;
    let fileId;
    try {
      canonical = fs.realpathSync.native(workspace);
      const real = fs.statSync(canonical, { bigint: true });
      fileId = `${real.dev}:${real.ino}`;
    } catch { throw invalid('workspace could not be resolved.'); }
    const denied = () => new RuntimeError('SCOPE_DENIED', 'workspace is outside the permitted scope.');
    if (path.dirname(canonical) === canonical) throw denied();
    const home = realOrNull(os.homedir());
    if (home && fold(home) === fold(canonical)) throw denied();
    if (insideOrEqual(this.#stateDirReal, canonical) || insideOrEqual(canonical, this.#stateDirReal)) throw denied();
    return { canonical, key: fold(canonical), fileId };
  }

  #startTimer() {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.#tick(), TICK_MS);
    this.#timer.unref();
  }

  #newLocal(id, cwd, mode, durationMs) {
    const local = { id, cwd, mode, durationMs, child: null, exited: null, exitInfo: null, disconnected: null,
      grandchildPid: null, result: null, cancelPromise: null, nextCancelAt: 0, done: false, persistenceFailed: false };
    local.promise = new Promise((resolve, reject) => { local.resolve = resolve; local.reject = reject; });
    local.promise.catch(() => {});
    return local;
  }

  #settle(local) {
    if (local.done) return;
    local.done = true;
    this.#locals.delete(local.id);
    if (!this.#locals.size) this.#timer?.unref();
    try { local.resolve(this.#snapshot(local.id)); } catch (error) { local.reject(persistenceError(error)); }
  }

  #persistenceFailure(local, error) {
    if (local.done || local.persistenceFailed) return;
    local.persistenceFailed = true;
    this.#pendingInterrupt.set(local.id, Date.now());
    local.reject(new RuntimeError('PERSISTENCE_FAILED', 'Run state could not be persisted; the run was not marked completed.', { cause: error }));
    if (local.child && !local.exitInfo) {
      killOwnedTree({ child: local.child, grandchildPid: local.grandchildPid }).catch(() => {});
    }
  }

  #retryPending() {
    for (const [id, failedAt] of [...this.#pendingInterrupt]) {
      const local = this.#locals.get(id);
      const dead = !local?.unsafe && (!local?.child?.pid
        || (Boolean(local.exitInfo) && local.ready && !pidAlive(local.grandchildPid) && (!local.codex || local.result?.processClosed)));
      if (!dead && Date.now() - failedAt < 10000) continue;
      try {
        this.#store.tx(() => {
          const row = this.#runRow(id);
          const stamp = now();
          const result = this.#store.run(
            `UPDATE runs SET state='interrupted', error_code='PERSISTENCE_FAILED', ended_at=?, updated_at=?, ownership_retained=? `
            + `WHERE id=? AND owner_id=? AND state IN (${LIVE_SQL})`,
            stamp, stamp, dead ? 0 : 1, id, this.ownerId);
          if (result.changes) {
            this.#invalidateApproval(row, 'persistence_failed');
            if (dead) this.#store.run('UPDATE workspaces SET busy_run_id=NULL WHERE busy_run_id=?', id);
            this.#store.addEvent(id, 'interrupted', { reason: 'persistence_failed' });
            if (!dead) this.#store.addEvent(id, 'ownership_retained', { processPid: local?.child?.pid ?? null, grandchildPid: local?.grandchildPid ?? null });
          }
        });
        this.#pendingInterrupt.delete(id);
        if (local) { local.done = true; this.#locals.delete(id); }
        if (!this.#locals.size) this.#timer?.unref();
      } catch { /* retry on the next tick */ }
    }
  }

  #tick() {
    if (this.#closed) return;
    if (Date.now() - this.#lastHeartbeat >= this.#heartbeatMs) {
      this.#lastHeartbeat = Date.now();
      try { this.#store.run('UPDATE owners SET heartbeat_at=? WHERE id=?', Date.now(), this.ownerId); } catch { /* visible through stale heartbeat */ }
    }
    for (const local of [...this.#locals.values()]) {
      if (local.done || local.persistenceFailed || local.cancelPromise || Date.now() < local.nextCancelAt) continue;
      try {
        const row = this.#runRow(local.id);
        if (row?.state === 'cancelling') this.#cancelLocal(local);
        else if (local.approvalId && row?.state === 'running' && row.approval_state === 'rejected') {
          // The denial was committed by a client. Only the owner can deliver it.
          const approvalId = local.approvalId;
          local.approvalId = null;
          local.approvalPreview = undefined;
          const failed = () => this.#guard(local, () => {
            this.#store.tx(() => this.#store.addEvent(local.id, 'approval_denial_delivery_failed', { approvalId }));
            // Signal the worker through its disconnect handler and reconcile its
            // termination. A lost transport never replays the decision.
            if (local.child.connected) local.child.disconnect();
          });
          if (local.child.connected) {
            local.child.send({ type: 'deny-approval', approvalId }, error => { if (error) failed(); });
          } else failed();
        }
      } catch { /* retry on the next tick */ }
    }
    this.#retryPending();
    // Re-check retained ownership (this owner's unverified exits and recovered runs) so a long-lived
    // host releases a workspace once the recorded processes are gone. Never kills anything.
    if (Date.now() - this.#lastRetainedCheck >= 2000) {
      this.#lastRetainedCheck = Date.now();
      try {
        for (const { id } of this.#store.all('SELECT id FROM runs WHERE ownership_retained=1')) {
          this.#store.tx(() => this.#reconcileRun(id));
        }
      } catch { /* retry on the next check */ }
    }
  }

  #launch(local) {
    if (local.done || local.persistenceFailed || this.#closed) return;
    try {
      const row = this.#runRow(local.id);
      if (row?.state === 'cancelling') { this.#cancelLocal(local); return; }
      if (row?.state !== 'queued') { this.#settle(local); return; }
      // A crash before process identity is recorded must not look like a free lease.
      this.#store.tx(() => this.#store.addEvent(local.id, 'launch_requested'));
    } catch (error) { this.#persistenceFailure(local, error); return; }
    const env = local.codex ? { ...codexEnvironment() } : { ORGANIS_FIXTURE: '1' };
    if (process.platform === 'win32') {
      const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
      if (systemRoot !== undefined) env.SystemRoot = systemRoot;
    }
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
    let child;
    try {
      const args = local.codex ? [codexPath] : [fixturePath, '--role', 'child', '--mode', local.mode, '--duration', String(local.durationMs)];
      child = spawn(process.execPath, args, {
        cwd: local.cwd, shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env,
        detached: true
      });
    } catch { child = null; }
    if (!child) { this.#terminate(local, ['queued'], 'failed', 'SPAWN_FAILED', null); return; }
    local.child = child;
    local.exited = new Promise(resolve => { child.once('exit', (code, signal) => resolve({ code, signal })); });
    local.disconnected = new Promise(resolve => { child.once('disconnect', resolve); });
    child.once('error', () => {
      if (local.spawned) return;
      local.child = null;
      this.#terminate(local, ['queued'], 'failed', 'SPAWN_FAILED', null);
    });
    child.once('spawn', () => this.#guard(local, () => this.#onSpawn(local)));
    child.on('message', message => this.#guard(local, () => this.#onMessage(local, message)));
    child.once('exit', (code, signal) => {
      local.exitInfo = { code, signal };
      if (local.cancelPromise || local.done || local.persistenceFailed) return;
      this.#afterExit(local).catch(error => this.#persistenceFailure(local, error));
    });
  }

  #guard(local, fn) {
    if (local.done || local.persistenceFailed) return;
    try { fn(); } catch (error) { this.#persistenceFailure(local, error); }
  }

  #onSpawn(local) {
    local.spawned = true;
    const pid = local.child.pid;
    const changed = this.#store.tx(() => {
      const stamp = now();
      const result = this.#store.run(
        "UPDATE runs SET state='running', process_pid=?, started_at=?, updated_at=? WHERE id=? AND owner_id=? AND state='queued'",
        pid, stamp, stamp, local.id, this.ownerId);
      if (result.changes) this.#store.addEvent(local.id, 'process_started', { pid });
      else this.#store.run("UPDATE runs SET process_pid=? WHERE id=? AND owner_id=? AND state='cancelling'", pid, local.id, this.ownerId);
      return result.changes;
    });
    if (changed) {
      if (local.codex) local.child.send({
        type: 'start', ...local.codex, durationMs: local.durationMs, stateDir: this.#stateDir
      }, () => {});
      return;
    }
    if (this.#runRow(local.id)?.state === 'cancelling') this.#cancelLocal(local);
    else killOwnedTree({ child: local.child, grandchildPid: local.grandchildPid }).catch(() => {});
  }

  #onMessage(local, message) {
    if (!message || typeof message !== 'object') return;
    if (local.codex) { this.#onCodexMessage(local, message); return; }
    if (message.type === 'ready' && !local.ready) {
      local.ready = true;
      const pid = Number.isInteger(message.pid) ? message.pid : null;
      const grandchildPid = Number.isInteger(message.grandchildPid) && message.grandchildPid > 0 ? message.grandchildPid : null;
      const envKeys = Array.isArray(message.envKeys)
        ? message.envKeys.filter(key => typeof key === 'string').slice(0, 256).map(key => key.slice(0, 128)) : [];
      local.grandchildPid = grandchildPid;
      this.#store.tx(() => {
        const result = this.#store.run(
          `UPDATE runs SET grandchild_pid=?, updated_at=? WHERE id=? AND owner_id=? AND state IN ('running','cancelling')`,
          grandchildPid, now(), local.id, this.ownerId);
        if (result.changes) this.#store.addEvent(local.id, 'fixture_ready', {
          pid, grandchildPid, envKeys, cwd: typeof message.cwd === 'string' ? message.cwd : null
        });
      });
      // ESM startup can precede the fixture's IPC listener; repeat a queued cancel
      // once readiness proves the cooperative listener is installed.
      if (this.#runRow(local.id)?.state === 'cancelling' && local.child.connected) {
        local.child.send({ type: 'cancel' }, () => {});
      }
    } else if (message.type === 'result' && typeof message.ok === 'boolean') {
      local.result = { ok: message.ok, code: RESULT_CODES.has(message.code) ? message.code : undefined };
    }
  }

  #onCodexMessage(local, message) {
    if (message.type === 'ready' && !local.ready) {
      local.grandchildPid = message.grandchildPid ?? null;
      this.#store.tx(() => {
        this.#store.run('UPDATE runs SET grandchild_pid=?, updated_at=? WHERE id=? AND owner_id=?',
          local.grandchildPid, now(), local.id, this.ownerId);
        this.#store.addEvent(local.id, 'codex_process_ready', {});
      });
      local.ready = true;
      const type = this.#runRow(local.id)?.state === 'running' ? 'launch-confirmed' : 'cancel';
      if (local.child.connected) local.child.send({ type }, () => {});
    } else if (message.type === 'turn') {
      const { threadId, turnId, version } = message;
      this.#store.tx(() => {
        if (local.codex.session) this.#store.run('INSERT INTO codex_local_session VALUES(?,?)',local.id,message.accountCheck);
        this.#store.addEvent(local.id, 'codex_turn_started', { threadId, turnId, version,
          ...(local.codex.session ? {savedLocally:true} : {}) });
      });
      local.turnId=turnId;
    } else if (message.type === 'steer-accepted') {
      if (!local.steering || message.steerId!==local.steering || message.turnId!==local.turnId) return;
      this.#store.tx(()=>this.#store.addEvent(local.id,'steer_accepted',{steerId:local.steering}));
      local.steering=null;
    } else if (message.type === 'approval') {
      const { approvalId, method } = message;
      if (typeof approvalId !== 'string' || !UUID.test(approvalId) || !isCodexApprovalMethod(method)) {
        throw new Error('Unexpected approval message from the local worker.');
      }
      const queued = this.#store.tx(() => {
        const result = this.#store.run(
          "UPDATE runs SET state='awaiting_approval', approval_state='pending', updated_at=? WHERE id=? AND owner_id=? AND state='running'",
          now(), local.id, this.ownerId);
        if (result.changes) this.#store.addEvent(local.id, 'approval_requested', { approvalId, method });
        return Boolean(result.changes);
      });
      if (queued) {
        local.approvalId = approvalId;
        local.approvalPreview = message.preview;
      }
    } else if (message.type === 'unsafe') {
      local.unsafe = true;
      this.#store.tx(() => this.#store.addEvent(local.id, 'codex_containment_unverified'));
    } else if (message.type === 'result') {
      local.result = {
        ok: message.ok === true,
        code: CODEX_CODES.has(message.code) ? message.code : 'CODEX_RUN_FAILED',
        answer: typeof message.answer === 'string' ? message.answer.slice(0, 32768) : null,
        interruptUnconfirmed: message.interruptUnconfirmed === true,
        processClosed: message.processClosed === true
      };
      local.unsafe ||= message.unexpectedTool === true;
      if (!local.unsafe && local.result.processClosed) {
        this.#store.tx(() => this.#store.addEvent(local.id, 'codex_process_closed'));
      }
    }
  }

  async #afterExit(local) {
    await Promise.race([local.disconnected, bound(2000)]);
    const target = { exited: local.exited, grandchildPid: () => local.grandchildPid, ready: () => Boolean(local.ready) };
    let dead = await waitForOwnedExit(target, 3000);
    if (!dead) {
      await killOwnedTree({ child: local.child, grandchildPid: local.grandchildPid });
      dead = await waitForOwnedExit(target, 3000);
    }
    if (local.cancelPromise || local.done || local.persistenceFailed) return;
    const { code, signal } = local.exitInfo;
    if (!dead || local.unsafe || (local.codex && !local.result?.processClosed)) {
      this.#terminate(local, ['running', 'awaiting_approval'], 'interrupted', 'TERMINATION_UNVERIFIED', code, true);
      return;
    }
    const ok = code === 0 && signal === null && local.result?.ok === true && this.#runRow(local.id)?.state === 'running';
    this.#terminate(local, ['running', 'awaiting_approval'], ok ? 'completed' : 'failed',
      ok ? null : (local.result?.code || (local.codex ? 'CODEX_RUN_FAILED' : 'FIXTURE_FAILED')), code);
  }

  // Terminal transition for a run this owner executes. Never reports completed unless the tx commits.
  #terminate(local, fromStates, state, errorCode, exitCode, retainOwnership = false) {
    if (local.done || local.persistenceFailed) return;
    let changed;
    try {
      changed = this.#store.tx(() => {
        const row = this.#runRow(local.id);
        const stamp = now();
        const from = fromStates.map(item => `'${item}'`).join(',');
        const result = this.#store.run(
          `UPDATE runs SET state=?, error_code=?, exit_code=?, ended_at=?, updated_at=?, ownership_retained=? WHERE id=? AND owner_id=? AND state IN (${from})`,
          state, errorCode, exitCode ?? null, stamp, stamp, retainOwnership ? 1 : 0, local.id, this.ownerId);
        if (!result.changes) return false;
        this.#invalidateApproval(row, 'run_ended');
        if (!retainOwnership) this.#store.run('UPDATE workspaces SET busy_run_id=NULL WHERE busy_run_id=?', local.id);
        else this.#store.addEvent(local.id, 'ownership_retained', { reason: 'termination_unverified' });
        if (state === 'completed' && local.codex && local.result.answer) {
          this.#store.addEvent(local.id, 'codex_answer', { text: local.result.answer });
        }
        this.#store.addEvent(local.id, state, { exitCode: exitCode ?? null, errorCode });
        return true;
      });
    } catch (error) { this.#persistenceFailure(local, error); return; }
    if (changed) { this.#settle(local); return; }
    try {
      const current = this.#runRow(local.id);
      if (current?.state === 'cancelling') this.#cancelLocal(local);
      else this.#settle(local);
    } catch (error) { this.#persistenceFailure(local, error); }
  }

  #cancelLocal(local) {
    if (local.cancelPromise || local.done || local.persistenceFailed) return local.cancelPromise ?? Promise.resolve();
    local.cancelPromise = this.#doCancel(local)
      .catch(error => this.#persistenceFailure(local, error))
      .finally(() => { local.cancelPromise = null; });
    return local.cancelPromise;
  }

  async #doCancel(local) {
    if (!local.child) {
      this.#store.tx(() => {
        const stamp = now();
        const result = this.#store.run(
          "UPDATE runs SET state='cancelled', error_code=NULL, ownership_retained=0, ended_at=?, updated_at=? WHERE id=? AND owner_id=? AND state='cancelling'",
          stamp, stamp, local.id, this.ownerId);
        if (!result.changes) return;
        this.#store.run('UPDATE workspaces SET busy_run_id=NULL WHERE busy_run_id=?', local.id);
        this.#store.addEvent(local.id, 'cancelled', { exitCode: null });
      });
      this.#settle(local);
      return;
    }
    try {
      if (local.child.connected) local.child.send({ type: 'cancel' }, () => {});
    } catch { /* channel already closed */ }
    const target = { exited: local.exited, grandchildPid: () => local.grandchildPid, ready: () => Boolean(local.ready) };
    const startupDeadline = Date.now() + 10000;
    while (!local.ready && !local.exitInfo && Date.now() < startupDeadline) await sleep(50);
    let dead = await waitForOwnedExit(target, local.codex ? 6000 : 1500);
    if (!dead) {
      await killOwnedTree({ child: local.child, grandchildPid: local.grandchildPid });
      dead = await waitForOwnedExit(target, 5000);
    }
    if (dead) {
      await Promise.race([local.disconnected, bound(2000)]);
      const exitCode = (await local.exited).code ?? null;
      if (local.codex && (local.unsafe || !local.result?.processClosed || local.result.interruptUnconfirmed)) {
        this.#terminate(local, ['cancelling'], 'interrupted', 'CANCEL_UNVERIFIED', exitCode,
          Boolean(local.unsafe || !local.result?.processClosed));
        return;
      }
      this.#store.tx(() => {
        const row = this.#runRow(local.id);
        const stamp = now();
        const result = this.#store.run(
          "UPDATE runs SET state='cancelled', error_code=NULL, ownership_retained=0, exit_code=?, ended_at=?, updated_at=? WHERE id=? AND owner_id=? AND state='cancelling'",
          exitCode, stamp, stamp, local.id, this.ownerId);
        if (!result.changes) return;
        this.#invalidateApproval(row, 'run_cancelled');
        this.#store.run('UPDATE workspaces SET busy_run_id=NULL WHERE busy_run_id=?', local.id);
        this.#store.addEvent(local.id, 'cancelled', { exitCode });
      });
      this.#settle(local);
      return;
    }
    local.nextCancelAt = Date.now() + 2000;
    this.#store.tx(() => {
      const result = this.#store.run(
        "UPDATE runs SET error_code='CANCEL_UNVERIFIED', ownership_retained=1, updated_at=? WHERE id=? AND owner_id=? AND state='cancelling' AND (error_code IS NOT 'CANCEL_UNVERIFIED')",
        now(), local.id, this.ownerId);
      if (result.changes) this.#store.addEvent(local.id, 'cancel_unverified', {});
    });
  }

  #requestCancel(id, commandId) {
    if (commandId !== undefined && (typeof commandId !== 'string' || !UUID.test(commandId))) {
      throw new RuntimeError('INVALID_ARGUMENT', 'commandId must be a UUID.');
    }
    const snapshot = this.#db(() => this.#store.tx(() => {
      const row = this.#requireRow(id);
      if (commandId) {
        const payloadHash = hash({ kind: 'cancel', runId: id });
        const existing = this.#store.get('SELECT * FROM commands WHERE command_id=?', commandId);
        if (existing) {
          if (existing.kind !== 'cancel' || existing.payload_hash !== payloadHash) {
            throw new RuntimeError('COMMAND_CONFLICT', 'commandId was already used for a different command.');
          }
        } else {
          this.#store.run('INSERT INTO commands(command_id,kind,payload_hash,run_id,created_at) VALUES(?,?,?,?,?)',
            commandId, 'cancel', payloadHash, id, now());
        }
      }
      if (LIVE_STATES.includes(row.state) && row.state !== 'cancelling') {
        assertTransition(row.state, 'cancelling');
        const stamp = now();
        this.#store.run(
          'UPDATE runs SET state=?, cancel_requested_at=?, updated_at=? WHERE id=?', 'cancelling', stamp, stamp, id);
        this.#invalidateApproval(row, 'run_cancelled');
        this.#store.addEvent(id, 'cancel_requested', { commandId: commandId ?? null });
      }
      return this.#snapshot(id);
    }));
    const local = this.#locals.get(id);
    if (local && snapshot.state === 'cancelling') this.#cancelLocal(local);
    return snapshot;
  }

  #reconcileRun(id) {
    const store = this.#store;
    const row = this.#runRow(id);
    if (!row) return null;
    let changed = false;
    let interruptedNow = false;
    if (LIVE_STATES.includes(row.state)) {
      if (row.owner_id === this.ownerId) return null;
      const owner = store.get('SELECT * FROM owners WHERE id=?', row.owner_id);
      const ownerDead = !owner || owner.closed_at != null || !pidAlive(owner.pid);
      if (!ownerDead) {
        const stale = Date.now() - Number(owner.heartbeat_at ?? 0) > this.#staleAfterMs;
        const suspected = store.get("SELECT 1 AS found FROM events WHERE run_id=? AND type='owner_suspect' LIMIT 1", id);
        if (stale && !suspected) {
          store.addEvent(id, 'owner_suspect', { ownerId: row.owner_id, heartbeatAt: owner.heartbeat_at ?? null });
          return this.#snapshot(id);
        }
        return null;
      }
      assertTransition(row.state, 'interrupted');
      const stamp = now();
      store.run("UPDATE runs SET state='interrupted', error_code='OWNER_LOST', ended_at=?, updated_at=? WHERE id=?", stamp, stamp, id);
      this.#invalidateApproval(row, 'owner_lost');
      store.addEvent(id, 'interrupted', { reason: 'owner_lost' });
      changed = true;
      interruptedNow = true;
    }
    const fresh = this.#runRow(id);
    if (fresh.state === 'interrupted' && fresh.approval_state === 'pending') {
      // An older client can reconcile owner loss without knowing approval events.
      this.#invalidateApproval(fresh, 'owner_lost');
      changed = true;
    }
    if (!interruptedNow && !fresh.ownership_retained) return null;
    const launchRequested = store.get("SELECT 1 FROM events WHERE run_id=? AND type='launch_requested' LIMIT 1", id);
    const readyRecorded = store.get("SELECT 1 FROM events WHERE run_id=? AND type IN ('fixture_ready','codex_process_ready') LIMIT 1", id);
    // A tool may have started a process outside the two recorded handles.
    // Reconcile cannot establish its death by observing those handles alone.
    const uncertainCodex = store.get("SELECT 1 FROM events WHERE run_id=? AND type='codex_containment_unverified' LIMIT 1", id);
    const codexClosed = fresh.mode === CODEX_MODE
      && store.get("SELECT 1 FROM events WHERE run_id=? AND type='codex_process_closed' LIMIT 1", id);
    const unknownTree = Boolean(uncertainCodex || (launchRequested && (!readyRecorded || (fresh.mode === CODEX_MODE && !codexClosed))));
    const processDead = !unknownTree && (!fresh.process_pid || !pidAlive(fresh.process_pid))
      && (!fresh.grandchild_pid || !pidAlive(fresh.grandchild_pid));
    if (processDead) {
      const released = store.run('UPDATE workspaces SET busy_run_id=NULL WHERE busy_run_id=?', id);
      if (fresh.ownership_retained || released.changes) {
        store.run('UPDATE runs SET ownership_retained=0, updated_at=? WHERE id=?', now(), id);
        store.addEvent(id, 'ownership_released', {});
        changed = true;
      }
    } else if (!fresh.ownership_retained) {
      store.run('UPDATE runs SET ownership_retained=1, updated_at=? WHERE id=?', now(), id);
      store.addEvent(id, 'ownership_retained', { processPid: fresh.process_pid, grandchildPid: fresh.grandchild_pid,
        reason: unknownTree ? 'launch_identity_unverified' : 'process_still_present' });
      changed = true;
    }
    return changed ? this.#snapshot(id) : null;
  }

  async #close() {
    this.#closing = true;
    this.#fileChanges.clear();
    const locals = [...this.#locals.values()];
    const work = Promise.allSettled(locals.map(async local => {
      if (local.done) return;
      if (!local.persistenceFailed) {
        try { this.#requestCancel(local.id); } catch { return; }
      }
      await local.promise;
    }));
    await Promise.race([work, bound(CLOSE_BOUND_MS)]);
    if (this.#pendingInterrupt.size) this.#retryPending();
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    if (this.#ownerRegistered) {
      try { this.#store.run('UPDATE owners SET closed_at=? WHERE id=?', now(), this.ownerId); } catch { /* owner stays unclosed */ }
    }
    this.#closed = true;
    this.#store.close();
  }
}
