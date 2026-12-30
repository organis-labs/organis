// Single-purpose transport for collection status. No listeners at import time.
// The controller supplies trust roots, endpoint pins and a live access policy.
import {connect,createServer} from 'node:tls';
import {createHash} from 'node:crypto';
import {statusFields} from './collection-revocation.mjs';

const protocol='organis-status-v2';
const failed=()=>new Error('Collection status transport unavailable.');
function check(value) { if (!value) throw failed(); }
function options({ca,cert,key}) {
  check(ca && cert && key);
  return {ca,cert,key,ALPNProtocols:[protocol],minVersion:'TLSv1.3',rejectUnauthorized:true};
}
function peer(socket) {
  check(socket.authorized && socket.alpnProtocol===protocol);
  return createHash('sha256').update(socket.getPeerCertificate().raw).digest('hex');
}

// One length-prefixed UTF-8 request and one response per connection.
function send(socket,text,max) {
  check(typeof text==='string' && text.length>0 && text.length<=max && text.isWellFormed());
  const bytes=Buffer.from(text);
  check(bytes.length<=max);
  const size=Buffer.alloc(2);
  size.writeUInt16BE(bytes.length);
  socket.write(Buffer.concat([size,bytes]));
}
async function receive(socket,max) {
  let bytes=Buffer.alloc(0);
  for await (const chunk of socket.iterator({destroyOnReturn:false})) {
    check(bytes.length+chunk.length<=max+2);
    bytes=Buffer.concat([bytes,chunk]);
    if (bytes.length<2) continue;
    const size=bytes.readUInt16BE(0);
    check(size>0 && size<=max && bytes.length<=size+2);
    if (bytes.length===size+2) return new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(2));
  }
  throw failed();
}

export function collectionStatusServer({credentials,realmId,authorize,answer}) {
  check(typeof authorize==='function' && typeof answer==='function');
  const server=createServer({...options(credentials),requestCert:true,handshakeTimeout:5000},async socket=>{
    const stopped=new AbortController();
    const timer=setTimeout(()=>socket.destroy(),10000);
    socket.on('error',()=>socket.destroy());
    socket.once('close',()=>{
      clearTimeout(timer);
      stopped.abort();
    });
    try {
      const clientFingerprint=peer(socket);
      const query=await receive(socket,384);
      const approverFingerprint=statusFields(realmId,query)[2];
      const scope=Object.freeze({realmId,clientFingerprint,approverFingerprint});
      check(!socket.destroyed && authorize(scope)===true);
      // Do not leave a paused socket holding work after caller cancellation.
      socket.on('data',()=>socket.destroy());
      socket.once('end',()=>socket.destroy());
      socket.resume();
      const response=await answer(query,stopped.signal);
      check(!socket.destroyed && authorize(scope)===true);
      send(socket,response,512);
      socket.end();
    } catch {socket.destroy();}
  });
  server.maxConnections=32;
  return server;
}

export function collectionStatusClient({credentials,realmId,host,port,serverFingerprint}) {
  check(typeof host==='string' && host.length>0 && host.length<=253 &&
    Number.isInteger(port) && port>0 && port<=65535 &&
    typeof serverFingerprint==='string' && /^[a-f0-9]{64}$/.test(serverFingerprint));
  const settings=options(credentials);
  return async (query,signal)=>{
    statusFields(realmId,query);
    check(signal instanceof AbortSignal && !signal.aborted);
    const lifetime=AbortSignal.any([signal,AbortSignal.timeout(10000)]);
    const socket=connect({...settings,host,port,signal:lifetime});
    try {
      await new Promise((resolve,reject)=>{
        socket.once('secureConnect',resolve);
        socket.once('error',reject);
        socket.once('close',()=>reject(failed()));
      });
      check(!lifetime.aborted && peer(socket)===serverFingerprint);
      send(socket,query,384);
      const result=await receive(socket,512);
      check(!lifetime.aborted);
      return result;
    } catch {throw failed();}
    finally {socket.destroy();}
  };
}
