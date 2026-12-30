import {DatabaseSync} from 'node:sqlite';
import {checkpointReplica} from '../../packages/runtime/src/checkpoint-replica.mjs';
import {checkpointServer} from '../../packages/runtime/src/checkpoint-transport.mjs';

const send=data=>process.connected && process.send(data);
let mode,allowed=true,count=0;
process.on('disconnect',()=>process.exit(0));
process.on('message',message=>{
  if (message.mode) {
    mode=message.mode;
    allowed=true;
    send({ready:mode,count});
    return;
  }
  const {credentials,fingerprint,ticket}=message;
  const replica=message.path && checkpointReplica(new DatabaseSync(message.path),{
    target:message.pin.target,maxBytes:1048604,now:()=>message.time,
    grant:scope=>allowed && scope.action===message.action ? {...message.pin,fingerprint} : null
  });
  const server=checkpointServer({credentials,
    read:replica?.read,sweep:replica?.sweep,
    authorize:scope=>allowed && scope.fingerprint===fingerprint && scope.ticket===ticket,
    stage:async (scope,body,signal)=>{
      count++;
      if (replica) return replica.stage(scope,body,signal);
      if (body.includes('synthetic notes')) throw Error('plaintext');
      if (mode==='disconnect') throw Error('offline');
      if (mode==='withdraw') allowed=false;
      if (mode==='corrupt') body[12]^=1;
      if (mode==='stall') {
        send({waiting:true});
        await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
        send({aborted:true});
      }
      // Test-only volatile replica. Return bytes read from a separate copy.
      return Buffer.from(body);
    }});
  server.listen(0,'127.0.0.1',()=>send({port:server.address().port}));
});
