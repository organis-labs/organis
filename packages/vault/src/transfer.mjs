import {addAbortListener} from 'node:events';
// Ephemeral point-to-point handoffs have one recipient and no recovery
// copy. Both parties obtain a pinned policy outside the transport.
import {calculateJwkThumbprint,exportJWK,CompactEncrypt,CompactSign,compactDecrypt,compactVerify} from 'jose';

const typ='organis-transfer-v1';
const encoder=new TextEncoder();
const decoder=new TextDecoder('utf-8',{fatal:true});
const signature={algorithms:['EdDSA'],typ};
const encryption={keyManagementAlgorithms:['RSA-OAEP-256'],contentEncryptionAlgorithms:['A256GCM']};
function check(ok) {
  if (!ok) throw new Error('Invalid or revoked transfer');
}

export function transferChannel({realmId,logicalProjectId,source,target,epoch,writer,recipient,signal}) {
  check([realmId,logicalProjectId,source,target].every(value=>typeof value==='string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value)));
  check(source!==target && Number.isSafeInteger(epoch) && epoch>0 && signal instanceof AbortSignal);
  check(writer instanceof CryptoKey && writer.type==='public' && writer.algorithm.name==='Ed25519');
  check(recipient instanceof CryptoKey && recipient.type==='public' &&
    recipient.algorithm.name==='RSA-OAEP' && recipient.algorithm.hash.name==='SHA-256' &&
    recipient.algorithm.modulusLength>=2048);
  const recipientId=async()=>calculateJwkThumbprint(await exportJWK(recipient));
  function verifyScope(text) {
    check(!signal.aborted && typeof text==='string' && Buffer.byteLength(text)<=65536);
    const row=JSON.parse(text);
    check(row.realmId===realmId && row.logicalProjectId===logicalProjectId &&
      row.source===source && row.target===target);
  }
  return Object.freeze({
    active:()=>!signal.aborted,
    onRevoked(listener) {
      const subscription=addAbortListener(signal,listener);
      return ()=>subscription[Symbol.dispose]();
    },
    async seal(text,signingKey) {
      verifyScope(text);
      const encrypted=await new CompactEncrypt(encoder.encode(JSON.stringify([epoch,await recipientId(),text])))
        .setProtectedHeader({alg:'RSA-OAEP-256',enc:'A256GCM',typ}).encrypt(recipient);
      const signed=await new CompactSign(encoder.encode(encrypted))
        .setProtectedHeader({alg:'EdDSA',typ}).sign(signingKey);
      await compactVerify(signed,writer,signature);
      check(!signal.aborted);
      return signed;
    },
    async open(envelope,privateKey) {
      check(!signal.aborted && typeof envelope==='string' && envelope.length<=262144);
      const {payload}=await compactVerify(envelope,writer,signature);
      check(!signal.aborted);
      const {plaintext,protectedHeader}=await compactDecrypt(decoder.decode(payload),privateKey,encryption);
      check(protectedHeader.typ===typ);
      const packet=JSON.parse(decoder.decode(plaintext));
      check(Array.isArray(packet) && packet.length===3 && packet[0]===epoch && packet[1]===await recipientId());
      verifyScope(packet[2]);
      return packet[2];
    }
  });
}
