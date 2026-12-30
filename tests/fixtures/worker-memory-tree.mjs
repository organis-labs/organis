// A synthetic local tree. Keep both processes alive until the controller
// acknowledges the sample. Never inspect unrelated processes on the host.
import {fork} from 'node:child_process';
import {once} from 'node:events';

const rss=()=>Math.ceil(process.memoryUsage.rss()/1048576);
if (process.argv[2]==='child') {
  const allocation=Buffer.alloc(16*1048576,1);
  process.on('disconnect',()=>process.exit(0));
  process.once('message',()=>process.exit(allocation[0]===1 ? 0 : 1));
  process.send(rss());
} else {
  const child=fork(new URL(import.meta.url),['child'],{execArgv:[],stdio:['ignore','ignore','ignore','ipc']});
  process.on('disconnect',()=>child.kill());
  const exit=once(child,'exit');
  const [childrenMiB]=await once(child,'message');
  const ack=once(process,'message');
  process.send({parentMiB:rss(),childrenMiB});
  await ack;
  child.send('stop');
  const [code]=await exit;
  process.exit(code===0 ? 0 : 1);
}
