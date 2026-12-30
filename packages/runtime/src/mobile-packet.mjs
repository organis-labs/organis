import {createHash} from 'node:crypto';
import {RuntimeError} from './contracts.mjs';

function check(ok) {
  if (!ok) throw new RuntimeError('INVALID_ARGUMENT', 'Invalid mobile message or receipt.');
}
export function uuid(id) {
  check(typeof id==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id));
  return id;
}
// Keep the field order stable for persisted, uncertain outbox messages.
export function mobileScope(input) {
  const {realmId,logicalProjectId,deviceId,pairingId,ownerHostId,roomId,participantId}=input;
  const scope=Object.freeze({realmId:uuid(realmId),logicalProjectId:uuid(logicalProjectId),
    deviceId:uuid(deviceId),pairingId:uuid(pairingId),ownerHostId:uuid(ownerHostId),
    roomId:uuid(roomId),participantId:uuid(participantId)});
  return scope;
}

export function validateBody(body) {
  check(typeof body==='string' && body.trim() && body.isWellFormed() &&
    !body.includes('\0') && Buffer.byteLength(body)<=16384);
}

export function mobilePacket(scope,commandId,messageId,body,attachment) {
  validateBody(body);
  const packet={...mobileScope(scope),commandId:uuid(commandId),messageId:uuid(messageId),body};
  if (attachment!==undefined) {
    const {recordId,epoch,digest}=attachment;
    check(Number.isSafeInteger(epoch) && epoch>0 && typeof digest==='string' && /^[0-9a-f]{64}$/.test(digest));
    packet.attachment=Object.freeze({recordId:uuid(recordId),epoch,digest});
  }
  const digest=createHash('sha256').update(JSON.stringify(packet)).digest('hex');
  return Object.freeze({...packet,digest});
}
