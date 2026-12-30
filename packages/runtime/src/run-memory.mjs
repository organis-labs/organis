import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const uuid = value => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

// The terminal transaction is the journal. Project it on read so a crash
// between databases cannot drop or duplicate a handoff. Never copy the
// event payload, prompt, answer, workspace, command or provider session.
export function runMemory(file, { hostId, realmId, logicalProjectId }, taskId = null, runId = null, localAttempts = null) {
  const results = new Map();
  if (!file || !existsSync(file) || ![hostId,realmId,logicalProjectId].every(uuid)) return results;
  if (localAttempts && ![localAttempts.registrationId,localAttempts.checkoutId].every(uuid)) return results;
  const db = new DatabaseSync(file,{ readOnly:true });
  try {
    const rows = db.prepare(`
      SELECT r.id AS runId, r.task_id AS taskId, r.attempt_id AS attemptId, r.state,
        r.ownership_retained AS retained, json_extract(e.data,'$.binding.checkoutId') AS checkoutId,
        json_extract(e.data,'$.binding.registrationId') AS registrationId
      FROM runs r JOIN events e ON e.run_id=r.id AND e.type='run_created'
      JOIN events done ON done.run_id=r.id AND done.type=r.state AND done.sequence>e.sequence
      WHERE r.mode='codex-read-only' AND r.state IN ('completed','failed','cancelled','interrupted')
        AND (:task IS NULL OR r.task_id=:task) AND (:run IS NULL OR r.id=:run)
        AND (:checkout IS NULL OR (json_extract(e.data,'$.binding.checkoutId')=:checkout
          AND json_extract(e.data,'$.binding.registrationId')=:registration))
        AND json_extract(e.data,'$.binding.hostId')=:host
        AND json_extract(e.data,'$.binding.realmId')=:realm
        AND json_extract(e.data,'$.binding.logicalProjectId')=:project
        AND json_extract(e.data,'$.binding.taskId')=r.task_id
        AND NOT EXISTS (SELECT 1 FROM events other WHERE other.run_id=r.id
          AND other.type='run_created' AND other.sequence<>e.sequence)
      ORDER BY done.sequence DESC
    `).iterate({checkout:localAttempts?.checkoutId ?? null,registration:localAttempts?.registrationId ?? null,task:taskId,run:runId,host:hostId,realm:realmId,project:logicalProjectId});
    const seen = new Set();
    for (const row of rows) {
      if (seen.has(row.runId) ||
          ![row.taskId,row.runId,row.attemptId,row.checkoutId,row.registrationId].every(uuid)) continue;
      seen.add(row.runId);
      if (localAttempts) {
        const {taskId,runId,attemptId,state}=row;
        results.set(runId,{taskId,runId,attemptId,state});
        if (results.size===100) break;
        continue;
      }
      const prior = results.get(row.taskId);
      if (prior) { prior.count++; continue; }
      const completed = row.state === 'completed';
      const latest = {
        source:'runtime', taskId:row.taskId, runId:row.runId, attemptId:row.attemptId,
        checkoutId:row.checkoutId, eventId:'run:'+row.runId, state:row.state,
        status:completed ? 'completed' : 'interrupted', ownershipRetained:row.retained !== 0,
        decision:'Review the saved run before continuing.',
        rationale:'The read-only run ended with state '+row.state+'.',
        unresolved:row.retained !== 0 ? ['Termination is unconfirmed.'] :
          completed ? [] : ['The run did not complete.'],
        next:row.retained !== 0 ? ['Reconcile ownership before retrying.'] :
          ['Review the result and record verification separately.']
      };
      results.set(row.taskId,{count:1,latest});
    }
    return results;
  } finally { db.close(); }
}
