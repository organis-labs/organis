// Synthetic successor only. The harness supplies the database and project
// scope separately from the untrusted summary. No commands or provider calls.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {parentPort,workerData} from 'node:worker_threads';
import {readRecallRows} from '../../packages/runtime/src/task-memory.mjs';

const {file,scope,taskId,state}=workerData;
const db=new DatabaseSync(file,{readOnly:true});
try {
  const hit=JSON.parse(state.conversation);
  assert.equal(hit.taskId,taskId);
  assert.equal(hit.eventId,state.completedTools);
  const {candidates}=readRecallRows(db,scope,taskId,[hit.eventId]);
  assert.equal(candidates.length,1);
  const [row]=candidates;
  assert.equal(row.taskId,taskId);
  assert.equal(row.eventId,hit.eventId);
  assert.equal(row.text,hit.text);
  assert.equal(row.superseded,true);
  assert.equal(row.verification,'fail');
  parentPort.postMessage({
    verifiedEvent:row.eventId,
    digest:createHash('sha256').update(JSON.stringify(state)).digest('hex'),
    peak:Math.ceil(process.memoryUsage().heapUsed/1048576)
  });
} finally { db.close(); }
