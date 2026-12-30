// One ciphertext per mutually authenticated connection. Only the opaque
// ticket is sent alongside the bytes. No task metadata or execution API.
import {connect,createServer} from 'node:tls';
import {createHash} from 'node:crypto';
import {once} from 'node:events';

const protocol='organis-checkpoint-v1';
const failed=()=>new Error('Checkpoint transport unavailable');
function check(ok) { if (!ok) throw failed(); }
function settings({ca,cert,key}) {
  check(ca && cert && key);
  return {ca,cert,key,minVersion:'TLSv1.3',rejectUnauthorized:true,ALPNProtocols:[protocol]};
}
function peer(socket) {
  check(socket.authorized && socket.alpnProtocol===protocol);
  return createHash('sha256').update(socket.getPeerCertificate().raw).digest('hex');
}
const valid=ticket=>typeof ticket==='string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(ticket);
const size=n=>n>=28 && n<=1048604;
function packet(ticket,body) {
  check(valid(ticket) && body instanceof Uint8Array && size(body.length));
  const header=Buffer.alloc(40);
  header.writeUInt32BE(body.length);
  header.write(ticket,4,'latin1');
  return Buffer.concat([header,body]);
}
async function receive(socket,allowRead=false) {
  const header=Buffer.alloc(40);
  let offset=0,body,ticket;
  for await (let chunk of socket.iterator({destroyOnReturn:false})) {
    if (!body) {
      const n=chunk.copy(header,offset);
      offset+=n;
      if (offset<40) continue;
      ticket=header.toString('latin1',4);
      const length=header.readUInt32BE();
      check(valid(ticket) && (size(length) || (allowRead && length===0)));
      body=Buffer.alloc(length);
      offset=0;
      chunk=chunk.subarray(n);
    }
    check(offset+chunk.length<=body.length);
    offset+=chunk.copy(body,offset);
    if (offset===body.length) return {ticket,body};
  }
  throw failed();
}

export function checkpointServer({credentials,authorize,stage,read,sweep,intervalMs=30000}) {
  check(sweep===undefined || (typeof sweep==='function' && Number.isSafeInteger(intervalMs) &&
    intervalMs>=1000 && intervalMs<=300000));
  check(typeof authorize==='function' && typeof stage==='function');
  const server=createServer({...settings(credentials),requestCert:true,handshakeTimeout:5000},async socket=>{
    const stop=new AbortController();
    const timer=setTimeout(()=>socket.destroy(),30000);
    socket.on('error',()=>socket.destroy());
    socket.once('close',()=>{clearTimeout(timer);stop.abort();});
    try {
      const fingerprint=peer(socket);
      const {ticket,body}=await receive(socket,typeof read==='function');
      const scope=Object.freeze({ticket,fingerprint,action:body.length?'stage':'read'});
      socket.on('data',()=>socket.destroy());
      socket.once('end',()=>socket.destroy());
      socket.resume();
      check(authorize(scope)===true && !socket.destroyed);
      const stored=body.length ? await stage(scope,body,stop.signal) : await read(scope,stop.signal);
      check(authorize(scope)===true && !socket.destroyed);
      socket.end(packet(ticket,stored));
    } catch { socket.destroy(); }
  });
  if (sweep) {
    // Drive synchronous replica maintenance from the receiver's lifecycle.
    // Contention can delay reclamation but never relaxes access-time expiry.
    let timer;
    function collect() {
      try { sweep(); }
      catch { server.emit('replicaSweepFailed'); }
    }
    server.on('listening',()=>{
      clearInterval(timer);
      timer=setInterval(collect,intervalMs);
      timer.unref?.();
      collect();
    });
    server.on('close',()=>{
      clearInterval(timer);
      timer=undefined;
    });
  }
  server.maxConnections=16;
  return server;
}

export function checkpointClient({credentials,host,port,target,serverFingerprint,authorize,action='stage'}) {
  check(action==='stage' || action==='read');
  const options=settings(credentials);
  check(typeof authorize==='function' && typeof host==='string' && host.length>0 && host.length<=253 &&
    Number.isInteger(port) && port>0 && port<=65535 && typeof target==='string' && target.length>0 &&
    typeof serverFingerprint==='string' && /^[a-f0-9]{64}$/.test(serverFingerprint));
  return async (body,signal,scope)=>{
    check(signal instanceof AbortSignal && !signal.aborted && valid(scope?.ticket) && scope.target===target);
    const binding=Object.freeze({ticket:scope.ticket,target,action,fingerprint:serverFingerprint});
    check(authorize(binding)===true && !signal.aborted);
    const lifetime=AbortSignal.any([signal,AbortSignal.timeout(30000)]);
    const socket=connect({...options,host,port,signal:lifetime});
    socket.on('error',()=>socket.destroy());
    try {
      await once(socket,'secureConnect',{signal:lifetime});
      check(peer(socket)===serverFingerprint && authorize(binding)===true && !lifetime.aborted);
      if (action==='read') {
        // A zero-length request is never a valid checkpoint or response.
        const header=Buffer.alloc(40);
        header.write(binding.ticket,4,'latin1');
        socket.write(header);
      } else socket.write(packet(binding.ticket,body));
      const reply=await receive(socket);
      check(reply.ticket===binding.ticket && authorize(binding)===true && !lifetime.aborted);
      return reply.body;
    } catch { throw failed(); }
    finally { socket.destroy(); }
  };
}
