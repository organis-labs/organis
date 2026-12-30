// A bounded offline fixture. No shell, provider adapter, or user payload.
import {parentPort} from 'node:worker_threads';
parentPort.postMessage({peak:Math.ceil(process.memoryUsage().heapUsed/1048576)});
