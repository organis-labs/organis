import { randomUUID } from 'node:crypto';
import { RuntimeError, RUN_STATES, TERMINAL_STATES, assertTransition } from './contracts.mjs';

const invalid = () => new RuntimeError('INVALID_ARGUMENT', 'Invalid fleet metadata or state.');
const deny = () => new RuntimeError('SCOPE_DENIED', 'Device reporting is unavailable.');
function check(ok) { if (!ok) throw invalid(); }
function text(value) {
  check(typeof value === 'string' && value.length > 0 && value.length <= 160 &&
    value.trim() === value && value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value));
  return value;
}
// Older callers address only the first enrollment. Never infer a replacement
// generation by reading the current row when a delayed action arrives.
function generationOf(value = 1) {
  check(Number.isSafeInteger(value) && value > 0);
  return value;
}
function names(values = []) {
  check(Array.isArray(values) && values.length <= 128);
  return [...new Set(Array.from(values,text))].sort();
}

function status(row, observation, at, staleMs) {
  if (row.state !== 'paired') return row.state;
  if (!observation) return 'unobserved';
  if (!observation.connected) return 'disconnected';
  if (row.lastSeen > at || at - row.lastSeen >= staleMs) return 'stale';
  if (row.role === 'agent' && !observation.listener) return 'listener-missing';
  return observation.permissionReady ? 'ready' : 'permission-missing';
}

