// Synthetic state is data only. No tool replay, shell commands or provider access.
import {createHash} from 'node:crypto';
import {parentPort,workerData} from 'node:worker_threads';
parentPort.postMessage({
  digest:createHash('sha256').update(JSON.stringify(workerData)).digest('hex'),
  peak:Math.ceil(process.memoryUsage().heapUsed/1048576)
});