// Trusted local controller only. Hand an authenticated device just its observer.
// Inventory, pairing and task telemetry confer no execution or history privileges.
export function fleet(db, {realmId, controllerId, now = Date.now, staleMs = 60000}) {
  const scope = [text(realmId),text(controllerId)];
  check(Number.isSafeInteger(staleMs) && staleMs > 0 && typeof now === 'function');
  function time() {
    const at = now();
    check(Number.isSafeInteger(at) && at >= 0);
    return at;
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS fleet_devices (
      realm TEXT, controller TEXT, deviceId TEXT, label TEXT NOT NULL, role TEXT NOT NULL,
      generation INTEGER NOT NULL, state TEXT NOT NULL, connection TEXT,
      sequence INTEGER NOT NULL DEFAULT 0, lastSeen INTEGER, observation TEXT,
      PRIMARY KEY (realm,controller,deviceId)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS fleet_tasks (
      realm TEXT, controller TEXT, deviceId TEXT NOT NULL, generation INTEGER NOT NULL,
      taskId TEXT, parentTaskId TEXT, state TEXT NOT NULL, failure TEXT, updatedAt INTEGER NOT NULL,
      PRIMARY KEY (realm,controller,taskId),
      FOREIGN KEY(realm,controller,deviceId) REFERENCES fleet_devices(realm,controller,deviceId),
      FOREIGN KEY(realm,controller,parentTaskId) REFERENCES fleet_tasks(realm,controller,taskId)
    ) STRICT;
  `);
  const device = db.prepare('SELECT * FROM fleet_devices WHERE realm=? AND controller=? AND deviceId=?');
  const task = db.prepare('SELECT * FROM fleet_tasks WHERE realm=? AND controller=? AND taskId=?');
  function atomic(fn) {
    db.exec('SAVEPOINT fleet_operation');
    try {
      const result = fn();
      db.exec('RELEASE fleet_operation');
      return result;
    } catch (error) {
      db.exec('ROLLBACK TO fleet_operation; RELEASE fleet_operation');
      throw error;
    }
  }

  function register({deviceId,label,role}) {
    check(text(deviceId) !== controllerId && ['agent','execution-only'].includes(role));
    const inserted = db.prepare(`INSERT INTO fleet_devices
      (realm,controller,deviceId,label,role,generation,state) VALUES (?,?,?,?,?,1,'registered')
      ON CONFLICT DO NOTHING`).run(...scope,deviceId,text(label),role);
    check(inserted.changes === 1);
    return {deviceId,generation:1};
  }
  function rename(deviceId,label,expectedGeneration) {
    check(db.prepare(`UPDATE fleet_devices SET label=? WHERE realm=? AND controller=? AND deviceId=?
      AND generation=? AND state<>'retired'`).run(text(label),...scope,text(deviceId),generationOf(expectedGeneration)).changes === 1);
  }
  function pair(deviceId,expectedGeneration) {
    check(db.prepare(`UPDATE fleet_devices SET state='paired' WHERE realm=? AND controller=?
      AND deviceId=? AND generation=? AND state='registered'`).run(...scope,text(deviceId),generationOf(expectedGeneration)).changes === 1);
  }
  function retire(deviceId,expectedGeneration) {
    atomic(()=>{
      check(db.prepare(`UPDATE fleet_devices SET state='retired', connection=NULL, observation=NULL
        WHERE realm=? AND controller=? AND deviceId=? AND generation=? AND state<>'retired'`)
        .run(...scope,text(deviceId),generationOf(expectedGeneration)).changes === 1);
      // A lost device is not evidence that its process stopped. Preserve the last reported state.
    });
  }
  function reregister(deviceId,expectedGeneration) {
    const row = db.prepare(`UPDATE fleet_devices SET state='registered',generation=generation+1,
      lastSeen=NULL,sequence=0 WHERE realm=? AND controller=? AND deviceId=? AND state='retired' AND generation=? AND generation<9007199254740991
      RETURNING generation`).get(...scope,text(deviceId),generationOf(expectedGeneration));
    check(row);
    return {deviceId,generation:row.generation};
  }

  const sessions=new WeakMap();
  function disconnect(handle) {
    const active=sessions.get(handle);
    if (!active) return;
    db.prepare(`UPDATE fleet_devices SET connection=NULL,observation=NULL,sequence=0
      WHERE realm=? AND controller=? AND deviceId=? AND generation=? AND connection=?`)
      .run(...scope,active.deviceId,active.generation,active.connection);
    sessions.delete(handle);
  }

  function observer(deviceId,expectedGeneration) {
    // Re-login invalidates the previous reporting handle, even across DB connections.
    const connection = randomUUID();
    const row = db.prepare(`UPDATE fleet_devices SET connection=?,observation=NULL,sequence=0
      WHERE realm=? AND controller=? AND deviceId=? AND state='paired'
        AND generation=? RETURNING generation`)
      .get(connection,...scope,text(deviceId),generationOf(expectedGeneration));
    if (!row) throw deny();
    const handle=Object.freeze({
      report({sequence, connected, listener = false, permissionReady = false, version = null,
        tools, models, skills, permissions}) {
        check(Number.isSafeInteger(sequence) && sequence > 0 &&
          [connected,listener,permissionReady].every(v=>typeof v === 'boolean'));
        const payload = JSON.stringify({connected,listener,permissionReady,
          version:version === null ? null : text(version),tools:names(tools),models:names(models),
          skills:names(skills),permissions:names(permissions)});
        const updated = db.prepare(`UPDATE fleet_devices SET sequence=?,lastSeen=?,observation=?
          WHERE realm=? AND controller=? AND deviceId=? AND generation=? AND state='paired'
            AND connection=? AND sequence<?`)
          .run(sequence,time(),payload,...scope,deviceId,row.generation,connection,sequence);
        if (!updated.changes) throw deny();
      }
    });
    sessions.set(handle,{deviceId,generation:row.generation,connection});
    return handle;
  }

  // Controller-supplied status only. No prompt, task content or command delivery.
  function recordTask({deviceId,taskId,parentTaskId = null,state,failure = null},expectedGeneration) {
    check(RUN_STATES.includes(state));
    check(failure === null || (['failed','interrupted'].includes(state) && /^[A-Z][A-Z0-9_]{0,63}$/.test(text(failure))));
    atomic(()=>{
      const target = device.get(...scope,text(deviceId));
      if (target?.state !== 'paired' ||
          generationOf(expectedGeneration)!==target.generation) throw deny();
      const old = task.get(...scope,text(taskId));
      if (old) {
        check(old.deviceId === deviceId && old.generation === target.generation && old.parentTaskId === parentTaskId);
        if (old.state === state && old.failure === failure) return;
        assertTransition(old.state,state);
        db.prepare('UPDATE fleet_tasks SET state=?,failure=?,updatedAt=? WHERE realm=? AND controller=? AND taskId=?')
          .run(state,failure,time(),...scope,taskId);
      } else {
        check(state === 'queued');
        if (parentTaskId !== null) {
          const parent = task.get(...scope,text(parentTaskId));
          check(parent && !TERMINAL_STATES.includes(parent.state));
          const source = device.get(...scope,parent.deviceId);
          check(source?.state === 'paired' && source.generation === parent.generation);
        }
        db.prepare('INSERT INTO fleet_tasks VALUES (?,?,?,?,?,?,?,?,?)')
          .run(...scope,deviceId,target.generation,taskId,parentTaskId,state,failure,time());
      }
    });
  }

  function snapshot() {
    const at = time();
    return atomic(()=>{
      const devices = db.prepare('SELECT * FROM fleet_devices WHERE realm=? AND controller=? ORDER BY deviceId')
        .all(...scope).map(row=>{
          const {deviceId,label,role,generation,lastSeen} = row;
          const obs = row.observation && JSON.parse(row.observation);
          return {deviceId,label,role,generation,paired:row.state === 'paired',lastSeen,
            status:status(row,obs,at,staleMs),version:obs?.version ?? null,
            tools:obs?.tools ?? [],models:obs?.models ?? [],skills:obs?.skills ?? [],
            permissions:obs?.permissions ?? []};
        });
      // A new enrollment cannot attest to an earlier process, even under the same ID.
      const enrollment = new Map(devices.map(d=>[d.deviceId,d]));
      const tasks = db.prepare(`SELECT deviceId,generation,taskId,parentTaskId,state,failure,updatedAt
        FROM fleet_tasks WHERE realm=? AND controller=? ORDER BY updatedAt,rowid`).all(...scope).map(row=>{
          const owner=enrollment.get(row.deviceId);
          const deviceStatus=!owner ? 'unknown' :
            owner.generation===row.generation ? owner.status : 'previous-enrollment';
          return {...row,deviceStatus};
        });
      return {realmId,controllerId,devices,tasks};
    });
  }
  return Object.freeze({register,rename,pair,retire,reregister,observer,disconnect,recordTask,snapshot});
}
